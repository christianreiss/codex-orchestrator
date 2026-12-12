import { createHash } from 'node:crypto';
import { posix as pathPosix } from 'node:path';
import { eq } from 'drizzle-orm';
import type { Json } from '../control-plane/commands.js';
import { stageUpdate } from '../control-plane/state/rows.js';
import { mutateOwnerState, ownerRuntimeFor, type OwnerMutationContext } from '../control-plane/state/runtime.js';
import type { Database } from '../db/client.js';
import { skillFiles, skills } from '../db/schema.js';
import { ConflictError, ValidationError } from '../http/errors.js';
import { nowIso } from '../util/timestamp.js';
import { compareUtf8Bytewise, computeSkillBundleDigest, isSourceOwnedSkill } from './skill-provenance.js';

/**
 * The one authored-Skill upsert behind both store entry points: the admin
 * side (`SkillsService.store`: `/admin/skills/store`, the assistant, the
 * connector catalog) and the host side (`HostSkillsService.store`: MCP
 * `skill_store`, `/skills` store). Until 2026-11-20 each had its own copy;
 * the admin copy wiped `display_name` and `engine` whenever a request left
 * them out (the admin UI never sends `engine`) and left a soft-deleted Skill
 * deleted when the stored content was unchanged (API-KNOW-04).
 *
 * Row semantics, identical for every caller:
 * - `displayName`, `description`, `engine`: `undefined` keeps the stored
 *   value, `null` clears it. Callers map blank strings to `null`.
 * - Storing over a soft-deleted row revives it, even with identical content.
 * - Source-owned rows are refused, on the plain path under the row lock.
 * - `files` (support files beside SKILL.md, in `skill_files`): `undefined`
 *   keeps the stored set, an array replaces the whole set (empty clears it).
 *   `bundle_sha256` is recomputed on every store from the manifest and the
 *   resulting set, so a manifest-only store still moves the bundle digest; a
 *   Skill without files keeps `bundle_sha256` null and its manifest digest.
 *
 * Input validation, authorization, the owner command record, audit and WS
 * events stay with each entry point (`SkillStoreEntry`).
 */
export type SkillStoreStatus = 'created' | 'updated' | 'unchanged';

export interface SkillStoreWrite {
  slug: string;
  manifest: string;
  /** sha256 of `manifest`, already checked against any client-supplied digest. */
  sha256: string;
  displayName: string | null | undefined;
  description: string | null | undefined;
  engine: string | null | undefined;
  sourceHostId: number | null;
  /** Complete support-file set to store; `undefined` keeps the stored set. */
  files?: SkillStoreFile[];
}

export interface SkillStoreFile {
  path: string;
  /** sha256 of `content`. */
  sha256: string;
  content: string;
}

export interface SkillStoreEntry {
  /** Owner command kind and recorded payload. */
  command: { kind: string; payload: Json };
  /** Message of the `managed_skill` conflict for a source-owned row. */
  sourceOwnedMessage: string;
  /** Owner path: audit staged in the same mutation. */
  ownerAudit?(ctx: OwnerMutationContext, status: SkillStoreStatus, now: string): void;
  /** Plain path: audit after the transaction committed. */
  plainAudit?(status: SkillStoreStatus): Promise<void>;
}

export interface SkillStoreOutcome {
  status: SkillStoreStatus;
  /** Manifest digest. */
  sha256: string;
  /** Complete-bundle digest, or null when the Skill has no support files. */
  bundleSha256: string | null;
  fileCount: number;
  updatedAt: string;
}

// Owner RAM holds skill rows without their manifest body.
type SkillRow = Pick<
  typeof skills.$inferSelect,
  'sha256' | 'displayName' | 'description' | 'engine' | 'deletedAt' | 'bundleSha256'
>;

type FileDigest = Pick<SkillStoreFile, 'path' | 'sha256'>;

// Same bounds as the upstream Skill importer (mattpocock-skills.ts).
export const MAX_SKILL_FILES = 256;
export const MAX_SKILL_FILE_BYTES = 512 * 1024;
export const MAX_SKILL_BUNDLE_BYTES = 4 * 1024 * 1024;

function invalidFiles(message: string): ValidationError {
  return new ValidationError('Validation failed', { extra: { errors: { files: [message] } } });
}

/**
 * Validate a `files` map (relative path -> UTF-8 text) into the stored shape.
 * Paths must already be canonical: the wrappers write them below the Skill
 * directory and reject anything `path.Clean` would change, so accepting a
 * path they refuse would wedge that Skill's sync on every host. Duplicates
 * and file/directory clashes are checked case-insensitively for macOS.
 */
export function normalizeSkillFiles(raw: unknown): SkillStoreFile[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw invalidFiles('files must be an object mapping relative paths to text content');
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_SKILL_FILES) throw invalidFiles(`files may hold at most ${MAX_SKILL_FILES} entries`);
  const folded = new Map<string, string>();
  const out: SkillStoreFile[] = [];
  let total = 0;
  for (const [path, content] of entries) {
    if (
      path === '' ||
      path.length > 512 ||
      path.includes('\\') ||
      path.startsWith('/') ||
      // Control characters, and whitespace around a segment, would be stored
      // but not read back: skill://{slug}/<path> reads trim the path.
      // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
      /[\u0000-\u001f\u007f]/.test(path) ||
      pathPosix.normalize(path) !== path ||
      path.split('/').some((part) => part === '' || part === '.' || part === '..' || part !== part.trim())
    ) {
      throw invalidFiles(`invalid support file path: ${JSON.stringify(path)}`);
    }
    const key = path.toLocaleLowerCase('en-US');
    if (key === 'skill.md') throw invalidFiles('SKILL.md is the manifest; send it as manifest, not in files');
    const clash = folded.get(key);
    if (clash !== undefined) throw invalidFiles(`duplicate support file path: ${clash} and ${path}`);
    folded.set(key, path);
    if (typeof content !== 'string') throw invalidFiles(`content of ${path} must be a string`);
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_SKILL_FILE_BYTES) throw invalidFiles(`${path} exceeds ${MAX_SKILL_FILE_BYTES} bytes`);
    total += bytes;
    out.push({ path, sha256: createHash('sha256').update(content).digest('hex'), content });
  }
  if (total > MAX_SKILL_BUNDLE_BYTES) throw invalidFiles(`files exceed ${MAX_SKILL_BUNDLE_BYTES} bytes in total`);
  for (const [key, path] of folded) {
    for (let slash = key.indexOf('/'); slash !== -1; slash = key.indexOf('/', slash + 1)) {
      const parent = folded.get(key.slice(0, slash));
      if (parent !== undefined) throw invalidFiles(`${parent} is a file and a directory of ${path}`);
    }
  }
  return out.sort((a, b) => compareUtf8Bytewise(a.path, b.path));
}

function bundleDigestFor(manifestSha256: string, files: FileDigest[]): string | null {
  return files.length ? computeSkillBundleDigest([{ path: 'SKILL.md', sha256: manifestSha256 }, ...files]) : null;
}

function sameFileSet(a: FileDigest[], b: FileDigest[]): boolean {
  if (a.length !== b.length) return false;
  const byPath = new Map(a.map((file) => [file.path, file.sha256]));
  return b.every((file) => byPath.get(file.path) === file.sha256);
}

/** Metadata to persist: an omitted field keeps the stored value. */
function nextMetadata(existing: SkillRow | undefined, write: SkillStoreWrite) {
  return {
    displayName: write.displayName === undefined ? (existing?.displayName ?? null) : write.displayName,
    description: write.description === undefined ? (existing?.description ?? null) : write.description,
    engine: write.engine === undefined ? (existing?.engine ?? null) : write.engine,
  };
}

function statusFor(
  existing: SkillRow | undefined,
  write: SkillStoreWrite,
  next: ReturnType<typeof nextMetadata>,
  bundleSha256: string | null,
  filesChanged: boolean,
): SkillStoreStatus {
  if (!existing) return 'created';
  const unchanged =
    existing.sha256 === write.sha256 &&
    (existing.bundleSha256 ?? null) === bundleSha256 &&
    !filesChanged &&
    (existing.displayName ?? null) === next.displayName &&
    (existing.description ?? null) === next.description &&
    (existing.engine ?? null) === next.engine &&
    !existing.deletedAt;
  return unchanged ? 'unchanged' : 'updated';
}

export async function upsertAuthoredSkill(db: Database, write: SkillStoreWrite, entry: SkillStoreEntry): Promise<SkillStoreOutcome> {
  const { slug, manifest, sha256, sourceHostId } = write;
  // The stored set the bundle digest is computed over: the new set when one
  // was sent, the current one otherwise.
  const plan = (existing: SkillRow | undefined, stored: FileDigest[]) => {
    const files: FileDigest[] = write.files ?? stored;
    const filesChanged = write.files !== undefined && !sameFileSet(stored, write.files);
    const bundleSha256 = bundleDigestFor(sha256, files);
    const next = nextMetadata(existing, write);
    return { next, filesChanged, bundleSha256, fileCount: files.length, status: statusFor(existing, write, next, bundleSha256, filesChanged) };
  };
  const fileRows = (skillId: number, now: string) =>
    (write.files ?? []).map((file) => ({ skillId, path: file.path, sha256: file.sha256, content: file.content, createdAt: now, updatedAt: now }));
  const owner = ownerRuntimeFor(db);
  if (owner) {
    return (await mutateOwnerState(owner, {
      kind: entry.command.kind,
      payload: entry.command.payload,
      prepare: (ctx) => {
        const existing = ctx.snapshot.table('skills').by('slug', slug)[0];
        if (existing && isSourceOwnedSkill(existing)) throw new ConflictError(entry.sourceOwnedMessage, 'managed_skill');
        const stored = existing
          ? ctx.snapshot.table('skillFiles').by('skillId', existing.id).map((file) => ({ path: file.path, sha256: file.sha256 }))
          : [];
        const { next, filesChanged, bundleSha256, fileCount, status } = plan(existing, stored);
        const now = nowIso();
        // Replace the support-file rows of one Skill, inside the owner write.
        const replaceFiles = async (tx: Parameters<Parameters<typeof ctx.write>[0]>[0], skillId: number) => {
          await tx.delete(skillFiles).where(eq(skillFiles.skillId, skillId));
          for (const file of ctx.draft.table('skillFiles').by('skillId', skillId)) ctx.draft.remove('skillFiles', file.id);
          for (const row of fileRows(skillId, now)) {
            const [inserted] = await tx.insert(skillFiles).values(row);
            const id = Number((inserted as { insertId?: number }).insertId);
            if (!Number.isSafeInteger(id) || id < 1) throw new Error('Skill file insert returned no identity');
            ctx.draft.upsert('skillFiles', { id, ...row });
          }
        };
        if (status !== 'unchanged') {
          const values = { slug, sha256, manifest, ...next, bundleSha256, sourceHostId, updatedAt: now, deletedAt: null };
          if (existing) {
            stageUpdate(ctx, 'skills', existing.id, values);
            if (filesChanged) ctx.write((tx) => replaceFiles(tx, existing.id));
          } else {
            const row = {
              ...values,
              sourceType: null,
              sourceRepository: null,
              sourcePath: null,
              sourceRevision: null,
              sourceLicense: null,
              createdAt: now,
            };
            ctx.write(async (tx) => {
              const inserted = await tx.insert(skills).values(row);
              const id = Number(inserted[0].insertId);
              ctx.draft.upsert('skills', { id, ...row });
              if (filesChanged) await replaceFiles(tx, id);
            });
          }
        }
        entry.ownerAudit?.(ctx, status, now);
        return { status, sha256, bundleSha256, fileCount, updatedAt: status === 'unchanged' ? existing!.updatedAt : now };
      },
    })) as unknown as SkillStoreOutcome;
  }

  // The unique slug lookup is a locking read. Under REPEATABLE READ it locks
  // either the existing row or the unique-index gap, so source promotion or an
  // importer cannot change ownership between this check and the write.
  const outcome = await db.transaction(
    async (tx) => {
      const existing = (await tx.select().from(skills).where(eq(skills.slug, slug)).for('update').limit(1))[0];
      if (existing && isSourceOwnedSkill(existing)) throw new ConflictError(entry.sourceOwnedMessage, 'managed_skill');
      const stored = existing
        ? (
            await tx
              .select({ path: skillFiles.path, sha256: skillFiles.sha256, skillId: skillFiles.skillId })
              .from(skillFiles)
              .where(eq(skillFiles.skillId, existing.id))
          )
            // Keep the JS filter for db-fake, which ignores WHERE.
            .filter((file) => file.skillId === existing.id)
            .map((file) => ({ path: file.path, sha256: file.sha256 }))
        : [];
      const { next, filesChanged, bundleSha256, fileCount, status } = plan(existing, stored);
      if (status === 'unchanged') return { status, sha256, bundleSha256, fileCount, updatedAt: existing!.updatedAt };
      const now = nowIso();
      const values = { sha256, manifest, ...next, bundleSha256, sourceHostId, updatedAt: now, deletedAt: null };
      let skillId = existing?.id ?? 0;
      if (existing) await tx.update(skills).set(values).where(eq(skills.id, existing.id));
      else {
        const inserted = await tx.insert(skills).values({ slug, ...values, createdAt: now });
        skillId = Number((inserted as unknown as Array<{ insertId?: number }>)[0]?.insertId ?? 0);
      }
      if (filesChanged) {
        if (!Number.isSafeInteger(skillId) || skillId < 1) throw new Error('Skill insert returned no identity');
        await tx.delete(skillFiles).where(eq(skillFiles.skillId, skillId));
        const rows = fileRows(skillId, now);
        if (rows.length) await tx.insert(skillFiles).values(rows);
      }
      return { status, sha256, bundleSha256, fileCount, updatedAt: now };
    },
    { isolationLevel: 'repeatable read' },
  );
  await entry.plainAudit?.(outcome.status);
  return outcome;
}

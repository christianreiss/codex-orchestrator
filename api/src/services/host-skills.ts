import { persistAuditLog } from './audit-log.js';
import { ownerRuntimeFor, mutateOwnerState } from '../control-plane/state/runtime.js';
import { stageUpdate } from '../control-plane/state/rows.js';
import { adminAudit } from '../control-plane/state/admin.js';
import { normalizeSkillFiles, upsertAuthoredSkill } from './skill-store.js';
/**
 * Host-facing skills service. Mirrors the legacy SkillService for the host
 * surface (list / retrieve / store).
 */
import { eq, asc, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import type { Database } from '../db/client.js';
import { skills, skillFiles } from '../db/schema.js';
import type { Host } from '../db/schema.js';
import { ConflictError, NotFoundError, ServiceUnavailableError, ValidationError } from '../http/errors.js';
import { nowIso } from '../util/timestamp.js';
import { wsPublisher } from '../ws/publisher.js';
import type { Engine } from '../util/engine.js';
import { ENGINE_CODEX } from '../util/engine.js';
import {
  findManagedSkill,
  isManagedSkillSlug,
  listManagedSkills,
  type ManagedSkillManifest,
} from './managed-skills.js';
import {
  allowsImplicitSkillInvocation,
  compareUtf8Bytewise,
  computeSkillBundleDigest,
  effectiveSkillDigest,
  inspectStoredSkillBundle,
  isSourceOwnedSkill,
  skillProvenanceView,
} from './skill-provenance.js';

const SLUG_RE = /^[A-Za-z0-9._-]+$/;
const SHA_RE = /^[a-f0-9]{64}$/i;
const CANONICAL_URI_PREFIX = 'skill://';
const CODEX_MENTION_RE = /^[A-Za-z0-9_-]{1,64}$/;

// Codex's composer binds only ASCII letters, digits, underscores and hyphens.
// Reserve literal names first so a dotted slug cannot take another Skill's
// existing mention. Keep aliases unique on case-insensitive filesystems too.
function codexMentionName(slug: string, taken: Set<string>): string {
  if (CODEX_MENTION_RE.test(slug)) return slug;
  const stem = slug.replace(/\./g, '-');
  let name = stem;
  if (stem.length > 64 || taken.has(stem.toLowerCase())) {
    const suffix = createHash('sha256').update(slug).digest('hex').slice(0, 12);
    name = `${stem.slice(0, 48)}-${suffix}`;
    for (let attempt = 2; taken.has(name.toLowerCase()); attempt++) {
      name = `${stem.slice(0, 40)}-${suffix}-${attempt}`;
    }
  }
  taken.add(name.toLowerCase());
  return name;
}

function skillUri(slug: string): string {
  return `${CANONICAL_URI_PREFIX}${encodeURIComponent(slug)}`;
}

function normalizeSlug(slug: string): string {
  const normalized = (slug ?? '').trim();
  if (!normalized)
    throw new ValidationError('Validation failed', { extra: { errors: { slug: ['slug is required'] } } });
  if (normalized.length > 255) {
    throw new ValidationError('Validation failed', {
      extra: { errors: { slug: ['slug must be 255 characters or fewer'] } },
    });
  }
  if (normalized.includes('..') || normalized.includes('/')) {
    throw new ValidationError('Validation failed', {
      extra: { errors: { slug: ['slug cannot include path separators'] } },
    });
  }
  if (!SLUG_RE.test(normalized)) {
    throw new ValidationError('Validation failed', {
      extra: { errors: { slug: ['slug may only contain letters, numbers, dots, underscores, and hyphens'] } },
    });
  }
  return normalized;
}

function assertSha256(value: unknown, allowNull: boolean, errors: Record<string, string[]> = {}): void {
  if (value === undefined || value === null) {
    if (!allowNull) errors['sha256'] = ['sha256 is required'];
    return;
  }
  if (typeof value !== 'string' || !SHA_RE.test(value)) {
    errors['sha256'] = ['sha256 must be a 64-char hex digest'];
  }
}

/** One skill as delivered in the claude on-disk bundle (content omitted on sha match). */
export interface SkillEnvelope {
  slug: string;
  sha256: string;
  status: 'unchanged' | 'updated';
  content?: string;
  manifest_sha256?: string;
  files?: SkillFileView[];
}

export interface SkillFileSummary {
  path: string;
  sha256: string;
}

export interface SkillFileView extends SkillFileSummary {
  content: string;
}

interface StoredSkillSnapshot {
  row: typeof skills.$inferSelect;
  files: SkillFileView[];
}

interface LiveSkillSnapshot {
  rows: Array<typeof skills.$inferSelect>;
  filesBySkillId: Map<number, SkillFileView[]>;
}

const READ_SNAPSHOT_CONFIG = {
  isolationLevel: 'repeatable read' as const,
  withConsistentSnapshot: true,
};

const FRONTMATTER_RE = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*\n?/;

function quoteYaml(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function visibleToEngine(row: Pick<typeof skills.$inferSelect, 'engine'>, engine: Engine): boolean {
  const rowEngine = row.engine;
  return rowEngine === null || rowEngine === undefined || rowEngine === '' || rowEngine === engine;
}

function normalizeSkillFilePath(raw: string): string {
  const path = (raw ?? '').trim();
  const segments = path.split('/');
  if (
    path === '' ||
    path.length > 512 ||
    path.includes('\\') ||
    path.startsWith('/') ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new ValidationError('invalid skill file path', { param: 'path' });
  }
  return path;
}

/**
 * Render a skill row as a Claude Code `SKILL.md`. CRITICAL: Claude Code's native
 * skill loader keys off the frontmatter `name:` matching the on-disk slug, so we
 * coerce `name` to the slug (the stored manifest's `name` is the human display
 * name from buildSkillManifest — using it verbatim makes the skill silently
 * invisible). A `description` is ensured (required by Claude Code). The rest of
 * the manifest body is preserved verbatim.
 */
export function renderSkillFile(row: typeof skills.$inferSelect): string {
  const slug = row.slug;
  const description = String(row.description ?? row.displayName ?? slug);
  const manifest = String(row.manifest ?? '');
  const m = FRONTMATTER_RE.exec(manifest);
  if (m && typeof m[1] === 'string') {
    const body = manifest.slice(m[0].length);
    const out: string[] = [];
    let sawName = false;
    let sawDescription = false;
    for (const line of m[1].split('\n')) {
      if (/^name[ \t]*:/.test(line)) {
        out.push(`name: ${slug}`);
        sawName = true;
      } else {
        if (/^description[ \t]*:/.test(line)) sawDescription = true;
        out.push(line);
      }
    }
    if (!sawName) out.unshift(`name: ${slug}`);
    if (!sawDescription) out.push(`description: ${quoteYaml(description)}`);
    return `---\n${out.join('\n')}\n---\n\n${body.replace(/^\n+/, '')}`.replace(/\n*$/, '\n');
  }
  return `---\nname: ${slug}\ndescription: ${quoteYaml(description)}\n---\n\n${manifest.replace(/^\n+/, '')}`.replace(
    /\n*$/,
    '\n',
  );
}

export class HostSkillsService {
  constructor(private readonly db: Database) {}

  /** Every code-derived skill currently served (coco when enabled, context always). */
  private async managedSkills(): Promise<ManagedSkillManifest[]> {
    return listManagedSkills(this.db);
  }

  /**
   * Number of effective, non-deleted skills visible to an engine. This is a
   * diagnostics/capability read: unlike listSkills(), it deliberately emits no
   * host activity log and selects metadata only, because AGENTS/CLAUDE
   * rendering calls it on every sync and must not load full Skill bundles.
   */
  async availableCount(engine: Engine): Promise<number> {
    const owner = ownerRuntimeFor(this.db);
    owner?.assertOwner();
    const [stored, managed] = await Promise.all([
      owner
        ? owner.state.snapshot().table('skills').all()
        : this.db
            .select({ slug: skills.slug, deletedAt: skills.deletedAt, engine: skills.engine })
            .from(skills)
            .where(sql`${skills.deletedAt} IS NULL`),
      this.managedSkills(),
    ]);
    const managedSlugs = new Set(managed.map((skill) => skill.slug));
    // Keep the JS filters for db-fake and make engine-null rows shared.
    const storedCount = stored.filter(
      (row) =>
        !row.deletedAt &&
        (row.engine === null || row.engine === undefined || row.engine === '' || row.engine === engine) &&
        !managedSlugs.has(row.slug),
    ).length;
    return storedCount + managed.length;
  }

  /**
   * Complete live set of skills visible to `engine`, rendered as Claude Code
   * SKILL.md files for native distribution (Claude fallback, Grok and Kimi; Codex
   * and MCP-enabled Claude read Skill content via MCP). `content` is omitted when the wrapper's supplied digest matches the
   * host-facing change digest. Source-owned bundles prefer `bundle_sha256` so a
   * referenced file change invalidates the wrapper cache; ordinary rows retain
   * the rendered SKILL.md sha used historically. Mirrors
   * HostClaudeArtifactsService.bundle.
   */
  async bundle(host: Host, engine: Engine, digests: Record<string, string> = {}): Promise<SkillEnvelope[]> {
    const [snapshot, managed] = await Promise.all([this.readLiveSnapshot(engine), this.managedSkills()]);
    const { rows, filesBySkillId } = snapshot;
    const managedSlugs = new Set(managed.map((m) => m.slug));
    const out: SkillEnvelope[] = [];
    for (const row of rows) {
      if (row.deletedAt) continue; // db-fake ignores WHERE — filter in JS too
      if (managedSlugs.has(row.slug)) continue; // code-derived version wins
      // Source adapters validate that the upstream frontmatter name already
      // matches the slug, so preserve their signed/hashed SKILL.md byte-for-byte.
      // Locally authored legacy rows still need the historical Claude name
      // coercion performed by renderSkillFile.
      const content = isSourceOwnedSkill(row) ? row.manifest : renderSkillFile(row);
      const renderedSha = createHash('sha256').update(content).digest('hex');
      // An authored Skill with support files ships as a directory bundle. Its
      // stored bundle digest covers the raw manifest, but the wrapper checks
      // the digest over the rendered SKILL.md it writes, so compute that here.
      const authoredFiles = isSourceOwnedSkill(row) ? [] : (filesBySkillId.get(row.id) ?? []);
      const directory = isSourceOwnedSkill(row) || authoredFiles.length > 0;
      const sha = authoredFiles.length
        ? computeSkillBundleDigest([{ path: 'SKILL.md', sha256: renderedSha }, ...authoredFiles])
        : effectiveSkillDigest(row, renderedSha);
      const have = digests[row.slug];
      const unchanged =
        typeof have === 'string' && SHA_RE.test(have) && safeHashEquals(sha, have.toLowerCase());
      out.push(
        unchanged
          ? { slug: row.slug, sha256: sha, status: 'unchanged' }
          : {
              slug: row.slug,
              sha256: sha,
              status: 'updated',
              content,
              ...(directory ? { manifest_sha256: renderedSha, files: filesBySkillId.get(row.id) ?? [] } : {}),
            },
      );
    }
    for (const m of managed) {
      const content = m.manifest;
      const sha = createHash('sha256').update(content).digest('hex');
      const have = digests[m.slug];
      const unchanged =
        typeof have === 'string' && SHA_RE.test(have) && safeHashEquals(sha, have.toLowerCase());
      out.push(
        unchanged
          ? { slug: m.slug, sha256: sha, status: 'unchanged' }
          : { slug: m.slug, sha256: sha, status: 'updated', content },
      );
    }
    return out;
  }

  async listSkills(
    host: Host,
    engine: Engine | null,
  ): Promise<{ engine: Engine | null; skills: Record<string, unknown>[] }> {
    const [snapshot, managed] = await Promise.all([this.readLiveSnapshot(engine), this.managedSkills()]);
    const { rows } = snapshot;
    const managedSlugs = new Set(managed.map((m) => m.slug));
    const decorated = rows.filter((r) => !managedSlugs.has(r.slug)).map((r) => this.decorate(r));
    for (const m of managed) decorated.push(this.decorateManaged(m));
    return { engine, skills: decorated };
  }

  /** Native Codex menu entries whose instructions are resolved live over MCP. */
  async codexEntries(host: Host, digests: Record<string, string>): Promise<SkillEnvelope[]> {
    const { skills: catalog } = await this.listSkills(host, ENGINE_CODEX);
    const taken = new Set(catalog.map((skill) => String(skill.slug))
      .filter((slug) => CODEX_MENTION_RE.test(slug)).map((slug) => slug.toLowerCase()));
    return catalog.sort((a, b) => compareUtf8Bytewise(String(a.slug), String(b.slug))).map((skill) => {
      const slug = String(skill.slug);
      const name = codexMentionName(slug, taken);
      const uri = skillUri(slug);
      const description = typeof skill.description === 'string' && skill.description.trim()
        ? Array.from(skill.description.trim().replace(/\s+/g, ' ')).slice(0, 1024).join('')
        : `Use the ${slug} Fleet Skill.`;
      const content = [
        '---',
        `name: ${JSON.stringify(name)}`,
        `description: ${JSON.stringify(description)}`,
        '---',
        '',
        `Look up the Fleet Skill ${slug} with the orchestrator MCP tool skill_list, then read ${uri} with resource_read. Follow its current instructions with the arguments from this invocation. Use resource_read on ${uri}/<path> for any required support files. If the Skill is unavailable, report the retrieval failure.`,
        '',
      ].join('\n');
      const metadata = [
        'interface:',
        `  display_name: ${JSON.stringify(skill.display_name || slug)}`,
        'policy:',
        `  allow_implicit_invocation: ${skill.allow_implicit_invocation !== false}`,
        '',
      ].join('\n');
      const manifest_sha256 = createHash('sha256').update(content).digest('hex');
      const file = {
        path: 'agents/openai.yaml',
        sha256: createHash('sha256').update(metadata).digest('hex'),
        content: metadata,
      };
      const sha256 = computeSkillBundleDigest([{ path: 'SKILL.md', sha256: manifest_sha256 }, file]);
      return sha256 === digests[name]
        ? { slug: name, sha256, status: 'unchanged' }
        : { slug: name, sha256, status: 'updated', content, manifest_sha256, files: [file] };
    });
  }

  /** Metadata-only listing for support files attached to one live skill. */
  async listFiles(rawSlug: string, host: Host, engine: Engine = ENGINE_CODEX): Promise<SkillFileSummary[]> {
    const snapshot = await this.requireStoredSkillSnapshot(rawSlug, engine);
    const out = snapshot.files.map((file) => ({ path: file.path, sha256: file.sha256 }));
    return out;
  }

  /** Read an exact support file or the canonical root SKILL.md manifest. */
  async retrieveFile(
    rawSlug: string,
    rawPath: string,
    host: Host,
    engine: Engine = ENGINE_CODEX,
  ): Promise<SkillFileView> {
    const path = normalizeSkillFilePath(rawPath);
    if (path === 'SKILL.md') {
      const skill = await this.retrieve(rawSlug, null, host, engine);
      if (typeof skill.manifest !== 'string') throw new NotFoundError('Skill not found', 'skill_not_found');
      return { path, content: skill.manifest, sha256: createHash('sha256').update(skill.manifest).digest('hex') };
    }
    const snapshot = await this.requireStoredSkillSnapshot(rawSlug, engine);
    const file = snapshot.files.find((candidate) => candidate.path === path);
    if (!file) throw new NotFoundError('Skill file not found', 'skill_file_not_found');
    return { path: file.path, sha256: file.sha256, content: file.content };
  }

  async retrieve(
    slug: string,
    providedSha: string | null,
    host: Host,
    engine: Engine = ENGINE_CODEX,
  ): Promise<Record<string, unknown>> {
    const normalized = normalizeSlug(slug);
    const errors: Record<string, string[]> = {};
    assertSha256(providedSha, true, errors);
    if (Object.keys(errors).length) throw new ValidationError('Validation failed', { extra: { errors } });

    const managed = await findManagedSkill(this.db, normalized);
    if (managed) {
      const status =
        providedSha && safeHashEquals(managed.sha256, providedSha.toLowerCase()) ? 'unchanged' : 'updated';
      return {
        status,
        slug: managed.slug,
        uri: managed.uri,
        canonical_uri: managed.canonical_uri,
        sha256: managed.sha256,
        manifest_sha256: managed.sha256,
        display_name: managed.display_name,
        description: managed.description,
        updated_at: managed.updated_at,
        allow_implicit_invocation: allowsImplicitSkillInvocation(managed.manifest),
        managed: true,
        ...skillProvenanceView({}),
        ...(status === 'unchanged' ? {} : { manifest: managed.manifest }),
      };
    }

    const snapshot = await this.readStoredSkillSnapshot(normalized, engine);
    const row = snapshot?.row;
    if (!row) {
      return {
        status: 'missing',
        slug: normalized,
        uri: skillUri(normalized),
        canonical_uri: skillUri(normalized),
      };
    }
    if (row.deletedAt) {
      return {
        status: 'deleted',
        slug: normalized,
        uri: skillUri(normalized),
        canonical_uri: skillUri(normalized),
        deleted_at: row.deletedAt,
        allow_implicit_invocation: allowsImplicitSkillInvocation(row.manifest ?? ''),
        managed: isSourceOwnedSkill(row),
        ...skillProvenanceView(row),
      };
    }
    let manifestSha = row.sha256 ?? '';
    if (!manifestSha && row.manifest) {
      manifestSha = createHash('sha256').update(row.manifest).digest('hex');
    }
    const canonicalSha = effectiveSkillDigest(row, manifestSha);
    const status =
      providedSha && canonicalSha && safeHashEquals(canonicalSha, providedSha.toLowerCase())
        ? 'unchanged'
        : 'updated';
    const result: Record<string, unknown> = {
      status,
      slug: normalized,
      uri: skillUri(normalized),
      canonical_uri: skillUri(normalized),
      sha256: canonicalSha,
      manifest_sha256: manifestSha,
      display_name: row.displayName ?? null,
      description: row.description ?? null,
      updated_at: row.updatedAt,
      allow_implicit_invocation: allowsImplicitSkillInvocation(row.manifest ?? ''),
      managed: isSourceOwnedSkill(row),
      ...skillProvenanceView(row),
    };
    if (status !== 'unchanged') result['manifest'] = row.manifest ?? '';
    return result;
  }

  async store(payload: Record<string, unknown>, host: Host): Promise<Record<string, unknown>> {
    const slugRaw = payload['slug'] ?? payload['filename'] ?? '';
    const manifestRaw = payload['manifest'] ?? payload['content'] ?? '';
    const displayNameRaw = payload['display_name'];
    const descriptionRaw = payload['description'];
    const providedSha = payload['sha256'];

    const errors: Record<string, string[]> = {};
    if (typeof slugRaw !== 'string') errors['slug'] = ['slug must be a string'];
    if (typeof manifestRaw !== 'string') errors['manifest'] = ['manifest must be a string'];
    if (displayNameRaw !== undefined && displayNameRaw !== null && typeof displayNameRaw !== 'string') {
      errors['display_name'] = ['display_name must be a string'];
    }
    if (descriptionRaw !== undefined && descriptionRaw !== null && typeof descriptionRaw !== 'string') {
      errors['description'] = ['description must be a string'];
    }
    assertSha256(typeof providedSha === 'string' ? providedSha : (providedSha ?? null), true, errors);
    if (Object.keys(errors).length) throw new ValidationError('Validation failed', { extra: { errors } });
    const files = normalizeSkillFiles(payload['files']);

    const validatedSlug = typeof slugRaw === 'string' ? slugRaw : '';
    const validatedManifest = typeof manifestRaw === 'string' ? manifestRaw : '';
    const slug = normalizeSlug(validatedSlug);
    if (isManagedSkillSlug(slug)) {
      throw new ConflictError('managed skill cannot be overwritten directly', 'managed_skill');
    }
    const manifest = validatedManifest.trim() === '' ? '' : validatedManifest;
    if (manifest === '') errors['manifest'] = ['manifest is required'];
    if (Object.keys(errors).length) throw new ValidationError('Validation failed', { extra: { errors } });

    const sha = createHash('sha256').update(manifest).digest('hex');
    if (typeof providedSha === 'string' && providedSha && !safeHashEquals(sha, providedSha.toLowerCase())) {
      throw new ValidationError('Validation failed', {
        extra: { errors: { sha256: ['sha256 does not match manifest contents'] } },
      });
    }

    // `undefined` keeps the stored value, `null` (or a blank string) clears it;
    // see skill-store.ts. Host-authored Skills are always shared fleet scope:
    // the host cannot choose an engine, and a store moves the row to `null`.
    const blankToNull = (value: unknown) => (typeof value === 'string' ? value.trim() || null : value === null ? null : undefined);
    const outcome = await upsertAuthoredSkill(
      this.db,
      {
        slug,
        manifest,
        sha256: sha,
        displayName: blankToNull(displayNameRaw),
        description: blankToNull(descriptionRaw),
        engine: null,
        sourceHostId: host.id,
        files,
      },
      {
        command: { kind: 'host.skill.store', payload: { slug, sha, hostId: host.id } },
        sourceOwnedMessage: 'source-managed skill cannot be overwritten directly',
        ownerAudit: (ctx, status, now) => adminAudit(ctx, 'skill.store', { slug, status }, now, host.id),
        plainAudit: (status) => this.recordLog(host.id, 'skill.store', { slug, status }),
      },
    );
    wsPublisher.publish(outcome.status === 'created' ? 'skill.stored' : 'skill.updated', {
      slug,
      source_host_id: host.id,
    });

    return {
      status: outcome.status,
      slug,
      uri: skillUri(slug),
      canonical_uri: skillUri(slug),
      // The same digest skill_list and skill_retrieve report: the bundle digest
      // once the Skill has support files, the manifest digest otherwise.
      sha256: outcome.bundleSha256 ?? outcome.sha256,
      manifest_sha256: outcome.sha256,
      files: outcome.fileCount,
      updated_at: outcome.updatedAt,
      managed: false,
    };
  }

  async deleteSkill(rawSlug: string, host: Host): Promise<Record<string, unknown>> {
    const slug = normalizeSlug(rawSlug);
    if (isManagedSkillSlug(slug)) {
      throw new ConflictError('managed skill cannot be deleted directly', 'managed_skill');
    }

    const owner = ownerRuntimeFor(this.db);
    if (owner) {
      const result = await mutateOwnerState(owner, {
        kind: 'host.skill.delete',
        payload: { slug, hostId: host.id },
        prepare: (ctx) => {
          const existing = ctx.snapshot.table('skills').by('slug', slug)[0];
          if (existing && isSourceOwnedSkill(existing))
            throw new ConflictError('source-managed skill cannot be deleted directly', 'managed_skill');
          const status = !existing
              ? 'missing'
              : existing.deletedAt && existing.engine === null
                ? 'unchanged'
                : 'deleted',
            now = nowIso(),
            deletedAt = existing ? (existing.deletedAt ?? now) : null;
          if (status === 'deleted')
            stageUpdate(ctx, 'skills', existing!.id, { deletedAt, engine: null, updatedAt: now });
          adminAudit(ctx, 'skill.delete', { slug, status }, now, host.id);
          return {
            status,
            slug,
            uri: skillUri(slug),
            canonical_uri: skillUri(slug),
            ...(deletedAt ? { deleted_at: deletedAt } : {}),
            managed: false,
          };
        },
      });
      if ((result as { status: string }).status === 'deleted')
        wsPublisher.publish('skill.deleted', { slug, source_host_id: host.id });
      return result as Record<string, unknown>;
    }

    const persisted = await this.db.transaction(
      async (tx) => {
        const rows = await tx.select().from(skills).where(eq(skills.slug, slug)).for('update').limit(1);
        const existing = rows[0];
        if (existing && isSourceOwnedSkill(existing)) {
          throw new ConflictError('source-managed skill cannot be deleted directly', 'managed_skill');
        }
        if (!existing) return { status: 'missing' as const, deletedAt: null };
        if (existing.deletedAt && existing.engine === null) {
          return { status: 'unchanged' as const, deletedAt: existing.deletedAt };
        }

        const updatedAt = nowIso();
        const deletedAt = existing.deletedAt ?? updatedAt;
        await tx.update(skills).set({ deletedAt, engine: null, updatedAt }).where(eq(skills.id, existing.id));
        return { status: 'deleted' as const, deletedAt };
      },
      { isolationLevel: 'repeatable read' },
    );

    await this.recordLog(host.id, 'skill.delete', { slug, status: persisted.status });
    if (persisted.status === 'deleted') {
      wsPublisher.publish('skill.deleted', { slug, source_host_id: host.id });
    }

    return {
      status: persisted.status,
      slug,
      uri: skillUri(slug),
      canonical_uri: skillUri(slug),
      ...(persisted.deletedAt ? { deleted_at: persisted.deletedAt } : {}),
      managed: false,
    };
  }

  private decorate(row: typeof skills.$inferSelect): Record<string, unknown> {
    return {
      slug: row.slug,
      sha256: effectiveSkillDigest(row, row.sha256 ?? ''),
      manifest_sha256: row.sha256 ?? '',
      display_name: row.displayName ?? null,
      description: row.description ?? null,
      updated_at: row.updatedAt,
      allow_implicit_invocation: allowsImplicitSkillInvocation(row.manifest ?? ''),
      deleted_at: row.deletedAt ?? null,
      engine: row.engine ?? null,
      uri: skillUri(row.slug),
      canonical_uri: skillUri(row.slug),
      managed: isSourceOwnedSkill(row),
      ...skillProvenanceView(row),
    };
  }

  private async readLiveSnapshot(engine: Engine | null): Promise<LiveSkillSnapshot> {
    const owner = ownerRuntimeFor(this.db);
    if (owner) {
      owner.assertOwner();
      const metadata = owner.state
        .snapshot()
        .table('skills')
        .all()
        .filter((row) => !row.deletedAt && (!engine || visibleToEngine(row, engine)))
        .sort((a, b) => a.slug.localeCompare(b.slug));
      const rows: Array<typeof skills.$inferSelect> = [],
        filesBySkillId = new Map<number, SkillFileView[]>();
      for (const row of metadata) {
        const snapshot = await this.readStoredSkillSnapshot(
          row.slug,
          engine ?? (row.engine as Engine | null) ?? ENGINE_CODEX,
        );
        if (snapshot) {
          rows.push(snapshot.row);
          if (isSourceOwnedSkill(row) || snapshot.files.length) filesBySkillId.set(row.id, snapshot.files);
        }
      }
      return { rows, filesBySkillId };
    }
    return this.db.transaction(async (tx) => {
      const selected = await tx
        .select()
        .from(skills)
        .where(sql`${skills.deletedAt} IS NULL`)
        .orderBy(asc(skills.slug));
      // Keep the JS deleted filter for db-fake and make the engine boundary part
      // of the snapshot before any source bundle is validated or exposed.
      const rows = selected.filter((row) => !row.deletedAt && (!engine || visibleToEngine(row, engine)));
      // Source-owned bundles and authored Skills with support files both ship
      // their files; only source-owned bundles get the integrity check below.
      const liveSkillIds = new Set(rows.map((row) => row.id));
      const filesBySkillId = new Map<number, SkillFileView[]>();
      if (liveSkillIds.size > 0) {
        const files = await tx.select().from(skillFiles).orderBy(asc(skillFiles.path));
        for (const file of files) {
          if (!liveSkillIds.has(file.skillId)) continue;
          const grouped = filesBySkillId.get(file.skillId) ?? [];
          grouped.push({ path: file.path, sha256: file.sha256, content: file.content });
          filesBySkillId.set(file.skillId, grouped);
        }
      }
      for (const row of rows) {
        if (isSourceOwnedSkill(row)) this.assertSourceBundle(row, filesBySkillId.get(row.id) ?? []);
      }
      return { rows, filesBySkillId };
    }, READ_SNAPSHOT_CONFIG);
  }

  private async readStoredSkillSnapshot(slug: string, engine: Engine): Promise<StoredSkillSnapshot | null> {
    const owner = ownerRuntimeFor(this.db);
    if (owner) {
      owner.assertOwner();
      const metadata = owner.state.snapshot().table('skills').by('slug', slug)[0];
      if (!metadata || !visibleToEngine(metadata, engine)) return null;
      const snapshot = owner.state.snapshot(),
        manifest = snapshot.content('skills', metadata.id, 'manifest');
      if (typeof manifest !== 'string') throw new Error('Current skill body missing from owner state');
      const row = { ...metadata, manifest };
      const files = metadata.deletedAt
        ? []
        : snapshot
            .table('skillFiles')
            .by('skillId', metadata.id)
            .map((file) => {
              const content = snapshot.content('skillFiles', file.id, 'content');
              if (typeof content !== 'string') throw new Error('Current skill file missing from owner state');
              return { path: file.path, sha256: file.sha256, content };
            })
            .sort((a, b) => a.path.localeCompare(b.path));
      if (!row.deletedAt && isSourceOwnedSkill(row)) this.assertSourceBundle(row, files);
      return { row, files };
    }
    return this.db.transaction(async (tx) => {
      const found = await tx.select().from(skills).where(eq(skills.slug, slug)).limit(1);
      const row = found[0];
      if (!row || !visibleToEngine(row, engine)) return null;
      if (row.deletedAt) return { row, files: [] };
      const selectedFiles = await tx
        .select()
        .from(skillFiles)
        .where(eq(skillFiles.skillId, row.id))
        .orderBy(asc(skillFiles.path));
      const files = selectedFiles.map((file) => ({
        path: file.path,
        sha256: file.sha256,
        content: file.content,
      }));
      if (isSourceOwnedSkill(row)) this.assertSourceBundle(row, files);
      return { row, files };
    }, READ_SNAPSHOT_CONFIG);
  }

  private async requireStoredSkillSnapshot(rawSlug: string, engine: Engine): Promise<StoredSkillSnapshot> {
    const slug = normalizeSlug(rawSlug);
    if (await findManagedSkill(this.db, slug)) {
      throw new NotFoundError('Skill has no stored support files', 'skill_file_not_found');
    }
    const snapshot = await this.readStoredSkillSnapshot(slug, engine);
    if (!snapshot || snapshot.row.deletedAt) throw new NotFoundError('Skill not found', 'skill_not_found');
    return snapshot;
  }

  private assertSourceBundle(row: typeof skills.$inferSelect, files: SkillFileView[]): void {
    const integrity = inspectStoredSkillBundle(row, files);
    if (!integrity.valid) {
      throw new ServiceUnavailableError(
        `Stored source skill bundle failed integrity validation: ${row.slug} (${integrity.reason ?? 'unknown'})`,
        'skill_bundle_invalid',
      );
    }
  }

  private decorateManaged(skill: ManagedSkillManifest): Record<string, unknown> {
    return {
      slug: skill.slug,
      sha256: skill.sha256,
      display_name: skill.display_name,
      description: skill.description,
      updated_at: skill.updated_at,
      allow_implicit_invocation: allowsImplicitSkillInvocation(skill.manifest),
      deleted_at: null,
      engine: null,
      uri: skill.uri,
      canonical_uri: skill.canonical_uri,
      managed: true,
      manifest_sha256: skill.sha256,
      source_type: null,
      source_repository: null,
      source_path: null,
      source_revision: null,
      source_license: null,
      bundle_sha256: null,
    };
  }

  private async recordLog(
    hostId: number | null,
    action: string,
    details: Record<string, unknown>,
  ): Promise<void> {
    await persistAuditLog(this.db, {
      hostId: hostId ?? null,
      action,
      details: JSON.stringify(details),
      createdAt: nowIso(),
      engine: null,
    });
  }
}

function safeHashEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

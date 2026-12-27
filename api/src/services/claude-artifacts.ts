/**
 * Claude-Code artifact admin service (subagents / slash-commands / output-styles).
 *
 * One table discriminated by `kind`, mirroring the skills lifecycle: build a
 * canonical `.md` body from structured frontmatter fields (or a pasted raw body),
 * sha256-dedup, upsert on (kind, slug), soft-delete via `deleted_at`. Every
 * mutation publishes a WS event so the admin UI invalidates its caches.
 *
 * The canonical body is what hosts receive and hash; per-artifact `model` is a
 * frontmatter field baked into that body once at store time, so the sha is
 * identical for every fleet host (the bundle's If-None-Match dedup relies on it).
 */
import { mutateOwnerState, ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { stageUpdate } from '../control-plane/state/rows.js';
import { adminAudit } from '../control-plane/state/admin.js';
import type { Database } from '../db/client.js';
import { claudeArtifacts } from '../db/schema.js';
import type { ClaudeArtifact } from '../db/schema.js';
import { NotFoundError, ValidationError } from '../http/errors.js';
import { nowIso } from '../util/timestamp.js';
import { wsPublisher } from '../ws/publisher.js';
import {
  type ArtifactKind,
  parseFrontmatter,
  serializeFrontmatter,
  validateForKind,
} from './claude-frontmatter.js';
import { assertExpectedRevision, documentRevision } from './document-revision.js';
import { normalizeSlug } from './skill-manifest.js';
import { sha256Hex } from '../security/hash.js';

export interface ArtifactView {
  id: number;
  kind: ArtifactKind;
  slug: string;
  sha256: string;
  /** Names this stored state; an editor sends it back as `expected_revision`. */
  revision: string;
  display_name: string | null;
  description: string | null;
  model: string | null;
  frontmatter: Record<string, unknown>;
  body: string;
  source_host_id: number | null;
  engine: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface StoreArtifactInput {
  slug?: unknown;
  filename?: unknown;
  body?: unknown;
  content?: unknown;
  frontmatter?: unknown;
  // Structured frontmatter fields (override anything parsed from `body`; null takes the key out):
  name?: unknown;
  description?: unknown;
  model?: unknown;
  color?: unknown;
  argument_hint?: unknown;
  tools?: unknown;
  allowed_tools?: unknown;
  disallowed_tools?: unknown;
  sha256?: unknown;
  engine?: unknown;
  /** See document-revision.ts. */
  expected_revision?: unknown;
}

export interface StoreArtifactResult {
  status: 'created' | 'updated' | 'unchanged';
  kind: ArtifactKind;
  slug: string;
  sha256: string;
  revision: string;
  updated_at: string;
}


function asStringList(v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (Array.isArray(v)) return v.map((x) => String(x ?? '').trim()).filter((x) => x !== '');
  if (typeof v === 'string') {
    return v
      .split(',')
      .map((x) => x.trim())
      .filter((x) => x !== '');
  }
  return undefined;
}

function asTrimmedString(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim();
  return s === '' ? undefined : s;
}

/** The canonical body holds every field, so its digest and the deletion are the whole state. */
const artifactRevision = (row: Pick<ClaudeArtifact, 'sha256' | 'deletedAt'>): string => documentRevision(row.sha256, row.deletedAt);

function toView(row: ClaudeArtifact): ArtifactView {
  return {
    id: row.id,
    kind: row.kind as ArtifactKind,
    slug: row.slug,
    sha256: row.sha256,
    revision: artifactRevision(row),
    display_name: row.displayName,
    description: row.description,
    model: row.model,
    frontmatter: (row.frontmatter as Record<string, unknown>) ?? {},
    body: row.body,
    source_host_id: row.sourceHostId,
    engine: row.engine,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
    deleted_at: row.deletedAt,
  };
}

/**
 * Build the canonical frontmatter object from a (possibly frontmatter-bearing)
 * raw body plus explicit structured fields. Explicit fields win, and null takes
 * the key out; a field left out keeps what the body says.
 */
function buildArtifact(
  kind: ArtifactKind,
  slug: string,
  input: StoreArtifactInput,
): { body: string; frontmatter: Record<string, unknown> } {
  const raw =
    typeof input.body === 'string' ? input.body : typeof input.content === 'string' ? input.content : '';
  const { frontmatter: parsedFm, content } = parseFrontmatter(raw);

  const fm: Record<string, unknown> = { ...parsedFm };
  if (input.frontmatter && typeof input.frontmatter === 'object' && !Array.isArray(input.frontmatter)) {
    Object.assign(fm, input.frontmatter as Record<string, unknown>);
  }

  const apply = (key: string, raw: unknown, read: (raw: unknown) => unknown) => {
    const value = read(raw);
    if (raw === null) delete fm[key];
    else if (value !== undefined) fm[key] = value;
  };
  apply('name', input.name, asTrimmedString);
  apply('description', input.description, asTrimmedString);
  apply('model', input.model, asTrimmedString);
  apply('color', input.color, asTrimmedString);
  apply('argument-hint', input.argument_hint, asTrimmedString);
  apply('tools', input.tools, asStringList);
  apply('allowed-tools', input.allowed_tools, asStringList);
  apply('disallowed-tools', input.disallowed_tools, asStringList);

  // Subagents are identified by their `name`; default it to the slug so the
  // file the wrapper writes (`<slug>.md`) and the agent identity stay aligned.
  if (kind === 'subagent' && asTrimmedString(fm['name']) === undefined) {
    fm['name'] = slug;
  }
  if (
    kind === 'output-style' &&
    asTrimmedString(fm['name']) === undefined &&
    asTrimmedString(input.name) !== undefined
  ) {
    fm['name'] = asTrimmedString(input.name);
  }

  validateForKind(kind, fm);
  const body = serializeFrontmatter(fm, content);
  return { body, frontmatter: fm };
}

export class ClaudeArtifactsService {
  constructor(private readonly db: Database) {}

  // Note: kind/deletedAt are filtered both in SQL (real DB) and in JS. The JS
  // pass is a no-op against MySQL (already filtered) but keeps the in-memory
  // test fake — whose `.where()` is a no-op — correct.
  private async rowsForKind(kind: ArtifactKind, includeDeleted: boolean): Promise<ClaudeArtifact[]> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const state = owner.state.snapshot();
    return state
      .table('claudeArtifacts')
      .by('kind', kind)
      .filter((r) => includeDeleted || !r.deletedAt)
      .sort((a, b) => a.slug.localeCompare(b.slug))
      .map((r) => {
        const body = state.content('claudeArtifacts', r.id, 'body');
        if (typeof body !== 'string') throw new Error('Current Claude artifact missing');
        return { ...r, body };
      });
  }

  async list(kind: ArtifactKind, opts: { includeDeleted?: boolean } = {}): Promise<ArtifactView[]> {
    const rows = await this.rowsForKind(kind, opts.includeDeleted ?? false);
    return rows.map(toView);
  }

  async find(kind: ArtifactKind, rawSlug: string): Promise<ArtifactView | null> {
    const slug = normalizeSlug(rawSlug);
    const row = (await this.rowsForKind(kind, true)).find((r) => r.slug === slug);
    return row ? toView(row) : null;
  }

  async requireBySlug(kind: ArtifactKind, rawSlug: string): Promise<ArtifactView> {
    const found = await this.find(kind, rawSlug);
    if (!found) throw new NotFoundError('artifact not found', 'artifact_not_found');
    return found;
  }

  async store(
    kind: ArtifactKind,
    input: StoreArtifactInput,
    sourceHostId: number | null = null,
  ): Promise<StoreArtifactResult> {
    const slug = normalizeSlug(input.slug ?? input.filename);
    const { body, frontmatter } = buildArtifact(kind, slug, input);
    if (body.trim() === '') throw new ValidationError('artifact body is required', { param: 'body' });

    const computedSha = sha256Hex(body);
    if (typeof input.sha256 === 'string' && input.sha256.trim() !== '') {
      const provided = input.sha256.trim().toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(provided)) {
        throw new ValidationError('sha256 must be 64 hex characters', { param: 'sha256' });
      }
      if (provided !== computedSha) {
        throw new ValidationError('sha256 does not match artifact contents', { param: 'sha256' });
      }
    }

    const displayName = asTrimmedString(frontmatter['name']) ?? null;
    const description = asTrimmedString(frontmatter['description']) ?? null;
    const model = asTrimmedString(frontmatter['model']) ?? null;
    const engine = asTrimmedString(input.engine) ?? null;

    const owner = ownerRuntimeFor(this.db);
    const result = (await mutateOwnerState(owner, {
      kind: 'claude.artifact.store',
      payload: { kind, slug, sha256: computedSha },
      prepare: (ctx) => {
        const existing = ctx.snapshot
            .table('claudeArtifacts')
            .by('kind', kind)
            .find((row) => row.slug === slug),
          now = nowIso();
        assertExpectedRevision(input.expected_revision, existing ? artifactRevision(existing) : null);
        const status = !existing
          ? 'created'
          : existing.sha256 === computedSha &&
              existing.displayName === displayName &&
              existing.description === description &&
              existing.model === model &&
              existing.engine === engine &&
              !existing.deletedAt
            ? 'unchanged'
            : 'updated';
        if (status !== 'unchanged') {
          const values = {
            kind,
            slug,
            sha256: computedSha,
            displayName,
            description,
            model,
            frontmatter,
            body,
            sourceHostId,
            engine,
            updatedAt: now,
            deletedAt: null,
          };
          if (existing) stageUpdate(ctx, 'claudeArtifacts', existing.id, values);
          else
            ctx.write(async (tx) => {
              const row = { ...values, createdAt: now },
                inserted = await tx.insert(claudeArtifacts).values(row);
              ctx.draft.upsert('claudeArtifacts', { id: Number(inserted[0].insertId), ...row });
            });
          adminAudit(ctx, 'claude_artifact.stored', { kind, slug, status });
        }
        return {
          status,
          kind,
          slug,
          sha256: computedSha,
          revision: artifactRevision({ sha256: computedSha, deletedAt: null }),
          updated_at: status === 'unchanged' ? existing!.updatedAt : now,
        };
      },
    })) as unknown as StoreArtifactResult;
    if (result.status !== 'unchanged') {
      wsPublisher.publish('claude_artifact.stored', { kind, slug, status: result.status });
      wsPublisher.publish('claude_artifact.updated', { kind, slug });
    }
    return result;
  }

  /** Soft-delete via `deleted_at`. Returns false if no live row matched. */
  async softDelete(kind: ArtifactKind, rawSlug: string): Promise<boolean> {
    const slug = normalizeSlug(rawSlug);
    const owner = ownerRuntimeFor(this.db);
    const deleted = await mutateOwnerState(owner, {
      kind: 'claude.artifact.delete',
      payload: { kind, slug },
      prepare: (ctx) => {
        const existing = ctx.snapshot
          .table('claudeArtifacts')
          .by('kind', kind)
          .find((row) => row.slug === slug);
        if (!existing || existing.deletedAt) return false;
        const now = nowIso();
        stageUpdate(ctx, 'claudeArtifacts', existing.id, { deletedAt: now, updatedAt: now });
        adminAudit(ctx, 'claude_artifact.deleted', { kind, slug });
        return true;
      },
    });
    if (deleted) wsPublisher.publish('claude_artifact.deleted', { kind, slug });
    return Boolean(deleted);
  }
}

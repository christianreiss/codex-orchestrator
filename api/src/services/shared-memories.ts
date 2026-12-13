import { persistAuditLog } from './audit-log.js';
import {
  mutateOwnerState,
  ownerRuntimeFor,
  type OwnerMutationContext,
} from '../control-plane/state/runtime.js';
import { stageUpdate } from '../control-plane/state/rows.js';
import type { Json } from '../control-plane/commands.js';
/**
 * Fleet-wide shared memory: one corpus of large documents, readable and
 * writable by every host and both engines.
 *
 * This is the third memory substrate and it exists because the other two cannot
 * do this job:
 *   - `mcp_memories` (McpMemoriesService) is keyed `(host_id, memory_key)`. Two
 *     hosts writing the same key get two unrelated rows, and nothing can list
 *     another host's keys.
 *   - `coord_project_memories` (HostProjectsService) is cross-host but requires
 *     a project, and models one short fact per key.
 *
 * Neither holds "everything the fleet knows about X" as a document you can find
 * without already knowing its key. That is what this is: slug-addressed
 * documents up to 1 MiB, searched by chunk, discovered by `list`
 * (no query needed) and narrowed by `search`.
 *
 * Scoping note for future readers: `source_host_id` / `source_engine` are
 * provenance only. Do NOT add host or engine filters to reads — AGENTS.md's
 * "branch per engine" rule is about auth/config/binaries, and the entire point
 * of this table is that a memory written by `cdx` on one host is found by `clx`
 * on another. The `^coco` key reservation that guards `mcp_memories` does not
 * apply here either: that reservation exists to push shared state out of
 * host-scoped storage, and this IS shared storage.
 */
import { and, eq, isNull, like, lte } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { sharedMemories, sharedMemoryRevisions } from '../db/schema.js';
import type { Host } from '../db/schema.js';
import type { Engine } from '../util/engine.js';
import { ConflictError, NotFoundError, ValidationError } from '../http/errors.js';
import { nowIso } from '../util/timestamp.js';
import { wsPublisher } from '../ws/publisher.js';
import { parseTags, sortedLowercase } from './memory-tags.js';
import { chunkContent, excerptFor, preview } from './shared-memory-chunker.js';
import { searchOwnedKnowledge } from './runtime-knowledge.js';
import { sha256Hex } from '../security/hash.js';

/** 1 MiB. Two orders of magnitude above the 32k both other substrates cap at. */
export const MAX_CONTENT_CHARS = 1_048_576;
export const MAX_SLUG_LENGTH = 160;
export const MAX_TITLE_LENGTH = 255;
export const MAX_SUMMARY_LENGTH = 1000;
export const MAX_TAGS = 32;
export const MAX_TAG_LENGTH = 64;
/** Default cap on characters returned by a single `read`. */
export const DEFAULT_READ_CHARS = 32_000;
/** Ceiling on documents one `list` call will examine before filtering. */
const LIST_SCAN_CAP = 2000;
/**
 * How much of a body a listing reads. Listings never return content, so they
 * select `LEFT(content, …)` instead of the column: at 1 MiB per document,
 * scanning 2000 of them with `SELECT *` would pull 2 GB into Node to produce a
 * 240-character preview each.
 */
const PREVIEW_FETCH_CHARS = 400;
/**
 * `include_content` is the one listing that does return bodies, so it is capped
 * far lower than the ordinary page size — 20 × 1 MiB is already a large
 * response, and 200 would be a denial of service against the API itself.
 */
const INCLUDE_CONTENT_MAX = 20;

/**
 * How many recent replaces keep an undo body in the ledger. Older revision rows
 * survive for attribution, they just lose `prev_content`: 0006 deliberately kept
 * this table metadata-only because copying a 1 MiB body per write would dwarf the
 * corpus, and an unbounded undo history would reintroduce exactly that.
 */
const PREV_CONTENT_KEEP = 5;

const SLUG_RE = /^[a-z0-9][a-z0-9._:-]*$/;

export interface SharedMemorySummary {
  slug: string;
  title: string;
  summary: string | null;
  tags: string[];
  metadata: Record<string, unknown> | null;
  content_length: number;
  chunk_count: number;
  revision: number;
  sha256: string;
  uri: string;
  source_host_id: number | null;
  source_engine: string | null;
  created_at: string;
  updated_at: string;
  preview: string;
}

interface DocRow {
  id: number;
  slug: string;
  title: string;
  summary: string | null;
  content: string;
  contentSha256: string;
  contentLength: number;
  chunkCount: number;
  revision: number;
  metadata: Record<string, unknown> | null;
  tags: string[];
  sourceHostId: number | null;
  sourceEngine: string | null;
  createdAt: string;
  updatedAt: string;
}

export function sharedMemoryUri(slug: string, ordinal: number | null = null): string {
  const base = `shared://${encodeURIComponent(slug)}`;
  return ordinal === null ? base : `${base}#${ordinal}`;
}

export class SharedMemoriesService {
  constructor(
    private readonly db: Database,
    private readonly options: { publishEvents?: boolean; ownerContext?: OwnerMutationContext } = {},
  ) {}

  /** The same service working on the draft of a running owner command. */
  private inside(ctx: OwnerMutationContext): SharedMemoriesService {
    return new SharedMemoriesService(this.db, { publishEvents: false, ownerContext: ctx });
  }

  // ──────────────────────────────────────────────────────────────────────
  // Reads
  // ──────────────────────────────────────────────────────────────────────

  /**
   * The discovery entry point. Takes no query on purpose: a zero-knowledge
   * agent must be able to see what the fleet remembers before it can guess
   * search terms. The retired `#context` skill disqualified host-scoped
   * `memory_*` for exactly the lack of this call.
   */
  async list(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const errors: Record<string, string[]> = {};
    const limit = normalizeInt(payload['limit'], 50, 1, 200);
    // Offsetting is applied in JS over the scanned window, so accepting an
    // offset larger than that window would silently return an empty page.
    const offset = normalizeInt(payload['offset'], 0, 0, LIST_SCAN_CAP);
    const tags = sortedLowercase(this.normalizeTags(payload['tags'], errors));
    const prefixRaw = payload['prefix'];
    const prefix = typeof prefixRaw === 'string' ? prefixRaw.trim().toLowerCase() : '';
    const includeContent = truthy(payload['include_content']);
    if (Object.keys(errors).length) throw new ValidationError('Validation failed', { extra: { errors } });
    const effectiveLimit = includeContent ? Math.min(limit, INCLUDE_CONTENT_MAX) : limit;

    const conditions = [isNull(sharedMemories.deletedAt)];
    if (prefix !== '') conditions.push(like(sharedMemories.slug, `${escapeLike(prefix)}%`));

    // Tag filtering and offsetting both run in JS: `tags` is a JSON column with
    // no containment index, and paging with SQL OFFSET would drop tag matches
    // that fall outside the page. One bounded fetch, filtered here — `scanCap`
    // is what the listing is willing to look at, and `scanned_all` tells the
    // caller when that bound was hit.
    const scanCap = Math.min(
      LIST_SCAN_CAP,
      (offset + effectiveLimit) * (tags.length > 0 ? 5 : 1) + effectiveLimit,
    );
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const rows = owner.state
          .snapshot()
          .table('sharedMemories')
          .all()
          .filter((row) => !row.deletedAt && (prefix === '' || row.slug.startsWith(prefix)))
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id - a.id)
          .slice(0, scanCap)
          .map((row) => ({ ...row, content: row.contentPreview }));

    const items: SharedMemorySummary[] = [];
    let skipped = 0;
    for (const raw of rows) {
      const doc = hydrate(raw as unknown as Record<string, unknown>);
      if (tags.length > 0) {
        const rowTags = sortedLowercase(doc.tags);
        if (!tags.every((t) => rowTags.includes(t))) continue;
      }
      if (skipped < offset) {
        skipped++;
        continue;
      }
      items.push(this.summarize(doc, false));
      if (items.length >= effectiveLimit) break;
    }

    // Bodies are fetched only for the page that is actually being returned, and
    // only when asked for — never for the whole scanned window.
    if (includeContent) {
      for (const item of items) {
        const full = await this.findBySlug(item.slug);
        (item as SharedMemorySummary & { content: string }).content = full?.content ?? '';
      }
    }

    const total = await this.countLive();
    return {
      status: 'ok',
      limit: effectiveLimit,
      offset,
      count: items.length,
      total,
      scanned_all: rows.length < scanCap,
      memories: items,
    };
  }

  /**
   * Relevance search over chunks. `mode: 'documents'` folds the chunk hits back
   * into one entry per document (best score wins) for callers that want a
   * reading list rather than passages.
   */
  async search(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const errors: Record<string, string[]> = {};
    const query = String(payload['query'] ?? payload['q'] ?? '').trim();
    const limit = normalizeInt(payload['limit'], 10, 1, 50);
    const tags = sortedLowercase(this.normalizeTags(payload['tags'], errors));
    const modeRaw = String(payload['mode'] ?? 'chunks')
      .trim()
      .toLowerCase();
    if (modeRaw !== 'chunks' && modeRaw !== 'documents') {
      errors['mode'] = (errors['mode'] ?? []).concat("mode must be 'chunks' or 'documents'");
    }
    if (Object.keys(errors).length) throw new ValidationError('Validation failed', { extra: { errors } });
    const mode = modeRaw as 'chunks' | 'documents';

    if (query === '') {
      // Empty query is a recency listing, not an error — same affordance the
      // other two memory searches give.
      const listed = (await this.list({ limit, tags: payload['tags'] })) as {
        memories: SharedMemorySummary[];
      };
      return {
        status: 'ok',
        query,
        mode,
        limit,
        count: listed.memories.length,
        matches: listed.memories.map((m) => ({
          slug: m.slug,
          title: m.title,
          uri: m.uri,
          chunk: null,
          heading: null,
          excerpt: m.preview,
          score: null,
          tags: m.tags,
          content_length: m.content_length,
          chunk_count: m.chunk_count,
          updated_at: m.updated_at,
        })),
      };
    }

    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const hits = searchOwnedKnowledge(owner.state.snapshot(), query, tags);
    const matches =
      mode === 'documents'
        ? foldToDocuments(hits, query, limit)
        : hits.slice(0, limit).map((row) => chunkMatch(row, query));
    return {
      status: 'ok',
      query,
      mode,
      limit,
      truncated: false,
      count: matches.length,
      matches,
    };
  }

  /**
   * Read a document. Returns a bounded window by default: `max_chars` (default
   * 32k) worth of text starting at `offset`, or the exact span of a requested
   * chunk range. `truncated` + `next_offset` let a caller walk a 1 MiB document
   * without ever holding all of it.
   */
  async read(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const errors: Record<string, string[]> = {};
    const slug = this.normalizeSlug(payload['slug'] ?? payload['id'] ?? payload['key'], errors);
    if (Object.keys(errors).length || !slug) {
      throw new ValidationError('Validation failed', {
        extra: { errors: Object.keys(errors).length ? errors : { slug: ['slug is required'] } },
      });
    }

    const doc = await this.findBySlug(slug);
    if (!doc) {
      return { status: 'missing', slug, memory: null };
    }

    const maxChars = normalizeInt(payload['max_chars'], DEFAULT_READ_CHARS, 1, MAX_CONTENT_CHARS);
    let start = normalizeInt(payload['offset'], 0, 0, MAX_CONTENT_CHARS);
    let end = Math.min(doc.content.length, start + maxChars);
    let chunkRange: { from: number; to: number } | null = null;

    const chunkParam = payload['chunk'];
    const fromChunk = payload['from_chunk'];
    const toChunk = payload['to_chunk'];
    if (chunkParam !== undefined && chunkParam !== null && chunkParam !== '') {
      const ordinal = normalizeInt(chunkParam, 0, 0, Number.MAX_SAFE_INTEGER);
      const span = await this.chunkSpan(doc, ordinal, ordinal);
      if (!span) {
        throw new ValidationError('Validation failed', {
          extra: {
            errors: { chunk: [`chunk ${ordinal} is out of range (0..${Math.max(0, doc.chunkCount - 1)})`] },
          },
        });
      }
      start = span.start;
      end = Math.min(span.end, start + maxChars);
      chunkRange = { from: ordinal, to: ordinal };
    } else if (
      (fromChunk !== undefined && fromChunk !== null && fromChunk !== '') ||
      (toChunk !== undefined && toChunk !== null && toChunk !== '')
    ) {
      const from = normalizeInt(fromChunk, 0, 0, Number.MAX_SAFE_INTEGER);
      const to = normalizeInt(toChunk, from, from, Number.MAX_SAFE_INTEGER);
      const span = await this.chunkSpan(doc, from, to);
      if (!span) {
        throw new ValidationError('Validation failed', {
          extra: {
            errors: {
              from_chunk: [`chunks ${from}..${to} are out of range (0..${Math.max(0, doc.chunkCount - 1)})`],
            },
          },
        });
      }
      start = span.start;
      end = Math.min(span.end, start + maxChars);
      chunkRange = { from, to };
    }

    if (start > doc.content.length) start = doc.content.length;
    if (end < start) end = start;
    const content = doc.content.slice(start, end);
    const truncated = end < doc.content.length;

    return {
      status: 'found',
      slug,
      memory: this.summarize(doc, false),
      content,
      offset: start,
      returned_chars: content.length,
      truncated,
      next_offset: truncated ? end : null,
      chunk_range: chunkRange,
    };
  }

  // ──────────────────────────────────────────────────────────────────────
  // Writes
  // ──────────────────────────────────────────────────────────────────────

  /**
   * Create or replace a document. `expected_sha256` is optimistic concurrency
   * (same affordance as `/admin/config/store`): pass the sha you read and the
   * write is rejected with a conflict if someone else moved the document
   * meanwhile. Without it, last writer wins.
   */
  async write(
    payload: Record<string, unknown>,
    host: Host | null = null,
    engine: Engine | null = null,
  ): Promise<Record<string, unknown>> {
    const errors: Record<string, string[]> = {};
    const slug = this.normalizeSlug(payload['slug'] ?? payload['id'] ?? payload['key'], errors);
    const content = this.normalizeContent(payload['content'] ?? payload['text'], errors);
    const tags = this.normalizeTags(payload['tags'], errors);
    const metadata = this.normalizeMetadata(payload['metadata'], errors);
    const title = this.normalizeTitle(payload['title'], slug, errors);
    const summary = this.normalizeSummary(payload['summary'], errors);
    if (Object.keys(errors).length || slug === null || content === null) {
      throw new ValidationError('Validation failed', {
        extra: { errors: Object.keys(errors).length ? errors : { slug: ['slug is required'] } },
      });
    }

    const store = async (service: SharedMemoriesService) => {
      const existing = await service.findBySlug(slug, true),
        live = existing && existing.deletedAtIsNull ? existing.doc : null,
        expected = payload.expected_sha256;
      if (typeof expected === 'string' && expected.trim() && (live?.contentSha256 ?? null) !== expected.trim())
        throw new ConflictError(
          `shared memory "${slug}" changed since it was read; re-read before writing`,
          'shared_memory_conflict',
        );
      return service.persist({
        slug,
        title: supplied(payload, 'title') ? title : (live?.title ?? title),
        summary: supplied(payload, 'summary') ? summary : (live?.summary ?? summary),
        content,
        tags: supplied(payload, 'tags') ? tags : (live?.tags ?? tags),
        metadata: supplied(payload, 'metadata') ? metadata : (live?.metadata ?? metadata),
        existing,
        op: 'write',
        host,
        engine,
      });
    };
    if (this.options.ownerContext) return store(this);
    const result = (await mutateOwnerState(ownerRuntimeFor(this.db), {
      kind: 'shared.memory.write',
      payload: { slug, sha256: sha256Hex(content) },
      prepare: async (ctx) => (await store(this.inside(ctx))) as Json,
    })) as Record<string, unknown>;
    if (result.status !== 'unchanged')
      this.publish(result.status === 'created' ? 'shared_memory.created' : 'shared_memory.changed', {
        slug,
      });
    return result;
  }

  /**
   * Correct one fact in a document without re-sending the body. Applies an
   * exact, unique string replacement server-side and stores the result through
   * `write`, so the owner command, expected-digest check, size limit, revision bump
   * (with the prior body kept for undo) and audit entry are exactly those of a
   * whole-body write. `expected_sha256` is required: it is checked against the
   * live body here, and then handed to `write`, which re-checks it inside its
   * command — an edit that lands between the two is a conflict, never a lost update.
   *
   * `old_text`/`new_text` come as a pair and may both be left out. Optional
   * `title`, `summary` and `tags` replace those labels in the same revision;
   * with no text pair that is a label-only change that leaves the body (and so
   * its sha256) as it is. Labels not supplied, and `metadata` always, are
   * carried over. `expected_sha256` guards the body only: labels are not part
   * of the digest.
   */
  async replace(
    payload: Record<string, unknown>,
    host: Host | null = null,
    engine: Engine | null = null,
  ): Promise<Record<string, unknown>> {
    const errors: Record<string, string[]> = {};
    const slug = this.normalizeSlug(payload['slug'] ?? payload['id'] ?? payload['key'], errors);
    const oldText = payload['old_text'];
    const newText = payload['new_text'];
    const expected = payload['expected_sha256'];
    // The text pair is optional as a whole, so a caller can change only the
    // labels. Half a pair is still an error: it is never what the caller meant.
    const textEdit = oldText !== undefined || newText !== undefined;
    const labels: Record<string, unknown> = {};
    for (const key of ['title', 'summary', 'tags'] as const) {
      if (payload[key] !== undefined) labels[key] = payload[key];
    }
    if (labels['title'] !== undefined) this.normalizeTitle(labels['title'], slug, errors);
    if (labels['summary'] !== undefined) this.normalizeSummary(labels['summary'], errors);
    if (labels['tags'] !== undefined) this.normalizeTags(labels['tags'], errors);
    if (textEdit) {
      if (typeof oldText !== 'string' || oldText === '') {
        errors['old_text'] = ['old_text is required with new_text and must be a non-empty string'];
      } else if (oldText.length > MAX_CONTENT_CHARS) {
        errors['old_text'] = [`old_text must be ${MAX_CONTENT_CHARS} characters or fewer`];
      }
      if (typeof newText !== 'string') {
        errors['new_text'] = ['new_text is required with old_text and must be a string (it may be empty)'];
      } else if (newText.length > MAX_CONTENT_CHARS) {
        errors['new_text'] = [`new_text must be ${MAX_CONTENT_CHARS} characters or fewer`];
      }
    } else if (!Object.keys(labels).some((key) => supplied(labels, key))) {
      errors['old_text'] = [
        'nothing to change: pass old_text and new_text, or at least one of title, summary or tags',
      ];
    }
    if (typeof expected !== 'string' || expected.trim() === '') {
      errors['expected_sha256'] = ['expected_sha256 is required: pass the memory.sha256 you read'];
    }
    if (Object.keys(errors).length || slug === null || typeof expected !== 'string') {
      throw new ValidationError('Validation failed', {
        extra: { errors: Object.keys(errors).length ? errors : { slug: ['slug is required'] } },
      });
    }

    const doc = await this.findBySlug(slug);
    if (!doc) throw new NotFoundError(`shared memory "${slug}" not found`, 'shared_memory_not_found');
    if (doc.contentSha256 !== expected.trim()) {
      throw new ConflictError(
        `shared memory "${slug}" changed since it was read (expected_sha256 ${expected.trim()}, current ${doc.contentSha256}); re-read before replacing`,
        'shared_memory_conflict',
      );
    }

    if (!textEdit) {
      const result = await this.write(
        { ...labels, slug, content: doc.content, expected_sha256: doc.contentSha256 },
        host,
        engine,
      );
      return { ...result, replacements: 0 };
    }
    // Validated above: a text edit reaching here has both strings.
    const from = oldText as string;
    const to = newText as string;

    // Overlapping matches count: "aa" in "aaa" is ambiguous, not unique.
    let occurrences = 0;
    let first = -1;
    for (let at = doc.content.indexOf(from); at !== -1; at = doc.content.indexOf(from, at + 1)) {
      if (first === -1) first = at;
      if (++occurrences > 1) break;
    }
    if (occurrences !== 1) {
      throw new ValidationError('Validation failed', {
        extra: {
          errors: {
            old_text: [
              occurrences === 0
                ? 'old_text does not occur in the document; re-read it and copy the text exactly'
                : 'old_text occurs more than once; include more surrounding text so it matches exactly once',
            ],
          },
        },
      });
    }

    const content = doc.content.slice(0, first) + to + doc.content.slice(first + from.length);
    const result = await this.write({ ...labels, slug, content, expected_sha256: doc.contentSha256 }, host, engine);
    return { ...result, replacements: 1 };
  }

  /**
   * Grow a document without reading it first. This is the multi-writer safe
   * path: two agents appending concurrently both keep their text, where a
   * read-modify-write pair would silently drop one of them.
   */
  async append(
    payload: Record<string, unknown>,
    host: Host | null = null,
    engine: Engine | null = null,
  ): Promise<Record<string, unknown>> {
    const errors: Record<string, string[]> = {};
    const slug = this.normalizeSlug(payload['slug'] ?? payload['id'] ?? payload['key'], errors);
    const addition = this.normalizeContent(payload['content'] ?? payload['text'], errors);
    const tags = this.normalizeTags(payload['tags'], errors);
    const metadata = this.normalizeMetadata(payload['metadata'], errors);
    const headingRaw = payload['heading'];
    const heading = typeof headingRaw === 'string' && headingRaw.trim() !== '' ? headingRaw.trim() : null;
    const separatorRaw = payload['separator'];
    const separator = typeof separatorRaw === 'string' ? separatorRaw : '\n\n';
    if (Object.keys(errors).length || slug === null || addition === null) {
      throw new ValidationError('Validation failed', {
        extra: { errors: Object.keys(errors).length ? errors : { slug: ['slug is required'] } },
      });
    }

    const input = { slug, addition, heading, separator, tags, metadata, payload, host, engine };
    if (this.options.ownerContext) return this.appendLocked(input);
    const result = (await mutateOwnerState(ownerRuntimeFor(this.db), {
      kind: 'shared.memory.append',
      payload: { slug, sha256: sha256Hex(addition) },
      prepare: async (ctx) => (await this.inside(ctx).appendLocked(input)) as Json,
    })) as Record<string, unknown>;
    if (result.status !== 'unchanged')
      this.publish(result.status === 'created' ? 'shared_memory.created' : 'shared_memory.changed', {
        slug,
      });
    return result;
  }

  /** The merge itself, inside the owner command. */
  private async appendLocked(input: {
    slug: string;
    addition: string;
    heading: string | null;
    separator: string;
    tags: string[];
    metadata: Record<string, unknown> | null;
    payload: Record<string, unknown>;
    host: Host | null;
    engine: Engine | null;
  }): Promise<Record<string, unknown>> {
    const { slug, addition, heading, separator, tags, metadata, payload, host, engine } = input;
    const errors: Record<string, string[]> = {};
    const existing = await this.findBySlug(slug, true);
    const block = heading ? `## ${heading}\n\n${addition}` : addition;
    const base = existing && existing.deletedAtIsNull ? existing.doc.content : '';
    const merged = base === '' ? block : `${base.replace(/\s+$/, '')}${separator}${block}`;
    if (merged.length > MAX_CONTENT_CHARS) {
      throw new ValidationError('Validation failed', {
        extra: {
          errors: {
            content: [
              `appending ${addition.length} characters would exceed the ${MAX_CONTENT_CHARS}-character limit (current length ${base.length}); split the document across slugs`,
            ],
          },
        },
      });
    }

    const title = this.normalizeTitle(payload['title'], slug, errors);
    const summary = this.normalizeSummary(payload['summary'], errors);
    if (Object.keys(errors).length) throw new ValidationError('Validation failed', { extra: { errors } });

    return this.persist({
      slug,
      title: existing && existing.deletedAtIsNull && !supplied(payload, 'title') ? existing.doc.title : title,
      summary: supplied(payload, 'summary')
        ? summary
        : existing && existing.deletedAtIsNull
          ? existing.doc.summary
          : null,
      content: merged,
      // Appends union tags rather than replacing them: an appending agent is
      // adding to someone else's document and should not be able to drop the
      // labels it never saw.
      tags: existing && existing.deletedAtIsNull ? unionTags(existing.doc.tags, tags) : tags,
      metadata: metadata ?? (existing && existing.deletedAtIsNull ? existing.doc.metadata : null),
      existing,
      op: 'append',
      appendedChars: merged.length - base.length,
      host,
      engine,
    });
  }

  async delete(
    payload: Record<string, unknown>,
    host: Host | null = null,
    engine: Engine | null = null,
  ): Promise<Record<string, unknown>> {
    const errors: Record<string, string[]> = {};
    const slug = this.normalizeSlug(payload['slug'] ?? payload['id'] ?? payload['key'], errors);
    if (Object.keys(errors).length || !slug) {
      throw new ValidationError('Validation failed', {
        extra: { errors: Object.keys(errors).length ? errors : { slug: ['slug is required'] } },
      });
    }

    const owner = ownerRuntimeFor(this.db);
    const result = (await mutateOwnerState(owner, {
      kind: 'shared.memory.delete',
      payload: { slug },
      prepare: (ctx) => {
        const row = ctx.snapshot.table('sharedMemories').by('slug', slug)[0],
          now = nowIso(),
          status = !row || row.deletedAt ? 'missing' : 'deleted';
        if (row && !row.deletedAt) {
          const revision = Math.max(row.highestRevision, row.revision) + 1;
          stageUpdate(ctx, 'sharedMemories', row.id, { deletedAt: now, updatedAt: now, revision });
          ctx.draft.upsert('sharedMemories', {
            ...ctx.draft.table('sharedMemories').get(row.id)!,
            highestRevision: revision,
          });
          ctx.write(async (tx) => {
            await tx
              .insert(sharedMemoryRevisions)
              .values({
                memoryId: row.id,
                revision,
                op: 'delete',
                contentSha256: row.contentSha256,
                contentLength: 0,
                deltaLength: -row.contentLength,
                sourceHostId: host?.id ?? null,
                sourceEngine: engine,
                note: null,
                prevContent: null,
                createdAt: now,
              });
          });
        }
        ctx.write(async (tx) =>
          persistAuditLog(tx, {
            hostId: host?.id ?? null,
            action: 'shared_memory.delete',
            details: JSON.stringify({ slug, status }),
            createdAt: now,
            engine: null,
          }),
        );
        return { status, slug };
      },
    })) as Record<string, unknown>;
    if (result.status === 'deleted') {
      this.publish('shared_memory.deleted', { slug });
      this.publish('shared_memory.changed', { slug });
    }
    return result;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Resource helpers (shared://{slug})
  // ──────────────────────────────────────────────────────────────────────

  /**
   * Backs the `shared://` entries in `resources/list`, which every `cdx`/`clx`
   * MCP session calls on connect. Bodies are deliberately not selected here —
   * fetching 50 × 1 MiB on every wrapper boot would be a fleet-wide spike to
   * render 50 one-line descriptions.
   */
  async listRecent(limit = 20): Promise<SharedMemorySummary[]> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    return [...owner.state.snapshot().table('sharedMemories').all()]
      .filter((row) => !row.deletedAt)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id - a.id)
      .slice(0, Math.max(1, Math.min(200, limit)))
      .map((row) => this.summarize(hydrate({ ...row, content: row.contentPreview }), false));
  }

  async readForResource(slug: string): Promise<{ summary: SharedMemorySummary; content: string } | null> {
    const errors: Record<string, string[]> = {};
    const normalized = this.normalizeSlug(slug, errors);
    if (Object.keys(errors).length || !normalized) return null;
    const doc = await this.findBySlug(normalized);
    if (!doc) return null;
    return { summary: this.summarize(doc, false), content: doc.content };
  }

  // ──────────────────────────────────────────────────────────────────────
  // Internals
  // ──────────────────────────────────────────────────────────────────────

  private async persist(input: {
    slug: string;
    title: string;
    summary: string | null;
    content: string;
    tags: string[];
    metadata: Record<string, unknown> | null;
    existing: { doc: DocRow; deletedAtIsNull: boolean } | null;
    op: 'write' | 'append';
    appendedChars?: number;
    host: Host | null;
    engine: Engine | null;
  }): Promise<Record<string, unknown>> {
    const { slug, content, tags, metadata, existing, op, host, engine } = input;
    const now = nowIso();
    const digest = sha256Hex(content);
    const tagsText = tags.length > 0 ? tags.join(' ') : null;
    const live = existing && existing.deletedAtIsNull ? existing.doc : null;

    if (
      live &&
      live.contentSha256 === digest &&
      live.title === input.title &&
      (live.summary ?? null) === (input.summary ?? null) &&
      sameTags(live.tags, tags) &&
      sameMetadata(live.metadata, metadata)
    ) {
      // Re-storing identical content writes nothing and burns no revision —
      // the same `unchanged` contract project memories give.
      return {
        status: 'unchanged',
        slug,
        memory: this.summarize(live, false),
      };
    }

    const ctx = this.options.ownerContext!,
      chunks = chunkContent(content),
      prior = ctx.draft.table('sharedMemories').by('slug', slug)[0],
      revision = Math.max(prior?.highestRevision ?? 0, prior?.revision ?? 0) + 1;
    const status = live ? (op === 'append' ? 'appended' : 'updated') : 'created',
      resolvedOp = op === 'append' ? 'append' : live ? 'replace' : 'create';
    let memoryId = prior?.id ?? 0;
    const values = {
      slug,
      title: input.title,
      summary: input.summary,
      content,
      contentSha256: digest,
      contentLength: content.length,
      chunkCount: chunks.length,
      revision,
      metadata,
      tags: tags.length ? tags : null,
      tagsText,
      sourceHostId: host?.id ?? null,
      sourceEngine: engine,
      updatedAt: now,
      deletedAt: null,
    };
    if (prior) {
      stageUpdate(ctx, 'sharedMemories', prior.id, values);
      ctx.draft.upsert('sharedMemories', {
        ...ctx.draft.table('sharedMemories').get(prior.id)!,
        highestRevision: revision,
        contentPreview: content.slice(0, PREVIEW_FETCH_CHARS),
      });
    } else
      ctx.write(async (tx) => {
        const row = { ...values, createdAt: now },
          inserted = await tx.insert(sharedMemories).values(row);
        memoryId = readInsertId(inserted) ?? 0;
        if (!memoryId) throw new Error('Shared memory insert returned no identity');
        ctx.draft.upsert('sharedMemories', {
          id: memoryId,
          ...row,
          highestRevision: revision,
          contentPreview: content.slice(0, PREVIEW_FETCH_CHARS),
        });
      });
    ctx.write(async (tx) => {
      await tx
        .insert(sharedMemoryRevisions)
        .values({
          memoryId,
          revision,
          op: resolvedOp,
          contentSha256: digest,
          contentLength: content.length,
          deltaLength: content.length - (live?.contentLength ?? 0),
          sourceHostId: host?.id ?? null,
          sourceEngine: engine,
          note: null,
          prevContent: resolvedOp === 'replace' ? (live?.content ?? null) : null,
          createdAt: now,
        });
      if (resolvedOp === 'replace' && revision > PREV_CONTENT_KEEP)
        await tx
          .update(sharedMemoryRevisions)
          .set({ prevContent: null })
          .where(
            and(
              eq(sharedMemoryRevisions.memoryId, memoryId),
              lte(sharedMemoryRevisions.revision, revision - PREV_CONTENT_KEEP),
            ),
          );
      await persistAuditLog(tx, {
        hostId: host?.id ?? null,
        action: `shared_memory.${op}`,
        details: JSON.stringify({
          slug,
          status,
          revision,
          content_length: content.length,
          chunks: chunks.length,
          tags: tags.length,
        }),
        createdAt: now,
        engine: null,
      });
    });
    // Summary carries no database-generated identity, so it can be prepared now.
    const doc = hydrate({ id: memoryId, ...values, createdAt: prior?.createdAt ?? now });
    return {
      status,
      slug,
      revision,
      appended_chars: input.appendedChars ?? null,
      memory: this.summarize(doc, false),
    };
  }

  private async chunkSpan(
    doc: DocRow,
    from: number,
    to: number,
  ): Promise<{ start: number; end: number } | null> {
    if (from > to) return null;
    const chunks = chunkContent(doc.content).filter(chunk => chunk.ordinal >= from && chunk.ordinal <= to);
    return chunks.length ? { start: chunks[0]!.charStart, end: chunks.at(-1)!.charEnd } : null;
  }

  private async findBySlug(slug: string): Promise<DocRow | null>;
  private async findBySlug(
    slug: string,
    includeDeleted: true,
  ): Promise<{ doc: DocRow; deletedAtIsNull: boolean } | null>;
  private async findBySlug(
    slug: string,
    includeDeleted = false,
  ): Promise<DocRow | { doc: DocRow; deletedAtIsNull: boolean } | null> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const state = this.options.ownerContext?.draft.view() ?? owner.state.snapshot(),
      metadata = state.table('sharedMemories').by('slug', slug)[0];
    if (!metadata || (!includeDeleted && metadata.deletedAt)) return null;
    const content = state.content('sharedMemories', metadata.id, 'content');
    if (typeof content !== 'string') throw new Error('Current knowledge body missing from owner state');
    const doc = hydrate({ ...metadata, content });
    return includeDeleted ? { doc, deletedAtIsNull: !metadata.deletedAt } : doc;
  }

  private async countLive(): Promise<number> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    return owner.state
      .snapshot()
      .table('sharedMemories')
      .all()
      .filter((row) => !row.deletedAt).length;
  }

  private summarize(doc: DocRow, includeContent: boolean): SharedMemorySummary {
    const out: SharedMemorySummary = {
      slug: doc.slug,
      title: doc.title,
      summary: doc.summary,
      tags: doc.tags,
      metadata: doc.metadata,
      content_length: doc.contentLength,
      chunk_count: doc.chunkCount,
      revision: doc.revision,
      sha256: doc.contentSha256,
      uri: sharedMemoryUri(doc.slug),
      source_host_id: doc.sourceHostId,
      source_engine: doc.sourceEngine,
      created_at: doc.createdAt,
      updated_at: doc.updatedAt,
      // Slice before previewing: `read`/`write` paths hold the full body, and
      // running a whole-document regex over 1 MiB to produce 240 characters is
      // pure waste (it was measured at seconds of blocked event loop per list).
      preview:
        doc.summary && doc.summary.trim() !== ''
          ? preview(doc.summary)
          : preview(doc.content.slice(0, PREVIEW_FETCH_CHARS)),
    };
    if (includeContent) (out as SharedMemorySummary & { content: string }).content = doc.content;
    return out;
  }

  private publish(type: string, payload: Record<string, unknown>): void {
    if (this.options.publishEvents === false) return;
    wsPublisher.publish(type, payload);
  }

  // ── validation ────────────────────────────────────────────────────────

  normalizeSlug(value: unknown, errors: Record<string, string[]>): string | null {
    if (value === null || value === undefined || value === '') {
      errors['slug'] = (errors['slug'] ?? []).concat('slug is required');
      return null;
    }
    if (typeof value !== 'string') {
      errors['slug'] = (errors['slug'] ?? []).concat('slug must be a string');
      return null;
    }
    const trimmed = value.trim().toLowerCase();
    if (trimmed === '') {
      errors['slug'] = (errors['slug'] ?? []).concat('slug is required');
      return null;
    }
    if (trimmed.length > MAX_SLUG_LENGTH) {
      errors['slug'] = (errors['slug'] ?? []).concat(`slug must be ${MAX_SLUG_LENGTH} characters or fewer`);
    }
    if (!SLUG_RE.test(trimmed)) {
      errors['slug'] = (errors['slug'] ?? []).concat(
        'slug must start with a letter or digit and may only contain lowercase letters, digits, dots, underscores, hyphens, and colons',
      );
    }
    return errors['slug'] ? null : trimmed;
  }

  private normalizeContent(value: unknown, errors: Record<string, string[]>): string | null {
    if (value === null || value === undefined) {
      errors['content'] = (errors['content'] ?? []).concat('content is required');
      return null;
    }
    if (typeof value !== 'string') {
      errors['content'] = (errors['content'] ?? []).concat('content must be a string');
      return null;
    }
    const trimmed = value.trim();
    if (trimmed === '') {
      errors['content'] = (errors['content'] ?? []).concat('content is required');
      return null;
    }
    if (trimmed.length > MAX_CONTENT_CHARS) {
      errors['content'] = (errors['content'] ?? []).concat(
        `content must be ${MAX_CONTENT_CHARS} characters or fewer`,
      );
      return null;
    }
    return trimmed;
  }

  private normalizeTitle(value: unknown, slug: string | null, errors: Record<string, string[]>): string {
    if (value === null || value === undefined || value === '') return slug ?? '';
    if (typeof value !== 'string') {
      errors['title'] = (errors['title'] ?? []).concat('title must be a string');
      return slug ?? '';
    }
    const trimmed = value.trim();
    if (trimmed.length > MAX_TITLE_LENGTH) {
      errors['title'] = (errors['title'] ?? []).concat(
        `title must be ${MAX_TITLE_LENGTH} characters or fewer`,
      );
    }
    return trimmed === '' ? (slug ?? '') : trimmed;
  }

  private normalizeSummary(value: unknown, errors: Record<string, string[]>): string | null {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value !== 'string') {
      errors['summary'] = (errors['summary'] ?? []).concat('summary must be a string');
      return null;
    }
    const trimmed = value.trim();
    if (trimmed.length > MAX_SUMMARY_LENGTH) {
      errors['summary'] = (errors['summary'] ?? []).concat(
        `summary must be ${MAX_SUMMARY_LENGTH} characters or fewer`,
      );
      return null;
    }
    return trimmed === '' ? null : trimmed;
  }

  private normalizeMetadata(
    value: unknown,
    errors: Record<string, string[]>,
  ): Record<string, unknown> | null {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'object' || Array.isArray(value)) {
      errors['metadata'] = (errors['metadata'] ?? []).concat('metadata must be an object');
      return null;
    }
    return value as Record<string, unknown>;
  }

  private normalizeTags(value: unknown, errors: Record<string, string[]>): string[] {
    if (value === null || value === undefined) return [];
    const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,\s]+/) : null;
    if (raw === null) {
      errors['tags'] = (errors['tags'] ?? []).concat('tags must be an array of strings');
      return [];
    }
    const out: string[] = [];
    const seen = new Set<string>();
    for (const tag of raw) {
      if (typeof tag !== 'string') {
        errors['tags'] = (errors['tags'] ?? []).concat('tags must be strings');
        continue;
      }
      const t = tag.trim();
      if (t === '') continue;
      if (t.length > MAX_TAG_LENGTH) {
        errors['tags'] = (errors['tags'] ?? []).concat(
          `tag "${t}" is longer than ${MAX_TAG_LENGTH} characters`,
        );
        continue;
      }
      const k = t.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(t);
    }
    if (out.length > MAX_TAGS) {
      errors['tags'] = (errors['tags'] ?? []).concat(`no more than ${MAX_TAGS} tags allowed`);
    }
    return out;
  }
}

// ── module-local helpers ─────────────────────────────────────────────────

function hydrate(row: Record<string, unknown>): DocRow {
  const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));
  const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
  const nullableStr = (v: unknown): string | null =>
    v === null || v === undefined || v === '' ? null : String(v);
  const metadataRaw = row['metadata'];
  let metadata: Record<string, unknown> | null = null;
  if (metadataRaw && typeof metadataRaw === 'object' && !Array.isArray(metadataRaw))
    metadata = metadataRaw as Record<string, unknown>;
  else if (typeof metadataRaw === 'string' && metadataRaw.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(metadataRaw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        metadata = parsed as Record<string, unknown>;
    } catch {
      metadata = null;
    }
  }
  return {
    id: num(row['id']),
    slug: str(row['slug']),
    title: str(row['title']),
    summary: nullableStr(row['summary']),
    content: str(row['content']),
    contentSha256: str(row['contentSha256'] ?? row['content_sha256']),
    contentLength: num(row['contentLength'] ?? row['content_length']),
    chunkCount: num(row['chunkCount'] ?? row['chunk_count']),
    revision: num(row['revision']),
    metadata,
    tags: parseTags(row['tags'] ?? null),
    sourceHostId:
      (row['sourceHostId'] ?? row['source_host_id'])
        ? Number(row['sourceHostId'] ?? row['source_host_id'])
        : null,
    sourceEngine: nullableStr(row['sourceEngine'] ?? row['source_engine']),
    createdAt: str(row['createdAt'] ?? row['created_at']),
    updatedAt: str(row['updatedAt'] ?? row['updated_at']),
  };
}

function chunkMatch(row: Record<string, unknown>, query: string): Record<string, unknown> {
  const slug = String(row['slug'] ?? '');
  const ordinalRaw = row['ordinal'];
  const ordinal = ordinalRaw === null || ordinalRaw === undefined ? null : Number(ordinalRaw);
  return {
    slug,
    title: row['title'] ?? null,
    uri: sharedMemoryUri(slug, ordinal),
    chunk: ordinal,
    heading: row['heading'] ?? null,
    excerpt: excerptFor(String(row['chunk_content'] ?? ''), query),
    score:
      typeof row['score'] === 'number'
        ? row['score']
        : row['score'] === null || row['score'] === undefined
          ? null
          : Number(row['score']),
    tags: parseTags(row['tags'] ?? null),
    char_start: row['char_start'] ?? null,
    char_end: row['char_end'] ?? null,
    content_length: row['content_length'] === undefined ? null : Number(row['content_length']),
    chunk_count: row['chunk_count'] === undefined ? null : Number(row['chunk_count']),
    updated_at: row['updated_at'] ?? null,
  };
}

function foldToDocuments(
  hits: Array<Record<string, unknown>>,
  query: string,
  limit: number,
): Array<Record<string, unknown>> {
  const byDoc = new Map<string, Record<string, unknown>>();
  for (const row of hits) {
    const slug = String(row['slug'] ?? '');
    if (slug === '') continue;
    const score =
      typeof row['score'] === 'number'
        ? row['score']
        : row['score'] === null || row['score'] === undefined
          ? 0
          : Number(row['score']);
    const hit = {
      chunk: row['ordinal'] === null || row['ordinal'] === undefined ? null : Number(row['ordinal']),
      heading: row['heading'] ?? null,
      excerpt: excerptFor(String(row['chunk_content'] ?? ''), query),
      score:
        typeof row['score'] === 'number'
          ? row['score']
          : row['score'] === null || row['score'] === undefined
            ? null
            : Number(row['score']),
    };
    const found = byDoc.get(slug);
    if (found) {
      found['score'] = Math.max(Number(found['score'] ?? 0), score);
      const list = found['hits'] as Array<unknown>;
      if (list.length < 3) list.push(hit);
      continue;
    }
    byDoc.set(slug, {
      slug,
      title: row['title'] ?? null,
      summary: row['summary'] ?? null,
      uri: sharedMemoryUri(slug),
      score,
      tags: parseTags(row['tags'] ?? null),
      content_length: row['content_length'] === undefined ? null : Number(row['content_length']),
      chunk_count: row['chunk_count'] === undefined ? null : Number(row['chunk_count']),
      updated_at: row['updated_at'] ?? null,
      hits: [hit],
    });
  }
  return Array.from(byDoc.values())
    .sort((a, b) => Number(b['score'] ?? 0) - Number(a['score'] ?? 0))
    .slice(0, limit);
}

function unionTags(existing: string[], added: string[]): string[] {
  const out = [...existing];
  const seen = new Set(existing.map((t) => t.toLowerCase()));
  for (const t of added) {
    if (seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
  }
  return out.slice(0, MAX_TAGS);
}

function sameTags(a: string[], b: string[]): boolean {
  return JSON.stringify(sortedLowercase(a)) === JSON.stringify(sortedLowercase(b));
}

function sameMetadata(a: Record<string, unknown> | null, b: Record<string, unknown> | null): boolean {
  const norm = (v: Record<string, unknown> | null) =>
    v === null
      ? null
      : Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

function normalizeInt(value: unknown, fallback: number, min: number, max: number): number {
  let n: number;
  if (typeof value === 'number') n = Math.trunc(value);
  else if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)))
    n = Math.trunc(Number(value));
  else return fallback;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

/**
 * Whether the caller actually supplied a field, as opposed to omitting it or
 * passing an explicit null. `title: null` used to fall through to "default the
 * title to the slug", so an append that passed a null title renamed someone
 * else's document.
 */
function supplied(payload: Record<string, unknown>, key: string): boolean {
  const value = payload[key];
  if (value === undefined || value === null) return false;
  // A whitespace-only string is not a title. Treating it as supplied let it
  // trim to '' and fall through to "default to the slug", renaming the document
  // just as an explicit null used to.
  if (typeof value === 'string') return value.trim() !== '';
  return true;
}

function truthy(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
  return false;
}

function escapeLike(value: string): string {
  return value.replace(/[%_\\]/g, (m) => '\\' + m);
}

/**
 * mysql2 returns `[ResultSetHeader, fields]` for INSERT; drizzle's mysql2
 * driver hands back the header directly for `.insert()`. Accept both, and
 * report null when neither shape carries an id so the caller can re-read.
 */
function readInsertId(res: unknown): number | null {
  const pick = (candidate: unknown): number | null => {
    if (!candidate || typeof candidate !== 'object') return null;
    const id = (candidate as { insertId?: unknown }).insertId;
    if (typeof id === 'number' && Number.isFinite(id) && id > 0) return id;
    if (typeof id === 'string' && /^\d+$/.test(id) && Number(id) > 0) return Number(id);
    return null;
  };
  if (Array.isArray(res)) {
    for (const entry of res) {
      const found = pick(entry);
      if (found !== null) return found;
    }
    return null;
  }
  return pick(res);
}


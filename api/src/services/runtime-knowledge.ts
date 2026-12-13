import type { Row, StateRow } from '../control-plane/state/catalog.js';
import { ownerSnapshotScope, type OwnerStateSnapshot } from '../control-plane/state/store.js';
import { ALL_ROWS, observeRowRead } from '../control-plane/state/read-subscriptions.js';
import { chunkContent, type Chunk } from './shared-memory-chunker.js';
import { parseTags } from './memory-tags.js';

type Hit = Record<string, unknown> & { updated_at: string; memory_id: number; ordinal: number };
const terms = (text: string) =>
  text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .match(/[\p{L}\p{N}_]+/gu) ?? [];
/** Shared tokenizer for owner-view scoring (project changelog search). */
export const searchTerms = terms;

function termCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const term of terms(text)) counts.set(term, (counts.get(term) ?? 0) + 1);
  return counts;
}

/**
 * Tokenizing is most of a search's cost, and a write changes one document. So term counts are
 * kept per document and reused while every text they were counted from is unchanged. Entries
 * are checked against the texts themselves, not a revision, because title and tags change
 * without one. Caches live per owner epoch (`ownerSnapshotScope`).
 */
interface SharedDocument {
  readonly body: string;
  readonly title: unknown;
  readonly tagsText: unknown;
  /** Every other row field a hit carries; a change rebuilds the hits, not the counts. */
  readonly fields: string;
  readonly chunks: ReadonlyArray<{ readonly chunk: Chunk; readonly counts: ReadonlyMap<string, number> }>;
  readonly hits: readonly Hit[];
}
/**
 * One index per owner epoch, patched to match the view it is asked about: unchanged documents
 * keep their hits and postings, so a write costs the next search one document, not the corpus.
 * Scores depend only on the hits' term counts and on how many hits hold a term, and results
 * are fully ordered, so they do not depend on the order in which documents entered the index.
 */
interface SharedIndex {
  view: object | null;
  readonly documents: Map<number, SharedDocument>;
  readonly postings: Map<string, Map<Hit, number>>;
  hitCount: number;
}
const sharedIndexes = new WeakMap<object, SharedIndex>();

type SharedRow = Readonly<StateRow<'sharedMemories'>>;

function hitFields(doc: SharedRow): string {
  return JSON.stringify([doc.slug, doc.summary, doc.tags, doc.contentLength, doc.chunkCount, doc.revision, doc.updatedAt]);
}

function sharedDocument(doc: SharedRow, body: string, fields: string, previous: SharedDocument | undefined): SharedDocument {
  const chunks =
    previous && previous.body === body && previous.title === doc.title && previous.tagsText === doc.tagsText
      ? previous.chunks
      : chunkContent(body).map((chunk) => ({
          chunk,
          counts: termCounts([chunk.content, chunk.heading ?? '', doc.title, doc.tagsText ?? ''].join(' ')),
        }));
  const hits = chunks.map(({ chunk }): Hit => ({
    memory_id: doc.id,
    ordinal: chunk.ordinal,
    heading: chunk.heading,
    chunk_content: chunk.content,
    char_start: chunk.charStart,
    char_end: chunk.charEnd,
    slug: doc.slug,
    title: doc.title,
    summary: doc.summary,
    tags: doc.tags,
    content_length: doc.contentLength,
    chunk_count: doc.chunkCount,
    revision: doc.revision,
    updated_at: doc.updatedAt,
  }));
  return { body, title: doc.title, tagsText: doc.tagsText, fields, chunks, hits };
}

function unindex(index: SharedIndex, document: SharedDocument): void {
  document.chunks.forEach(({ counts }, i) => {
    const hit = document.hits[i]!;
    for (const term of counts.keys()) {
      const posting = index.postings.get(term)!;
      posting.delete(hit);
      if (!posting.size) index.postings.delete(term);
    }
  });
  index.hitCount -= document.hits.length;
}

function reindex(index: SharedIndex, document: SharedDocument): void {
  document.chunks.forEach(({ counts }, i) => {
    const hit = document.hits[i]!;
    for (const [term, count] of counts) {
      let posting = index.postings.get(term);
      if (!posting) index.postings.set(term, (posting = new Map()));
      posting.set(hit, count);
    }
  });
  index.hitCount += document.hits.length;
}

function currentSharedIndex(snapshot: OwnerStateSnapshot): SharedIndex {
  const view = snapshot.table('sharedMemories');
  const scope = ownerSnapshotScope(snapshot);
  let index = sharedIndexes.get(scope);
  if (!index) sharedIndexes.set(scope, (index = { view: null, documents: new Map(), postings: new Map(), hitCount: 0 }));
  // The index answers for the whole table, so a reader depends on all of it, also
  // when nothing is read below (a read subscription must hear the next change).
  observeRowRead('sharedMemories', ALL_ROWS, '');
  if (index.view === view) return index;
  // Until the patch completes the index matches no view: a throw leaves it to be patched again.
  index.view = null;
  const present = new Set<number>();
  for (const doc of view.all()) {
    if (doc.deletedAt) continue;
    const body = snapshot.content('sharedMemories', doc.id, 'content');
    if (typeof body !== 'string') throw new Error('Current knowledge missing from owner state');
    present.add(doc.id);
    const previous = index.documents.get(doc.id);
    const fields = hitFields(doc);
    if (
      previous &&
      previous.body === body &&
      previous.title === doc.title &&
      previous.tagsText === doc.tagsText &&
      previous.fields === fields
    )
      continue;
    const document = sharedDocument(doc, body, fields, previous);
    if (previous) unindex(index, previous);
    reindex(index, document);
    index.documents.set(doc.id, document);
  }
  for (const [id, document] of index.documents)
    if (!present.has(id)) {
      unindex(index, document);
      index.documents.delete(id);
    }
  index.view = view;
  return index;
}

/** Derived solely from the current immutable owner view. No timer or resync. */
export function searchOwnedKnowledge(snapshot: OwnerStateSnapshot, query: string, tags: string[]): Hit[] {
  const index = currentSharedIndex(snapshot);
  const scores = new Map<Hit, number>();
  for (const term of new Set(terms(query))) {
    const posting = index.postings.get(term);
    if (!posting) continue;
    const weight = Math.log(1 + index.hitCount / posting.size);
    for (const [hit, count] of posting) scores.set(hit, (scores.get(hit) ?? 0) + (1 + Math.log(count)) * weight);
  }
  return [...scores]
    .flatMap(([row, score]) => {
      const rowTags = parseTags(row.tags).map((tag) => tag.toLowerCase());
      return tags.every((tag) => rowTags.includes(tag)) ? [{ ...row, score }] : [];
    })
    .sort(
      (a, b) =>
        Number(b.score) - Number(a.score) ||
        String(b.updated_at).localeCompare(String(a.updated_at)) ||
        Number(b.memory_id) - Number(a.memory_id) ||
        Number(a.ordinal) - Number(b.ordinal),
    );
}

interface MemoryTerms {
  readonly content: string;
  readonly tagsText: unknown;
  readonly counts: ReadonlyMap<string, number>;
}
const memoryTerms = new WeakMap<object, Map<string, Map<number, MemoryTerms>>>();
function memoryTermCache(snapshot: OwnerStateSnapshot, table: string): Map<number, MemoryTerms> {
  const scope = ownerSnapshotScope(snapshot);
  let tables = memoryTerms.get(scope);
  if (!tables) memoryTerms.set(scope, (tables = new Map()));
  let cache = tables.get(table);
  if (!cache) tables.set(table, (cache = new Map()));
  return cache;
}

type DocumentHit = (Row<'mcpMemories'> | Row<'coordProjectMemories'>) & { score: number };
/** Host/project isolation is applied before scoring or returning current bytes. */
export function searchOwnedMemories(
  snapshot: OwnerStateSnapshot,
  table: 'mcpMemories',
  scopeId: number,
  query: string,
  tags: string[],
): Array<Row<'mcpMemories'> & { score: number }>;
export function searchOwnedMemories(
  snapshot: OwnerStateSnapshot,
  table: 'coordProjectMemories',
  scopeId: number,
  query: string,
  tags: string[],
): Array<Row<'coordProjectMemories'> & { score: number }>;
export function searchOwnedMemories(
  snapshot: OwnerStateSnapshot,
  table: 'mcpMemories' | 'coordProjectMemories',
  scopeId: number,
  query: string,
  tags: string[],
): DocumentHit[] {
  const wanted = new Set(terms(query));
  const all = snapshot.table(table).all();
  const rows = all.filter(
    (row) =>
      (row as unknown as Record<string, unknown>)[table === 'mcpMemories' ? 'hostId' : 'projectId'] === scopeId &&
      (!('deletedAt' in row) || !row.deletedAt),
  );
  const cache = memoryTermCache(snapshot, table);
  const documents = rows.map((row) => {
    const content = snapshot.content(table, row.id, 'content');
    if (typeof content !== 'string') throw new Error('Current memory missing from owner state');
    let cached = cache.get(row.id);
    if (!cached || cached.content !== content || cached.tagsText !== row.tagsText) {
      cached = { content, tagsText: row.tagsText, counts: termCounts(content + ' ' + (row.tagsText ?? '')) };
      cache.set(row.id, cached);
    }
    return { row, content, counts: cached.counts };
  });
  // A search reads one scope; drop the entries of rows that left the table now and then.
  if (cache.size > all.length + 64) {
    const present = new Set(all.map((row) => row.id));
    for (const id of cache.keys()) if (!present.has(id)) cache.delete(id);
  }
  const weights = new Map(
    [...wanted].map((term) => [
      term,
      Math.log(1 + documents.length / (documents.filter((d) => d.counts.has(term)).length || 1)),
    ]),
  );
  return documents
    .flatMap(({ row, content, counts }) => {
      if (
        !tags.every((tag) =>
          parseTags(row.tags)
            .map((t) => t.toLowerCase())
            .includes(tag),
        )
      )
        return [];
      let score = 0;
      for (const term of wanted) {
        const n = counts.get(term);
        if (n) score += (1 + Math.log(n)) * weights.get(term)!;
      }
      return wanted.size && score === 0 ? [] : [{ ...row, content, score } as DocumentHit];
    })
    .sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt) || b.id - a.id);
}

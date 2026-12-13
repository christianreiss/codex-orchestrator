/**
 * Micro-benchmark of owner knowledge search (CORE-06). Not part of any test run.
 *
 *   npx tsx scripts/bench-knowledge-search.ts [documents=300] [kilobytes=12]
 *
 * Documents are slices of the repository's docs/, so the tokenizer sees real Markdown.
 * "after a write" is the first search after one shared-memory write, which used to rebuild
 * the whole index; "memories" searches one project holding every document.
 */
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { OwnerStateSnapshot, OwnerStateStore } from '../src/control-plane/state/store.js';
import type { StateSeed } from '../src/control-plane/state/catalog.js';
import { searchOwnedKnowledge, searchOwnedMemories } from '../src/services/runtime-knowledge.js';

const documents = Number(process.argv[2] ?? 300);
const size = Number(process.argv[3] ?? 12) * 1024;
const docs = resolve(import.meta.dirname, '..', '..', 'docs');
const text = readdirSync(docs)
  .filter((name) => name.endsWith('.md'))
  .sort()
  .map((name) => readFileSync(join(docs, name), 'utf8'))
  .join('\n\n');
const body = (i: number) => {
  const start = (i * 7919 * 13) % Math.max(1, text.length - size);
  return text.slice(start, start + size);
};
const at = '2026-12-04T00:00:00.000Z';
const shared = Array.from({ length: documents }, (_, i) => {
  const content = body(i);
  return {
    id: i + 1, slug: `doc-${i + 1}`, title: `Document ${i + 1}`, summary: '', tags: ['ops'], tagsText: 'ops',
    content, contentLength: content.length, chunkCount: 1, revision: 1, updatedAt: at, deletedAt: null,
  };
});
const memories = Array.from({ length: documents }, (_, i) => ({
  id: i + 1, projectId: 1, key: `m${i}`, content: body(i + documents), tags: [], tagsText: '', updatedAt: at, deletedAt: null,
}));
const store = new OwnerStateStore(
  new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, {
    sharedMemories: shared,
    coordProjectMemories: memories,
  } as unknown as StateSeed),
);
const next = () => ({ ...store.revision(), sequence: store.revision().sequence + 1n });
const queries = ['owner hydration', 'deploy rollback', 'quota window drain', 'kimi refresh token', 'worktree merge lease'];

function stats(label: string, samples: number[]): void {
  const sorted = samples.toSorted((a, b) => a - b);
  const q = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
  console.log(`${label.padEnd(30)} p50 ${q(0.5).toFixed(2).padStart(8)}  p95 ${q(0.95).toFixed(2).padStart(8)}  max ${sorted[sorted.length - 1]!.toFixed(2).padStart(8)}  (n=${samples.length})`);
}

console.log(`node ${process.version}, ${documents} documents x ${size / 1024} KB`);
let started = performance.now();
searchOwnedKnowledge(store.snapshot(), 'warm up', []);
console.log(`first index build              ${(performance.now() - started).toFixed(2)} ms`);

const warm: number[] = [];
for (let i = 0; i < 100; i++) {
  started = performance.now();
  searchOwnedKnowledge(store.snapshot(), queries[i % queries.length]!, []);
  warm.push(performance.now() - started);
}
stats('shared, warm query', warm);

const afterWrite: number[] = [];
for (let i = 0; i < 20; i++) {
  const row = store.snapshot().table('sharedMemories').get(1 + i)!;
  const draft = store.begin();
  draft.upsert('sharedMemories', { ...row, content: body(i + 3 * documents), revision: row.revision + 1 } as never);
  store.publish(draft.seal(next()));
  started = performance.now();
  searchOwnedKnowledge(store.snapshot(), queries[i % queries.length]!, []);
  afterWrite.push(performance.now() - started);
}
stats('shared, first query after write', afterWrite);

const project: number[] = [];
for (let i = 0; i < 20; i++) {
  started = performance.now();
  searchOwnedMemories(store.snapshot(), 'coordProjectMemories', 1, queries[i % queries.length]!, []);
  project.push(performance.now() - started);
}
stats('project memories, every query', project);

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { OwnerStateSnapshot, OwnerStateStore } from '../../../src/control-plane/state/store.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { searchOwnedKnowledge, searchOwnedMemories } from '../../../src/services/runtime-knowledge.js';

/**
 * Ranked search output over a fixed corpus, recorded from the code before its per-document
 * token cache existed. The steps change content, title, tags and deletion one at a time, so a
 * cache that keys on too little shows up as a changed result. Never regenerate this golden.
 */

/** mulberry32: a small seeded PRNG, so the corpus is the same on every run. */
function prng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = [
  'deploy', 'database', 'recovery', 'token', 'runner', 'quota', 'Überprüfung', 'café', 'naïve',
  'host_key', 'v0_9', 'migration', 'lease', 'claim', 'worktree', 'merge', 'branch', 'socket',
  'owner', 'hydrate', 'snapshot', 'index', 'search', 'memory', 'project', 'card', 'board',
  'Kimi', 'Grok', 'Claude', 'Codex', 'rotate', 'refresh', 'secret', 'vault', 'backup', 'restic',
  'nginx', 'systemd', 'cgroup', 'pressure', 'swap', 'kernel', 'Straße', 'Ärger', 'größer',
  'timeout', 'retry', 'budget', 'limit', 'window', 'drain', 'policy', 'fleet', 'agent', 'wake',
];

function corpus() {
  const rand = prng(20261213);
  const word = () => WORDS[Math.floor(rand() * WORDS.length)]!;
  const sentence = (n: number) => Array.from({ length: n }, word).join(' ') + '.';
  const paragraph = () => Array.from({ length: 2 + Math.floor(rand() * 5) }, () => sentence(6 + Math.floor(rand() * 12))).join(' ');
  const body = (sections: number) =>
    Array.from({ length: sections }, (_, i) => `## ${word()} ${i}\n\n${Array.from({ length: 2 + Math.floor(rand() * 6) }, paragraph).join('\n\n')}`).join('\n\n');
  const tagSets = [['ops'], ['ops', 'db'], ['DB'], [], ['fleet', 'ops'], ['Kimi']];
  const shared = Array.from({ length: 16 }, (_, i) => {
    const content = body(1 + (i % 5));
    const tags = tagSets[i % tagSets.length]!;
    return {
      id: i + 1,
      slug: `doc-${i + 1}`,
      title: `${word()} ${word()} guide`,
      summary: sentence(5),
      tags,
      tagsText: tags.join(' '),
      content,
      contentLength: content.length,
      chunkCount: 1,
      revision: 1 + (i % 3),
      // Pairs share a timestamp, so equal scores fall through to the id and ordinal order.
      updatedAt: `2026-12-${String(1 + Math.floor(i / 2)).padStart(2, '0')}T00:00:00.000Z`,
      deletedAt: i === 7 ? '2026-12-10T00:00:00.000Z' : null,
    };
  });
  const memory = (id: number, scope: Record<string, number>, deletedAt: string | null = null) => {
    const tags = tagSets[id % tagSets.length]!;
    return {
      id,
      ...scope,
      key: `m-${id}`,
      content: Array.from({ length: 1 + (id % 4) }, paragraph).join('\n\n'),
      tags,
      tagsText: tags.join(' '),
      updatedAt: `2026-12-${String(1 + (id % 9)).padStart(2, '0')}T00:00:00.000Z`,
      deletedAt,
    };
  };
  const mcpMemories = Array.from({ length: 30 }, (_, i) => memory(i + 1, { hostId: i % 3 === 0 ? 20 : 10 }, i === 4 ? '2026-12-09T00:00:00.000Z' : null));
  const coordProjectMemories = Array.from({ length: 30 }, (_, i) => memory(i + 1, { projectId: i % 2 ? 7 : 8 }, i === 3 ? '2026-12-09T00:00:00.000Z' : null));
  return { sharedMemories: shared, mcpMemories, coordProjectMemories };
}

const QUERIES: Array<[string, string[]]> = [
  ['recovery', []],
  ['database recovery token', []],
  ['Überprüfung cafe', []],
  ['ueberpruefung', []],
  ['DEPLOY runner', ['ops']],
  ['host_key v0_9', ['db']],
  ['lease claim worktree', ['fleet', 'ops']],
  ['', []],
  ['', ['ops']],
  ['missingword', []],
  ['kimi grok claude codex', ['kimi']],
  ['guide', []],
];

/** Queries made of tag words: the tag text is tokenized with the body, so a cache that misses a
 * tag-only change ranks these differently. */
const TAG_QUERIES: Array<[string, string[]]> = [
  ['ops', []],
  ['fleet ops', []],
  ['db kimi', []],
  ['fleet recovery', ['ops']],
];

function results(snapshot: OwnerStateSnapshot, queries: Array<[string, string[]]>) {
  return queries.map(([query, tags]) => ({
    query,
    tags,
    shared: searchOwnedKnowledge(snapshot, query, tags).map((hit) => [
      hit.memory_id, hit.ordinal, hit.score, hit.char_start, hit.char_end, hit.revision, hit.title, hit.heading, hit.tags,
    ]),
    host10: searchOwnedMemories(snapshot, 'mcpMemories', 10, query, tags).map((row) => [row.id, row.score, row.content.length]),
    host20: searchOwnedMemories(snapshot, 'mcpMemories', 20, query, tags).map((row) => [row.id, row.score]),
    project7: searchOwnedMemories(snapshot, 'coordProjectMemories', 7, query, tags).map((row) => [row.id, row.score, row.content.length]),
    project8: searchOwnedMemories(snapshot, 'coordProjectMemories', 8, query, tags).map((row) => [row.id, row.score]),
  }));
}

const next = (store: OwnerStateStore) => ({ ...store.revision(), sequence: store.revision().sequence + 1n });

describe('owner knowledge search golden', () => {
  it.each([
    ['ranked-results.jsonl', QUERIES],
    ['ranked-results-tag-words.jsonl', TAG_QUERIES],
  ] as const)('ranks the fixed corpus identically through content, title, tag and deletion changes (%s)', async (golden, queries) => {
    const seed = corpus();
    const store = new OwnerStateStore(
      new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, seed as unknown as StateSeed),
    );
    const steps: Array<{ step: string; results: ReturnType<typeof results> }> = [];
    const record = (step: string) => {
      // Twice per step: a warm second search must answer like the first.
      const first = results(store.snapshot(), queries as Array<[string, string[]]>);
      expect(results(store.snapshot(), queries as Array<[string, string[]]>)).toEqual(first);
      steps.push({ step, results: first });
    };
    const write = (change: (draft: ReturnType<OwnerStateStore['begin']>) => void) => {
      const draft = store.begin();
      change(draft);
      store.publish(draft.seal(next(store)));
    };
    const shared = (id: number) => store.snapshot().table('sharedMemories').get(id)!;
    const content = (table: 'sharedMemories' | 'mcpMemories' | 'coordProjectMemories', id: number) =>
      store.snapshot().content(table, id, 'content') as string;

    record('initial');
    write((d) => d.upsert('sharedMemories', { ...shared(2), content: 'Recovery token rotated. ' + content('sharedMemories', 2), revision: 9 } as never));
    record('content of doc 2');
    write((d) => d.upsert('sharedMemories', { ...shared(3), content: content('sharedMemories', 3), title: 'recovery runbook' } as never));
    record('title of doc 3 only');
    write((d) => d.upsert('sharedMemories', { ...shared(4), content: content('sharedMemories', 4), tags: ['ops', 'fleet'], tagsText: 'ops fleet' } as never));
    record('tags of doc 4 only');
    write((d) => d.upsert('sharedMemories', { ...shared(5), content: content('sharedMemories', 5), deletedAt: '2026-12-12T00:00:00.000Z' } as never));
    record('doc 5 deleted');
    write((d) => d.upsert('sharedMemories', { ...shared(6), content: content('sharedMemories', 6), updatedAt: '2026-12-31T00:00:00.000Z', revision: 4 } as never));
    record('metadata of doc 6 only');
    write((d) => {
      const memories = store.snapshot().table('mcpMemories');
      d.upsert('mcpMemories', { ...memories.get(2)!, content: 'recovery recovery database' } as never);
      d.upsert('mcpMemories', { ...memories.get(3)!, content: content('mcpMemories', 3), tags: ['ops'], tagsText: 'ops' } as never);
      d.remove('mcpMemories', 5);
      const projects = store.snapshot().table('coordProjectMemories');
      d.upsert('coordProjectMemories', { ...projects.get(2)!, content: content('coordProjectMemories', 2), deletedAt: '2026-12-12T00:00:00.000Z' } as never);
      d.upsert('coordProjectMemories', { ...projects.get(6)!, content: 'deploy runner deploy', updatedAt: '2026-12-30T00:00:00.000Z' } as never);
    });
    record('host and project memories');
    write((d) => {
      d.upsert('sharedMemories', {
        ...shared(1), id: 99, slug: 'new', title: 'database lease', content: '# Fresh\n\nrecovery database lease', contentLength: 33, revision: 1, deletedAt: null,
      } as never);
      d.remove('sharedMemories', 9);
    });
    record('doc added and doc removed');

    const lines = steps.flatMap(({ step, results }) => results.map((result) => JSON.stringify({ step, ...result })));
    await expect(lines.join('\n') + '\n').toMatchFileSnapshot(`../../golden/runtime-knowledge/${golden}`);
  });
});

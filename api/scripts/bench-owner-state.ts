/**
 * Micro-benchmark of owner-state writes and reads (DB-08). Not part of any test run.
 *
 *   npx tsx scripts/bench-owner-state.ts [messages=19098] [iterations=2000]
 *
 * Synthetic agent_bus_messages rows with roughly production cardinality (2026-12-04 profile:
 * 19,098 messages): every column ending in Id is indexed, most optional ids are null.
 * Prints p50/p95/max in milliseconds per operation, measured on the event loop.
 */
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { OwnerStateSnapshot, OwnerStateStore } from '../src/control-plane/state/store.js';
import type { StateSeed } from '../src/control-plane/state/catalog.js';

const messages = Number(process.argv[2] ?? 19_098);
const iterations = Number(process.argv[3] ?? 2000);

/** mulberry32, so every run measures the same rows. */
function prng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = prng(42);
const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}-${i}-${'0'.repeat(24)}`);
const conversations = ids('conv', 2000);
const addresses = ids('addr', 300);
const sessions = ids('sess', 1000);
const statuses = ['queued', 'leased', 'accepted', 'completed', 'dead', 'expired'];
const kinds = ['message', 'request', 'notice'];
let serial = 0;

function message(): Record<string, unknown> {
  const id = randomUUID();
  return {
    id,
    conversationId: pick(conversations),
    replyToMessageId: rand() < 0.3 ? randomUUID() : null,
    redriveOfMessageId: null,
    senderAddressId: pick(addresses),
    senderSessionId: rand() < 0.8 ? pick(sessions) : null,
    targetSessionId: rand() < 0.5 ? pick(sessions) : null,
    targetAddressId: pick(addresses),
    kind: pick(kinds),
    relatedWorkId: rand() < 0.1 ? randomUUID() : null,
    forwardedMessageId: null,
    connectorGrantId: null,
    digestId: rand() < 0.05 ? randomUUID() : null,
    supersededById: null,
    clientMessageId: rand() < 0.6 ? randomUUID() : null,
    status: pick(statuses),
    claimId: null,
    ownerInstanceId: rand() < 0.2 ? 'owner-1' : null,
    deliverySessionId: rand() < 0.4 ? pick(sessions) : null,
    deliveryUpstreamSessionId: null,
    sequence: serial++,
    deliveryClass: 'normal',
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
  };
}

function stats(label: string, samples: number[]): void {
  const sorted = samples.toSorted((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
  console.log(
    `${label.padEnd(34)} p50 ${at(0.5).toFixed(3).padStart(8)}  p95 ${at(0.95).toFixed(3).padStart(8)}  max ${sorted[sorted.length - 1]!.toFixed(3).padStart(8)}  (n=${samples.length})`,
  );
}
const next = (store: OwnerStateStore) => ({ ...store.revision(), sequence: store.revision().sequence + 1n });

const rows = Array.from({ length: messages }, message);
let started = performance.now();
const store = new OwnerStateStore(
  new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, { agentBusMessages: rows } as unknown as StateSeed),
);
console.log(`node ${process.version}, ${messages} messages, built in ${(performance.now() - started).toFixed(0)} ms`);

// Warm up the JIT on both paths before measuring.
for (let i = 0; i < 200; i++) {
  const draft = store.begin();
  draft.upsert('agentBusMessages', message() as never);
  store.publish(draft.seal(next(store)));
}

const insert: number[] = [];
for (let i = 0; i < iterations; i++) {
  started = performance.now();
  const draft = store.begin();
  draft.upsert('agentBusMessages', message() as never);
  store.publish(draft.seal(next(store)));
  insert.push(performance.now() - started);
}
stats('insert one message, commit', insert);

const keys = store.snapshot().messages.all().map((row) => row.id);
const statusUpdate: number[] = [];
for (let i = 0; i < iterations; i++) {
  const current = store.snapshot().messages.get(pick(keys))!;
  started = performance.now();
  const draft = store.begin();
  draft.upsert('agentBusMessages', { ...current, status: pick(statuses), updatedAt: new Date().toISOString() } as never);
  store.publish(draft.seal(next(store)));
  statusUpdate.push(performance.now() - started);
}
stats('status update, commit', statusUpdate);

const composed: number[] = [];
for (let i = 0; i < Math.min(iterations, 500); i++) {
  started = performance.now();
  const draft = store.begin();
  for (let n = 0; n < 4; n++) {
    draft.upsert('agentBusMessages', message() as never);
    draft.table('agentBusMessages').by('status', 'queued');
  }
  store.publish(draft.seal(next(store)));
  composed.push(performance.now() - started);
}
stats('4 inserts, read after each, commit', composed);

const remove: number[] = [];
for (let i = 0; i < Math.min(iterations, 1000); i++) {
  const key = keys[i]!;
  started = performance.now();
  const draft = store.begin();
  draft.remove('agentBusMessages', key);
  store.publish(draft.seal(next(store)));
  remove.push(performance.now() - started);
}
stats('delete one message, commit', remove);

const view = store.snapshot().messages;
const live = view.all().map((row) => row.id);
const get: number[] = [];
for (let i = 0; i < 20_000; i++) {
  const key = pick(live);
  started = performance.now();
  view.get(key);
  get.push(performance.now() - started);
}
stats('get by key', get);
const by: number[] = [];
for (let i = 0; i < 2000; i++) {
  const conversation = pick(conversations);
  started = performance.now();
  view.by('conversationId', conversation);
  by.push(performance.now() - started);
}
stats('by(conversationId)', by);
const all: number[] = [];
for (let i = 0; i < 50; i++) {
  const draft = store.begin();
  draft.upsert('agentBusMessages', message() as never);
  store.publish(draft.seal(next(store)));
  started = performance.now();
  store.snapshot().messages.all();
  all.push(performance.now() - started);
}
stats('all() on a fresh view', all);

// One document write into a store holding about 10 MB of bodies.
const docs = Array.from({ length: 400 }, (_, i) => ({
  id: i + 1, slug: `doc-${i}`, title: 'doc', content: 'x'.repeat(25_000), revision: 1, updatedAt: '2026-12-04T00:00:00.000Z',
}));
const content = new OwnerStateStore(
  new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, { sharedMemories: docs } as unknown as StateSeed),
);
const documentWrite: number[] = [];
for (let i = 0; i < 300; i++) {
  const row = content.snapshot().table('sharedMemories').get(1 + (i % 400))!;
  started = performance.now();
  const draft = content.begin();
  draft.upsert('sharedMemories', { ...row, content: 'y'.repeat(25_000 + (i % 7)), revision: i + 2 } as never);
  content.publish(draft.seal(next(content)));
  documentWrite.push(performance.now() - started);
}
stats('document write, 10 MB of bodies', documentWrite);

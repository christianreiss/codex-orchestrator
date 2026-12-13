import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { EntityView, OwnerStateSnapshot, OwnerStateStore } from '../../../src/control-plane/state/store.js';
import { stateIndexFields, type OwnedTableName, type StateSeed } from '../../../src/control-plane/state/catalog.js';

/**
 * Long chains of derived table views against a full rebuild. Unlike draft-derive.test.ts this
 * runs hundreds of keys through hundreds of commits on the table with the most indexes, so every
 * representation that stacks changes on a shared base, and folds them back in, is crossed many
 * times. Views read earlier are checked again after later commits: they must never change.
 */

type Row = Record<string, unknown>;

/** mulberry32: a small seeded PRNG, so a failing sequence replays exactly. */
function prng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Spec {
  readonly name: OwnedTableName;
  readonly universe: number;
  readonly initial: number;
  identity(i: number): Row;
  key(i: number): string;
  readonly pools: Readonly<Record<string, readonly unknown[]>>;
  extra(rand: () => number): Row;
}
const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
const specs: readonly Spec[] = [
  {
    name: 'agentBusMessages',
    universe: 700,
    initial: 400,
    identity: (i) => ({ id: `m${i}` }),
    key: (i) => `m${i}`,
    pools: {
      conversationId: ids('c', 6),
      // Mostly null: the null bucket is as large as the table.
      replyToMessageId: [null, null, null, null, 'm1', 'm2'],
      redriveOfMessageId: [null],
      senderAddressId: ids('a', 10),
      senderSessionId: [null, ...ids('s', 4)],
      targetSessionId: [null, ...ids('s', 4)],
      targetAddressId: ids('a', 10),
      kind: ['message', 'notice', 'request'],
      relatedWorkId: [null, 'w1'],
      forwardedMessageId: [null],
      connectorGrantId: [null, 'g1'],
      digestId: [null, 'd1', 'd2'],
      supersededById: [null],
      clientMessageId: [null, ...ids('k', 3)],
      status: ['queued', 'leased', 'accepted', 'completed', 'dead'],
      claimId: [null, 'cl1'],
      ownerInstanceId: [null, 'o1', 'o2'],
      deliverySessionId: [null, ...ids('s', 4)],
      deliveryUpstreamSessionId: [null, 'u1'],
    },
    extra: (rand) => ({ sequence: Math.floor(rand() * 1000), updatedAt: `t${Math.floor(rand() * 99)}` }),
  },
  {
    // Rows only: no index besides the key.
    name: 'versions',
    universe: 600,
    initial: 300,
    identity: (i) => ({ name: `v${i}` }),
    key: (i) => `v${i}`,
    pools: {},
    extra: (rand) => ({ version: String(Math.floor(rand() * 50)), updatedAt: `t${Math.floor(rand() * 99)}` }),
  },
];

function oracle(spec: Spec, model: ReadonlyMap<string, Row>): EntityView<OwnedTableName> {
  return new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, {
    [spec.name]: [...model.values()],
  } as unknown as StateSeed).table(spec.name);
}

/** Everything a reader can observe, as one string: deep equality on hundreds of rows per check
 * would make this test take minutes. Rows hold only strings, numbers and null. */
function observed(spec: Spec, view: EntityView<OwnedTableName>): string {
  const parts: unknown[] = [view.size, view.metadataBytes, view.all()];
  for (let i = 0; i < spec.universe; i++) parts.push(view.has(spec.key(i)), view.get(spec.key(i)) ?? null);
  for (const field of stateIndexFields(spec.name))
    for (const value of new Set([null, ...(spec.pools[field] ?? [])]))
      // Bucket membership and order by key; the rows themselves are compared through all().
      parts.push(field, value, view.by(field as never, value as never).map((row) => (row as Row).id));
  return JSON.stringify(parts);
}

function expectSame(spec: Spec, view: EntityView<OwnedTableName>, model: ReadonlyMap<string, Row>): void {
  const actual = observed(spec, view);
  const expected = observed(spec, oracle(spec, model));
  if (actual !== expected) expect(JSON.parse(actual)).toEqual(JSON.parse(expected));
}

const next = (store: OwnerStateStore) => ({ ...store.revision(), sequence: store.revision().sequence + 1n });

describe('long chains of derived table views', () => {
  it.each(specs.flatMap((spec) => [7, 8].map((seed) => [spec.name, seed, spec] as const)))(
    'match a full rebuild across hundreds of commits (%s, seed %i)',
    (_name, seed, spec) => {
      const rand = prng(seed);
      const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
      const fresh = (i: number): Row => ({
        ...Object.fromEntries(Object.entries(spec.pools).map(([field, pool]) => [field, pick(pool)])),
        ...spec.identity(i),
        ...spec.extra(rand),
      });
      const mutate = (row: Row): Row => {
        const changed = { ...row, ...spec.extra(rand) };
        const fields = Object.keys(spec.pools);
        for (let n = Math.floor(rand() * 4); n > 0 && fields.length; n--) {
          const field = pick(fields);
          changed[field] = pick(spec.pools[field]!);
        }
        return changed;
      };
      const keyText = (i: number) => JSON.stringify([spec.key(i)]);

      let published = new Map<string, Row>();
      for (let i = 0; i < spec.initial; i++) published.set(keyText(i), fresh(i));
      const store = new OwnerStateStore(
        new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, {
          [spec.name]: [...published.values()],
        } as unknown as StateSeed),
      );
      const history: [EntityView<OwnedTableName>, Map<string, Row>][] = [
        [store.snapshot().table(spec.name), new Map(published)],
      ];
      for (let round = 0; round < 100; round++) {
        const draft = store.begin();
        const model = new Map(published);
        const reads: [EntityView<OwnedTableName>, Map<string, Row>][] = [];
        // Mostly small commits, sometimes a burst larger than any fold-in threshold.
        const ops = rand() < 0.1 ? 60 + Math.floor(rand() * 120) : 1 + Math.floor(rand() * 12);
        for (let op = 0; op < ops; op++) {
          const i = Math.floor(rand() * spec.universe);
          const key = keyText(i);
          const roll = rand();
          if (roll < 0.45) {
            const current = model.get(key);
            const row = current && rand() < 0.7 ? mutate(current) : fresh(i);
            draft.upsert(spec.name, row as never);
            model.set(key, row);
          } else if (roll < 0.6) {
            draft.remove(spec.name, spec.key(i));
            model.delete(key);
          } else if (roll < 0.68) {
            const current = draft.table(spec.name).get(spec.key(i));
            if (current) {
              draft.removeRow(spec.name, current);
              model.delete(key);
            }
          } else if (roll < 0.85) {
            // Remove then reinsert: the key moves to the end.
            const row = fresh(i);
            draft.remove(spec.name, spec.key(i));
            model.delete(key);
            draft.upsert(spec.name, row as never);
            model.set(key, row);
          } else if (roll < 0.9) {
            reads.push([draft.table(spec.name), new Map(model)]);
          }
        }
        reads.push([draft.table(spec.name), new Map(model)]);
        // The final draft view, and one earlier read of this draft; the rest join the history.
        expectSame(spec, ...reads[reads.length - 1]!);
        if (reads.length > 1) expectSame(spec, ...pick(reads.slice(0, -1)));
        if (rand() < 0.85) {
          store.publish(draft.seal(next(store)));
          published = model;
          expectSame(spec, store.snapshot().table(spec.name), published);
          history.push([store.snapshot().table(spec.name), new Map(published)]);
        }
        // Drafts read in this round stay valid after the commit and after later commits.
        history.push(...reads);
        if (round % 10 === 9)
          for (let n = 0; n < 4; n++) {
            const [view, snapshot] = pick(history);
            expectSame(spec, view, snapshot);
          }
      }
      for (const [view, snapshot] of history.slice(0, 3)) expectSame(spec, view, snapshot);
    },
    60_000,
  );
});

describe('owned content bytes across drafts', () => {
  it.each([3, 4])('equal a full recount after writes, removals, null bodies and reads (seed %i)', (seed) => {
    const rand = prng(seed);
    const at = '2026-12-04T00:00:00.000Z';
    const body = () => (rand() < 0.15 ? null : 'ä€x'.repeat(Math.floor(rand() * 400)));
    const memory = (id: number) => ({ id, slug: `m${id}`, title: 't', content: body(), revision: 1, updatedAt: at });
    const note = (id: number) => ({ id, projectId: 1, title: 'n', body: body(), updatedAt: at });
    let published = { sharedMemories: new Map<number, Row>(), coordProjectNotes: new Map<number, Row>() };
    for (let id = 1; id <= 40; id++) {
      published.sharedMemories.set(id, memory(id));
      published.coordProjectNotes.set(id, note(id));
    }
    const build = (model: typeof published) =>
      new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, {
        sharedMemories: [...model.sharedMemories.values()],
        coordProjectNotes: [...model.coordProjectNotes.values()],
      } as unknown as StateSeed);
    const store = new OwnerStateStore(build(published));
    for (let round = 0; round < 120; round++) {
      const draft = store.begin();
      const model = { sharedMemories: new Map(published.sharedMemories), coordProjectNotes: new Map(published.coordProjectNotes) };
      for (let op = 1 + Math.floor(rand() * 8); op > 0; op--) {
        const table = rand() < 0.5 ? 'sharedMemories' : 'coordProjectNotes';
        const id = 1 + Math.floor(rand() * 60);
        const roll = rand();
        if (roll < 0.55) {
          const row = table === 'sharedMemories' ? memory(id) : note(id);
          draft.upsert(table, row as never);
          model[table].set(id, row);
        } else if (roll < 0.75) {
          draft.remove(table, id);
          model[table].delete(id);
        } else {
          // A read publishes the draft's contents; the next write must not change what it saw.
          const view = draft.view();
          const bytes = view.contentBytes;
          expect(bytes).toBe(build(model).contentBytes);
          draft.upsert(table, (table === 'sharedMemories' ? memory(id) : note(id)) as never);
          draft.remove(table, id);
          model[table].delete(id);
          expect(view.contentBytes).toBe(bytes);
        }
      }
      expect(draft.view().contentBytes).toBe(build(model).contentBytes);
      if (rand() < 0.8) {
        store.publish(draft.seal(next(store)));
        published = model;
        expect(store.snapshot().contentBytes).toBe(build(published).contentBytes);
      }
    }
  });
});

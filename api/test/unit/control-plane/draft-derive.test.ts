import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { EntityView, OwnerStateSnapshot, OwnerStateStore } from '../../../src/control-plane/state/store.js';
import {
  stateColumns,
  stateIndexFields,
  stateKeyFields,
  type OwnedTableName,
  type StateRow,
  type StateSeed,
} from '../../../src/control-plane/state/catalog.js';
import { stageUpdate } from '../../../src/control-plane/state/rows.js';
import type { OwnerMutationContext } from '../../../src/control-plane/state/runtime.js';

type Row = Record<string, unknown>;
type Key = string | number | (string | number)[];
const now = '2026-12-03T00:00:00.000Z';
const next = (store: OwnerStateStore) => ({ ...store.revision(), sequence: store.revision().sequence + 1n });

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
  /** The row identity for universe slot i, as row fields and as a get() key. */
  identity(i: number): Row;
  key(i: number): Key;
  /** Few distinct values per indexed non-key field, so buckets hold several keys. */
  readonly pools: Readonly<Record<string, readonly unknown[]>>;
  extra(rand: () => number): Row;
}
const specs: readonly Spec[] = [
  {
    name: 'agentWatchdogs',
    identity: (i) => ({ id: `w${i}` }),
    key: (i) => `w${i}`,
    pools: {
      status: ['watching', 'recovering', 'completed'],
      scheduleId: ['s1', 's2', 's3', 's4'],
      sessionId: ['x', 'y'],
      targetAddressId: ['a1', 'a2', 'a3'],
      nativeSessionId: ['n1', 'n2'],
      messageId: [null, 'm1', 'm2'],
      quotaAccountId: [null, 1, 2],
      quotaStopId: [null, 'q1'],
    },
    extra: (rand) => ({ version: Math.floor(rand() * 5), lastProgressAt: `t${Math.floor(rand() * 9)}` }),
  },
  {
    // Composite identity whose key fields are its only indexed fields.
    name: 'agentRoomReads',
    identity: (i) => ({ roomId: `r${i % 5}`, adminId: Math.floor(i / 5) }),
    key: (i) => [`r${i % 5}`, Math.floor(i / 5)],
    pools: {},
    extra: (rand) => ({ readAt: `t${Math.floor(rand() * 9)}` }),
  },
];

const UNIVERSE = 48;

/** The pre-derivation draft semantics: a Map copy of the base mutated by set/delete, rebuilt
 * in full. Map#set keeps a present key's place and appends an absent (or removed) one. */
function oracle(spec: Spec, model: ReadonlyMap<string, Row>): EntityView<OwnedTableName> {
  return new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, {
    [spec.name]: [...model.values()],
  } as unknown as StateSeed).table(spec.name);
}

function expectSame(
  spec: Spec,
  view: EntityView<OwnedTableName>,
  model: ReadonlyMap<string, Row>,
  values: ReadonlyMap<string, ReadonlySet<unknown>>,
): void {
  const expected = oracle(spec, model);
  expect(view.size).toBe(expected.size);
  expect(view.metadataBytes).toBe(expected.metadataBytes);
  // Order-sensitive: all() and every by() bucket follow row order.
  expect(view.all()).toEqual(expected.all());
  for (let i = 0; i < UNIVERSE; i++) {
    expect(view.has(spec.key(i))).toBe(expected.has(spec.key(i)));
    expect(view.get(spec.key(i))).toEqual(expected.get(spec.key(i)));
  }
  for (const field of stateIndexFields(spec.name))
    for (const value of values.get(field) ?? [null])
      expect(view.by(field as never, value as never)).toEqual(expected.by(field as never, value as never));
}

describe('derived draft table views', () => {
  it.each(specs.flatMap((spec) => [1, 2, 3].map((seed) => [spec.name, seed, spec] as const)))(
    'match a full rebuild after random writes (%s, seed %i)',
    (_name, seed, spec) => {
      const rand = prng(seed);
      const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
      const values = new Map<string, Set<unknown>>(
        stateIndexFields(spec.name).map((field) => [field, new Set([null])]),
      );
      const seen = (row: Row) => {
        for (const [field, set] of values) set.add(row[field]);
        return row;
      };
      const fresh = (i: number): Row =>
        seen({
          ...spec.identity(i),
          ...Object.fromEntries(Object.entries(spec.pools).map(([field, pool]) => [field, pick(pool)])),
          ...spec.extra(rand),
        });
      // Change zero to two indexed fields, so in-place writes both keep and move buckets.
      const mutate = (row: Row): Row => {
        const changed = { ...row, ...spec.extra(rand) };
        const fields = Object.keys(spec.pools);
        for (let n = Math.floor(rand() * 3); n > 0 && fields.length; n--) {
          const field = pick(fields);
          changed[field] = pick(spec.pools[field]!);
        }
        return seen(changed);
      };
      const keyText = (i: number) =>
        JSON.stringify(stateKeyFields(spec.name).map((field) => spec.identity(i)[field]));

      let published = new Map<string, Row>();
      for (let i = 0; i < 30; i++) published.set(keyText(i), fresh(i));
      const store = new OwnerStateStore(
        new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, {
          [spec.name]: [...published.values()],
        } as unknown as StateSeed),
      );
      for (let round = 0; round < 40; round++) {
        const base = store.snapshot();
        const baseModel = published;
        const draft = store.begin();
        const model = new Map(published);
        const reads: [EntityView<OwnedTableName>, Map<string, Row>][] = [];
        for (let op = 1 + Math.floor(rand() * 14); op > 0; op--) {
          const i = Math.floor(rand() * UNIVERSE);
          const key = keyText(i);
          const roll = rand();
          if (roll < 0.35) {
            const current = model.get(key);
            const row = current && rand() < 0.7 ? mutate(current) : fresh(i);
            draft.upsert(spec.name, row as never);
            model.set(key, row);
          } else if (roll < 0.5) {
            // Removing an absent key is a no-op that still touches the table.
            draft.remove(spec.name, spec.key(i));
            model.delete(key);
          } else if (roll < 0.6) {
            const current = draft.table(spec.name).get(spec.key(i));
            if (current) {
              draft.removeRow(spec.name, current);
              model.delete(key);
            }
          } else if (roll < 0.75) {
            // Remove then reinsert: the key moves to the end, even in the same draft.
            const row = fresh(i);
            draft.remove(spec.name, spec.key(i));
            model.delete(key);
            draft.upsert(spec.name, row as never);
            model.set(key, row);
          } else {
            const view = draft.table(spec.name);
            expect(draft.table(spec.name)).toBe(view);
            expect(draft.get(spec.name, spec.key(i))).toEqual(view.get(spec.key(i)));
            reads.push([view, new Map(model)]);
          }
        }
        reads.push([draft.table(spec.name), new Map(model)]);
        // Earlier reads are snapshots of their moment, never patched by later writes.
        for (const [view, snapshot] of reads) expectSame(spec, view, snapshot, values);
        expect(draft.view().table(spec.name)).toBe(draft.table(spec.name));
        if (rand() < 0.8) {
          store.publish(draft.seal(next(store)));
          published = model;
          expectSame(spec, store.snapshot().table(spec.name), published, values);
        }
        expectSame(spec, base.table(spec.name), baseModel, values);
      }
    },
  );

  it('hands its table views to view() and seal() instead of rebuilding them', () => {
    const version = (name: string, value: string) => ({ name, version: value, updatedAt: now });
    const store = new OwnerStateStore(
      new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, {
        versions: [version('a', '1')],
      } as unknown as StateSeed),
    );
    const draft = store.begin();
    draft.upsert('versions', version('b', '1'));
    const table = draft.table('versions');
    expect(draft.view().table('versions')).toBe(table);
    expect(draft.view().table('hosts')).toBe(store.snapshot().table('hosts'));
    store.publish(draft.seal(next(store)));
    expect(store.snapshot().table('versions')).toBe(table);
    expect(
      store
        .snapshot()
        .settings.all()
        .map((row) => row.name),
    ).toEqual(['a', 'b']);
  });

  it('composes one write into a 5,000-row table without revisiting unchanged rows', () => {
    const statuses = ['watching', 'recovering', 'completed'];
    const rows = Array.from({ length: 5000 }, (_, i) => ({
      id: `w${i}`,
      status: statuses[i % 3],
      scheduleId: `s${i}`,
      sessionId: `x${i % 50}`,
      targetAddressId: `a${i % 200}`,
      messageId: i % 2 ? `m${i}` : null,
      version: 1,
      updatedAt: now,
    }));
    const store = new OwnerStateStore(
      new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, {
        agentWatchdogs: rows,
      } as unknown as StateSeed),
    );
    const keyFor = vi.spyOn(EntityView.prototype, 'keyFor');
    const stringify = vi.spyOn(JSON, 'stringify');
    // Index buckets are arrays; a rebuild writes one per row and indexed field.
    const set = vi.spyOn(Map.prototype, 'set');
    try {
      const draft = store.begin();
      draft.upsert('agentWatchdogs', { ...rows[42]!, status: 'completed', version: 2 } as never);
      const table = draft.table('agentWatchdogs');
      expect(table.get('w42')?.status).toBe('completed');
      draft.view();
      store.publish(draft.seal(next(store)));
      expect(keyFor.mock.calls.length).toBeLessThan(10);
      expect(stringify.mock.calls.length).toBeLessThan(50);
      expect(set.mock.calls.filter(([, value]) => Array.isArray(value)).length).toBeLessThan(50);
    } finally {
      keyFor.mockRestore();
      stringify.mockRestore();
      set.mockRestore();
    }
    const completed = store.snapshot().table('agentWatchdogs').by('status', 'completed');
    expect(completed).toHaveLength(1667);
    // In row order: after the 14 completed rows w2 … w41 that precede it.
    expect(completed.findIndex((row) => row.id === 'w42')).toBe(14);
    expect(store.snapshot().table('agentWatchdogs').by('status', 'watching')).toHaveLength(1666);
  });

  it('commits an insert and a delete into a 5,000-row table without copying its row map or indexes', () => {
    const rows = Array.from({ length: 5000 }, (_, i) => ({
      id: `w${i}`,
      status: ['watching', 'recovering', 'completed'][i % 3],
      scheduleId: `s${i}`,
      sessionId: `x${i % 50}`,
      targetAddressId: `a${i % 200}`,
      messageId: i % 2 ? `m${i}` : null,
      version: 1,
      updatedAt: now,
    }));
    const store = new OwnerStateStore(
      new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, {
        agentWatchdogs: rows,
      } as unknown as StateSeed),
    );
    // Every Map entry written counts, including those a Map copy writes one by one.
    const set = vi.spyOn(Map.prototype, 'set');
    try {
      for (const write of [
        (draft: ReturnType<OwnerStateStore['begin']>) =>
          draft.upsert('agentWatchdogs', { ...rows[0]!, id: 'new', scheduleId: 'new' } as never),
        (draft: ReturnType<OwnerStateStore['begin']>) => draft.remove('agentWatchdogs', 'w7'),
      ]) {
        set.mockClear();
        const draft = store.begin();
        write(draft);
        draft.table('agentWatchdogs').by('status', 'watching');
        store.publish(draft.seal(next(store)));
        expect(set.mock.calls.length).toBeLessThan(1000);
      }
    } finally {
      set.mockRestore();
    }
    const table = store.snapshot().table('agentWatchdogs');
    expect(table.size).toBe(5000);
    expect(table.all().at(-1)?.id).toBe('new');
    expect(table.get('w7')).toBeUndefined();
    expect(table.by('scheduleId', 'new')).toHaveLength(1);
  });

  it('stages updates by key without composing the table', () => {
    const rows = Array.from({ length: 5000 }, (_, i) => ({ name: `v${i}`, version: '1', updatedAt: now }));
    const store = new OwnerStateStore(
      new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, {
        versions: rows,
      } as unknown as StateSeed),
    );
    const draft = store.begin();
    const context = {
      draft,
      persistence: 'volatile',
      write: () => {
        throw new Error('volatile');
      },
    } as unknown as OwnerMutationContext;
    const set = vi.spyOn(Map.prototype, 'set');
    let updated: Readonly<StateRow<'versions'>>;
    try {
      for (let i = 0; i < 3; i++)
        updated = stageUpdate(context, 'versions', 'v7', { version: String(i + 2) });
      // A composed 5,000-row view would copy its row map once per write.
      expect(set.mock.calls.length).toBeLessThan(100);
    } finally {
      set.mockRestore();
    }
    expect(updated!).toEqual({ name: 'v7', version: '4', updatedAt: now });
    expect(draft.table('versions').get('v7')).toBe(updated!);
    expect(() => stageUpdate(context, 'versions', 'missing', { version: '2' })).toThrow('missing owned row');
  });

  it('reads one staged row like table().get, including defensive copies', () => {
    const store = new OwnerStateStore(
      new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, {
        versions: [{ name: 'a', version: '1', updatedAt: now }],
        hosts: [{ id: 1, apiKeyHash: 'key', insecureEnabledUntil: new Date('2026-10-24T00:00:00Z') }],
      } as unknown as StateSeed),
    );
    const draft = store.begin();
    expect(draft.get('versions', 'a')).toBe(store.snapshot().settings.get('a'));
    draft.upsert('versions', { name: 'a', version: '2', updatedAt: now });
    expect(draft.get('versions', 'a')?.version).toBe('2');
    draft.remove('versions', 'a');
    expect(draft.get('versions', 'a')).toBeUndefined();
    draft.upsert('versions', { name: 'a', version: '3', updatedAt: now });
    expect(draft.get('versions', 'a')).toBe(draft.table('versions').get('a'));
    const host = draft.get('hosts', 1)!;
    host.insecureEnabledUntil!.setUTCFullYear(1990);
    expect(draft.get('hosts', 1)!.insecureEnabledUntil!.getUTCFullYear()).toBe(2026);
    draft.upsert('hosts', { ...draft.get('hosts', 1)!, apiKeyHash: 'other' });
    expect(draft.table('hosts').by('apiKeyHash', 'key')).toHaveLength(0);
    expect(draft.table('hosts').by('apiKeyHash', 'other')).toHaveLength(1);
    expect(store.snapshot().hosts.by('apiKeyHash', 'key')).toHaveLength(1);
  });

  it('rejects a non-scalar indexed value when it is written, not when it is read', () => {
    const store = new OwnerStateStore(new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }));
    const draft = store.begin();
    expect(() => draft.upsert('agentWatchdogs', { id: 'w', status: { nested: true } } as never)).toThrow(
      'State index requires a scalar value',
    );
    expect(() => draft.upsert('agentWatchdogs', { status: 'watching' } as never)).toThrow(
      'Missing stable state key',
    );
    expect(draft.hasChanges()).toBe(false);
  });

  it('keeps memoized catalog lookups isolated from callers that extend them', () => {
    // Hydration adds body and SQL columns to its selection; the memo must not keep them.
    const selection = stateColumns('secrets') as Record<string, unknown>;
    selection.valueEnc = { cold: true };
    expect(stateColumns('secrets')).not.toHaveProperty('valueEnc');
    expect(stateColumns('secrets')).not.toBe(stateColumns('secrets'));
    expect(stateKeyFields('agentRoomReads')).toBe(stateKeyFields('agentRoomReads'));
    expect(Object.isFrozen(stateKeyFields('agentRoomReads'))).toBe(true);
    expect(Object.isFrozen(stateIndexFields('agentWatchdogs'))).toBe(true);
    const snapshot = new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, {
      secrets: [{ id: 1, slug: 'test', valueEnc: 'sbox:secret' }],
    } as unknown as StateSeed);
    expect(snapshot.table('secrets').get(1)).not.toHaveProperty('valueEnc');
  });
});

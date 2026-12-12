import { randomUUID } from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import { OwnerStateSnapshot, OwnerStateStore } from '../../../src/control-plane/state/store.js';
import { ownerStateWarnings, watchOwnerStateLimits } from '../../../src/control-plane/state/limits.js';
import type { StateRow } from '../../../src/control-plane/state/catalog.js';
const epoch = randomUUID(),
  initial = { epoch, sequence: 0n };
const setting = (name: string, version = '1') => ({ name, version, updatedAt: '2026-10-24T00:00:00Z' });
const next = (store: OwnerStateStore) => ({ epoch, sequence: store.revision().sequence + 1n });
describe('runtime owner metadata limits', () => {
  it('rejects per-table overflow without publishing or evicting existing obligations', () => {
    const store = new OwnerStateStore(new OwnerStateSnapshot(initial, { versions: [setting('a')] }), {
      rowsPerTable: 1,
    });
    const before = store.snapshot(),
      draft = store.begin();
    draft.upsert('versions', setting('b'));
    const prepared = draft.seal(next(store));
    expect(() => store.validate(prepared)).toThrow('row limit for versions');
    expect(() => store.publish(prepared)).toThrow('row limit for versions');
    expect(store.snapshot()).toBe(before);
    expect(store.snapshot().settings.get('a')).toBeDefined();
    expect(store.snapshot().settings.get('b')).toBeUndefined();
    const replacement = store.begin();
    replacement.remove('versions', 'a');
    replacement.upsert('versions', setting('b'));
    store.publish(replacement.seal(next(store)));
    expect(store.snapshot().settings.get('b')).toBeDefined();
  });
  it('counts total rows across tables and derived aggregates', () => {
    const store = new OwnerStateStore(new OwnerStateSnapshot(initial, { versions: [setting('a')] }), {
      totalRows: 1,
    });
    const draft = store.begin();
    draft.upsert('providerAccounts', {
      id: 1,
      engine: 'codex',
      state: 'enabled',
    } as StateRow<'providerAccounts'>);
    expect(() => store.validate(draft.seal(next(store)))).toThrow('total row limit');
    const aggregate = store.begin();
    aggregate.adjustMessagingTotals({ responses: [{ engine: 'codex', count: 1 }] });
    expect(() => store.validate(aggregate.seal(next(store)))).toThrow('total row limit');
    const removal = store.begin();
    removal.remove('versions', 'a');
    removal.adjustMessagingTotals({ responses: [{ engine: 'codex', count: 1 }] });
    store.publish(removal.seal(next(store)));
    expect(store.snapshot().metadataUsage.rows).toBe(1);
  });
  it('measures UTF8 projected metadata updates and credits removals exactly', () => {
    const snapshot = new OwnerStateSnapshot(initial, { versions: [setting('a', 'a')] });
    const store = new OwnerStateStore(snapshot, { metadataBytes: snapshot.metadataUsage.metadataBytes });
    const draft = store.begin();
    draft.upsert('versions', setting('a', '🙂'));
    expect(draft.view().metadataUsage.metadataBytes - snapshot.metadataUsage.metadataBytes).toBe(3);
    expect(() => store.validate(draft.seal(next(store)))).toThrow('metadata byte limit');
    const replacement = store.begin();
    replacement.remove('versions', 'a');
    replacement.upsert('versions', setting('b', 'b'));
    store.publish(replacement.seal(next(store)));
    expect(store.snapshot().metadataUsage.metadataBytes).toBe(snapshot.metadataUsage.metadataBytes);
    const removed = store.begin();
    removed.remove('versions', 'b');
    store.publish(removed.seal(next(store)));
    expect(store.snapshot().metadataUsage.metadataBytes).toBe(
      new OwnerStateSnapshot(initial).metadataUsage.metadataBytes,
    );
  });
  it('charges privately owned current bodies and reuses unchanged row measurements', () => {
    const snapshot = new OwnerStateSnapshot(initial, {
      versions: [setting('untouched'), setting('changed')],
    });
    const store = new OwnerStateStore(snapshot),
      draft = store.begin();
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      draft.upsert('versions', setting('changed', '2'));
      store.publish(draft.seal(next(store)));
      expect(
        stringify.mock.calls.some(
          ([value]) => value && typeof value === 'object' && 'name' in value && value.name === 'untouched',
        ),
      ).toBe(false);
    } finally {
      stringify.mockRestore();
    }
    const payload = { id: 1, engine: 'codex', body: 'a' } as unknown as StateRow<'authPayloads'>;
    const small = new OwnerStateSnapshot(initial, { authPayloads: [payload] });
    const large = new OwnerStateSnapshot(initial, {
      authPayloads: [{ ...payload, body: 'a'.repeat(100_000) } as unknown as StateRow<'authPayloads'>],
    });
    expect(large.metadataUsage.metadataBytes - small.metadataUsage.metadataBytes).toBe(99_999);
    expect(large.table('authPayloads').get(1)).not.toHaveProperty('body');
  });
  it('loads a state over a limit, then accepts everything that does not grow it', () => {
    const snapshot = new OwnerStateSnapshot(initial, { versions: [setting('a'), setting('b')] });
    const store = new OwnerStateStore(snapshot, { rowsPerTable: 1 });
    const replace = store.begin();
    replace.remove('versions', 'b');
    replace.upsert('versions', setting('c'));
    store.publish(replace.seal(next(store)));
    const grow = store.begin();
    grow.upsert('versions', setting('d'));
    expect(() => store.validate(grow.seal(next(store)))).toThrow(
      expect.objectContaining({ status: 507, code: 'owner_state_limit', message: expect.stringContaining('3 of 1 rows in versions') }),
    );
    const bytes = new OwnerStateStore(snapshot, { metadataBytes: snapshot.metadataUsage.metadataBytes - 1 });
    const shrink = bytes.begin();
    shrink.remove('versions', 'a');
    bytes.publish(shrink.seal(next(bytes)));
  });
  it('refuses only an initial state far beyond a limit, and invalid limits', () => {
    const snapshot = new OwnerStateSnapshot(initial, { versions: [setting('a'), setting('b'), setting('c')] });
    expect(() => new OwnerStateStore(snapshot, { rowsPerTable: 1 })).toThrow('row limit for versions');
    expect(() => new OwnerStateStore(snapshot, { totalRows: 0 })).toThrow('Invalid owner state limit');
  });
  it('warns from 70 % and names the table and the remedy', () => {
    const rows = (n: number) => Array.from({ length: n }, (_, id) => ({ id, projectId: 1, content: 'x'.repeat(1000) }) as unknown as StateRow<'coordProjectFiles'>);
    const at = (n: number) => new OwnerStateSnapshot(initial, { coordProjectFiles: rows(n), versions: [setting('a')] });
    const limits = { rowsPerTable: 10, totalRows: 1000, metadataBytes: 1_000_000 };
    expect(ownerStateWarnings(at(6), limits)).toEqual([]);
    expect(ownerStateWarnings(at(7), limits)).toEqual([
      { id: 'coordProjectFiles', percent: 70, text: expect.stringMatching(/^70 % used: 7 of 10 rows in coord_project_files\. Delete project files/) },
    ]);
    // The byte limit is one number for all tables, so the text names the largest ones, bodies included.
    expect(ownerStateWarnings(at(7), { ...limits, rowsPerTable: 1000, metadataBytes: 9000 })).toEqual([
      expect.objectContaining({ id: 'bytes', text: expect.stringMatching(/mostly coord_project_files \([\d,]+ bytes\), .*Delete project files/) }),
    ]);
  });
  it('logs a limit once per further 10 % and again after it was relieved', () => {
    const store = new OwnerStateStore(new OwnerStateSnapshot(initial, { versions: Array.from({ length: 6 }, (_, i) => setting(`s${i}`)) }), { rowsPerTable: 10 });
    const seen: number[] = [];
    const stop = watchOwnerStateLimits(store, ({ id, percent }) => { if (id === 'versions') seen.push(percent); });
    const to = (count: number) => {
      const draft = store.begin();
      for (const row of store.snapshot().settings.all()) draft.remove('versions', row.name);
      for (let i = 0; i < count; i++) draft.upsert('versions', setting(`s${i}`, String(store.revision().sequence)));
      store.publish(draft.seal(next(store)));
    };
    for (const count of [7, 7, 8, 7, 8, 5, 7]) to(count);
    stop();
    to(9);
    expect(seen).toEqual([70, 80, 70]);
  });
});

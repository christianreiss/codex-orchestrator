import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EntityView, type OwnerStateStore } from '../../../src/control-plane/state/store.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import type { StateSeed, OwnedTableName } from '../../../src/control-plane/state/catalog.js';
import { ENGINES } from '../../../src/util/engine.js';
import { startQuotaWorker } from '../../../src/ops/quota-worker.js';
import { ownerWorkerFixture } from '../../helpers/owner-worker.js';

function sessions(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    id: 's' + i,
    status: 'active',
    endedAt: null,
    engine: ENGINES[i % 4],
    agentBusAddressId: 'a' + i,
    providerAccountId: (i % 8) + 1,
    bindingGeneration: 1,
  }));
}
function publish(state: OwnerStateStore, table: OwnedTableName, row: unknown) {
  const draft = state.begin();
  draft.upsert(table, row as never);
  state.publish(draft.seal({ ...state.revision(), sequence: state.revision().sequence + 1n }));
}
async function fixture(rows: object[]) {
  const f = await ownerWorkerFixture({ agentSessions: rows } as StateSeed);
  f.run.mockResolvedValue({ observed: true });
  const start = () => startQuotaWorker(f.app, f.db, {} as never, {} as never);
  return { ...f, start };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1000);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('quota notice selection', () => {
  it.each([5, 20, 100, 200, 500])('drains %i bound sessions after one active index selection', async (n) => {
    const rows = sessions(n);
    const f = await fixture([
      ...rows,
      ...rows.map((row) => ({ ...row, id: 'old-' + row.id, status: 'ended' })),
    ]);
    const by = vi.spyOn(EntityView.prototype, 'by');
    const all = vi.spyOn(EntityView.prototype, 'all').mockImplementation(() => {
      throw new Error('retained history traversal');
    });
    try {
      f.start();
      await vi.runAllTimersAsync();
      expect(f.run.mock.calls.map(([, work]) => work.key)).toEqual(rows.map((row) => row.id));
      expect(by.mock.calls).toEqual([['status', 'active']]);
      expect(by.mock.results[0]!.value).toHaveLength(n);
      expect(all).not.toHaveBeenCalled();
      expect(f.runtime.deadlines.size()).toBe(0);
      process.stdout.write(
        JSON.stringify({
          benchmark: 'quota initial selection',
          sessions: n,
          selections: by.mock.calls.length,
          visited: by.mock.results[0]!.value.length,
          handlers: f.run.mock.calls.length,
        }) + '\n',
      );
    } finally {
      await f.close();
    }
  });

  it('wakes only changed account, engine, address and session bindings, and ignores unrelated commits', async () => {
    const rows = sessions(32),
      f = await fixture([
        ...rows,
        { ...rows[0], id: 'ended-active', endedAt: '2026-10-01' },
        { ...rows[0], id: 'unassigned', providerAccountId: null },
        { ...rows[0], id: 'unbound', agentBusAddressId: null },
      ]);
    const take = async () => {
      await vi.runAllTimersAsync();
      const keys = f.run.mock.calls.map(([, work]) => work.key).sort();
      f.run.mockClear();
      return keys;
    };
    const tables = [
      'chatgptUsageSnapshots',
      'claudeUsageSnapshots',
      'grokUsageSnapshots',
      'kimiUsageSnapshots',
    ] as const;
    try {
      f.start();
      expect(await take()).toEqual(rows.map((r) => r.id).sort());
      for (let n = 0; n < 1000; n++)
        publish(f.state, 'versions', { name: 'runner_telemetry', version: String(n) });
      publish(f.state, 'agentSessions', { ...rows[0], heartbeatAt: '2026-11-01' });
      expect(await take()).toEqual([]);
      for (const [i, engine] of ENGINES.entries()) {
        for (const key of [
          `quota_policy_${engine}`,
          `quota_emulation_${engine}`,
          `${engine}_engine_disabled`,
        ]) {
          publish(f.state, 'versions', { name: key, version: '1' });
          expect(await take()).toEqual(
            rows
              .filter((r) => r.engine === engine)
              .map((r) => r.id)
              .sort(),
          );
        }
        publish(f.state, tables[i]!, { id: i + 1, accountId: i + 1 });
        expect(await take()).toEqual(
          rows
            .filter((r) => r.providerAccountId === i + 1)
            .map((r) => r.id)
            .sort(),
        );
      }
      publish(f.state, 'quotaEmulationStates', { accountId: 7 });
      expect(await take()).toEqual(
        rows
          .filter((r) => r.providerAccountId === 7)
          .map((r) => r.id)
          .sort(),
      );
      publish(f.state, 'versions', { name: 'quota_policy_account_6', version: '{}' });
      expect(await take()).toEqual(
        rows
          .filter((r) => r.providerAccountId === 6)
          .map((r) => r.id)
          .sort(),
      );
      publish(f.state, 'agentSessions', { ...rows[0], providerAccountId: 5, bindingGeneration: 2 });
      expect(await take()).toEqual(['s0']);
      publish(f.state, 'providerAccounts', { id: 1, engine: 'codex', state: 'paused', label: 'paused' });
      expect(await take()).toEqual(['s16', 's24', 's8']);
      publish(f.state, 'providerAccounts', {
        id: 1,
        engine: 'codex',
        state: 'paused',
        label: 'paused',
        lastSeenAt: 'changed',
      });
      expect(await take()).toEqual([]);
      publish(f.state, 'agentBusAddresses', { id: 'a9', enabled: 0 });
      expect(await take()).toEqual(['s9']);
      const attach = (generation: number) =>
        f.presence.attach({
          connectionId: 'socket',
          hostId: 1,
          username: 'test',
          scope: { topic: 'session', session_id: 's0', binding_generation: generation },
        });
      const stale = attach(1),
        current = attach(2);
      expect(await take()).toEqual(['s0']);
      const duplicate = attach(2);
      for (let n = 0; n < 100; n++) f.presence.update(duplicate.attachment.id, { active_claim_ids: [] });
      stale.detach();
      duplicate.detach();
      expect(await take()).toEqual([]);
      current.detach();
      expect(await take()).toEqual(['s0']);
    } finally {
      await f.close();
    }
  });

  it('fences a notice whose inputs change during an await, and retains only its successor retry', async () => {
    const rows = sessions(1),
      f = await fixture(rows);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const commit = vi.fn(),
      stale = vi.fn();
    vi.mocked(f.runtime.execute).mockImplementation(async (command) => {
      command.authorize(f.state.snapshot());
      commit();
      return null;
    });
    f.run
      .mockImplementationOnce(async () => {
        await pending;
        try {
          await mutateOwnerState(f.runtime, { kind: 'test.notice', payload: {}, prepare: () => null });
        } catch (error) {
          stale(error);
        }
        return { retryAfterMs: 1000 };
      })
      .mockResolvedValueOnce({ retryAfterMs: 5000 })
      .mockResolvedValue({ observed: true });
    try {
      f.start();
      await vi.advanceTimersByTimeAsync(0);
      publish(f.state, 'agentSessions', { ...rows[0], providerAccountId: 99, bindingGeneration: 2 });
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(stale.mock.calls[0]?.[0]).toHaveProperty('message', 'Quota notice inputs changed');
      expect(commit).not.toHaveBeenCalled();
      expect(f.run).toHaveBeenCalledTimes(2);
      expect(f.runtime.deadlines.next()).toBe(6000);
      await vi.advanceTimersByTimeAsync(5000);
      expect(f.run).toHaveBeenCalledTimes(3);
      expect(f.runtime.deadlines.size()).toBe(0);
    } finally {
      release();
      await f.close();
    }
  });
});

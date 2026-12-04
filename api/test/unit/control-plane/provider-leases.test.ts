import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { CommandExecutor } from '../../../src/control-plane/commands.js';
import { DeadlineQueue } from '../../../src/control-plane/deadlines.js';
import {
  OwnerStateSnapshot,
  OwnerStateStore,
  type PreparedOwnerState,
} from '../../../src/control-plane/state/store.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import type { OwnerRuntime } from '../../../src/control-plane/state/runtime.js';
import type { PersistenceTransaction } from '../../../src/control-plane/persistence.js';
import {
  acquireOwnedProvider,
  drainOwnedProviders,
  ownedPoolPosition,
  ownedProviderSession,
  releaseOwnedProvider,
} from '../../../src/control-plane/streams/provider-leases.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { poolPosition } from '../../../src/services/account-switch.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { bindOwnerRuntime } from '../../../src/control-plane/state/runtime.js';
import { patchCanonicalPayload } from '../../../src/control-plane/streams/canonical-state.js';
const queues: DeadlineQueue[] = [];
afterEach(() => {
  queues.splice(0).forEach((q) => q.close());
});
function harness(rows: Record<string, Record<string, unknown>[]> = {}) {
  const now = new Date().toISOString();
  const seed = {
    providerAccounts: [
      {
        id: 1,
        engine: 'codex',
        state: 'enabled',
        payloadId: 1,
        lastSelectedAt: null,
        mergedIntoAccountId: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
    authPayloads: [{ id: 1, engine: 'codex', accountId: 1, verificationState: 'verified' }],
    ...rows,
  };
  const db = createDbFake(
    new Map(
      Object.entries(seed).map(([name, values]) => [
        (schema as unknown as Record<string, unknown>)[name],
        structuredClone(values),
      ]),
    ),
  );
  const state = new OwnerStateStore(
    new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, seed as unknown as StateSeed),
  );
  const deadlines = new DeadlineQueue((e) => {
    throw e;
  });
  queues.push(deadlines);
  const executor = new CommandExecutor<OwnerStateSnapshot, PersistenceTransaction, PreparedOwnerState>({
    state,
    assertOwner() {},
    loseOwner(e) {
      throw e;
    },
    committed() {},
    notificationError(e) {
      throw e;
    },
    persistence: {
      async receipt() {
        return undefined;
      },
      async transaction(run) {
        await run(db as unknown as PersistenceTransaction);
      },
      async record() {},
    },
  });
  const owner: OwnerRuntime = {
    state,
    deadlines,
    assertOwner() {},
    execute: (command) => executor.execute(command),
  };
  const select = vi.spyOn(db, 'select');
  return { owner, state, db, select };
}
describe('durable provider ownership', () => {
  it('grants connection ownership and never expires or reassigns it from a transport loss', async () => {
    const h = harness();
    const id = 'a'.repeat(32);
    const lease = await acquireOwnedProvider(h.owner, 1, 'codex', 'scope', id, 90);
    expect(lease.ownership_mode).toBe('connection');
    expect(ownedProviderSession(h.owner, 1, 'codex', id).accountId).toBe(1);
    const draft = h.state.begin();
    draft.upsert('providerAccountSessions', {
      ...h.state.snapshot().table('providerAccountSessions').get(id)!,
      expiresAt: '2000-01-01T00:00:00Z',
    });
    h.state.publish(draft.seal({ ...h.state.revision(), sequence: h.state.revision().sequence + 1n }));
    const revision = h.state.revision().sequence;
    await drainOwnedProviders(h.owner);
    expect(h.state.revision().sequence).toBe(revision);
    expect(ownedProviderSession(h.owner, 1, 'codex', id).id).toBe(id);
    expect(h.select).not.toHaveBeenCalled();
    await releaseOwnedProvider(h.owner, 1, 'codex', id);
    expect(h.state.snapshot().table('providerAccountSessions').get(id)).toBeUndefined();
  });
  it('keeps an active timed grant timed, and rejects expired timed grants until a new acquire', async () => {
    const id = 'b'.repeat(32);
    const h = harness({
      providerAccountSessions: [
        {
          id,
          hostId: 1,
          engine: 'codex',
          scopeId: 'scope',
          accountId: 1,
          ownershipMode: 'timed',
          createdAt: new Date().toISOString(),
          expiresAt: '2099-01-01T00:00:00Z',
        },
      ],
    });
    expect((await acquireOwnedProvider(h.owner, 1, 'codex', 'scope', id, 90)).ownership_mode).toBe('timed');
    const draft = h.state.begin();
    draft.upsert('providerAccountSessions', {
      ...h.state.snapshot().table('providerAccountSessions').get(id)!,
      expiresAt: '2000-01-01T00:00:00Z',
    });
    h.state.publish(draft.seal({ ...h.state.revision(), sequence: h.state.revision().sequence + 1n }));
    expect(() => ownedProviderSession(h.owner, 1, 'codex', id)).toThrow('not found');
    await drainOwnedProviders(h.owner);
    expect(h.state.snapshot().table('providerAccountSessions').get(id)).toBeUndefined();
    expect((await acquireOwnedProvider(h.owner, 1, 'codex', 'scope', id, 90)).ownership_mode).toBe(
      'connection',
    );
    expect(h.select).not.toHaveBeenCalled();
  });
  it('does not let another host release or reuse a durable identity', async () => {
    const h = harness();
    const id = 'c'.repeat(32);
    await acquireOwnedProvider(h.owner, 1, 'codex', 'scope', id, 90);
    await expect(acquireOwnedProvider(h.owner, 2, 'codex', 'scope', id, 90)).rejects.toThrow(
      'already in use',
    );
    await releaseOwnedProvider(h.owner, 2, 'codex', id);
    expect(h.state.snapshot().table('providerAccountSessions').get(id)?.hostId).toBe(1);
  });
  it('blocks the selected account without silently choosing another and preserves active leases', async () => {
    const now = new Date().toISOString(), reset = new Date(Date.now() + 3600000).toISOString();
    const h = harness({
      versions: [{ name: 'quota_emulation_codex', version: JSON.stringify({ enabled: true, window_hours: 5, action: 'hard_stop', auto_resume: true }) }],
      chatgptUsageSnapshots: [{ id: 1, accountId: 1, status: 'ok', fetchedAt: now, primaryUsedPercent: 24, primaryLimitSeconds: 604800, primaryResetAt: reset }],
      quotaEmulationStates: [{ accountId: 1, engine: 'codex', periodResetAt: reset, observedAt: now, lastUsedPercent: 24, startedAt: now, resetsAt: reset, windowHours: 5, consumedPercent: 4, valid: 1 }],
    });
    await expect(acquireOwnedProvider(h.owner, 1, 'codex', 'scope', 'blocked', 100)).rejects.toMatchObject({ code: 'quota_emulation_limit', status: 429 });
    expect(h.state.snapshot().table('providerAccountSessions').all()).toHaveLength(0);
    expect(h.select).not.toHaveBeenCalled();
  });

  it('stops leasing an account once its head is marked failed through the owner (host-reported login rejection)', async () => {
    const now = new Date().toISOString();
    const h = harness({
      providerAccounts: [1, 2].map((id) => ({ id, engine: 'claude', state: 'enabled', payloadId: id, lastSelectedAt: null, mergedIntoAccountId: null, createdAt: now, updatedAt: now })),
      authPayloads: [1, 2].map((id) => ({ id, engine: 'claude', accountId: id, verificationState: 'verified' })),
    });
    bindOwnerRuntime(h.db, h.owner);
    await patchCanonicalPayload(h.db as never, 1, { verificationState: 'failed', verificationCheckedAt: now, verificationReason: 'rejected' });
    expect(h.state.snapshot().table('authPayloads').get(1)?.verificationState).toBe('failed');
    expect(h.db.tables.get(schema.authPayloads)?.find((r) => r.id === 1)?.verificationState).toBe('failed');
    for (const scope of ['s1', 's2', 's3']) {
      const lease = await acquireOwnedProvider(h.owner, 1, 'claude', scope, randomUUID().replace(/-/g, ''), 100);
      expect(lease.account.id).toBe(2);
    }
  });
});

describe('quota reserve in owner launch selection', () => {
  const reset = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
  /** Two Claude accounts: #1 at 70 % with a 20-point reserve, #2 at 80 % without one. */
  function pool(reserve1 = 20) {
    const now = new Date().toISOString();
    return harness({
      providerAccounts: [1, 2].map((id) => ({ id, engine: 'claude', state: 'enabled', payloadId: id, lastSelectedAt: null, mergedIntoAccountId: null, reservePercent: id === 1 ? reserve1 : 0, createdAt: now, updatedAt: now })),
      authPayloads: [1, 2].map((id) => ({ id, engine: 'claude', accountId: id, verificationState: 'verified' })),
      claudeUsageSnapshots: [
        { id: 1, accountId: 1, fetchedAt: now, fiveHourUsedPercent: 10, fiveHourResetsAt: reset(2), sevenDayUsedPercent: 70, sevenDayResetsAt: reset(72) },
        { id: 2, accountId: 2, fetchedAt: now, fiveHourUsedPercent: 10, fiveHourResetsAt: reset(2), sevenDayUsedPercent: 80, sevenDayResetsAt: reset(72) },
      ],
    });
  }

  it('scores an account like poolPosition, the reserve included (the three scoring sites agree)', () => {
    const h = pool();
    const snapshot = h.state.snapshot();
    for (const id of [1, 2]) {
      const usage = snapshot.table('claudeUsageSnapshots').get(id)!;
      const listed = poolPosition(
        {
          state: 'enabled',
          verification_state: 'verified',
          reserve_percent: snapshot.accounts.get(id)!.reservePercent,
          usage: { short_used_percent: usage.fiveHourUsedPercent, short_resets_at: usage.fiveHourResetsAt, weekly_used_percent: usage.sevenDayUsedPercent, weekly_resets_at: usage.sevenDayResetsAt },
        },
        Date.now(),
      );
      expect(ownedPoolPosition(snapshot, 'claude', id).score).toBe(listed.score);
    }
    expect(ownedPoolPosition(snapshot, 'claude', 1)).toMatchObject({ score: 90, reserve: 20 });
    expect(ownedPoolPosition(snapshot, 'claude', 2)).toMatchObject({ score: 80, reserve: 0 });
    // The SQL acquire and both of these score through the one rule (`accountScore`);
    // a fourth copy of the arithmetic would let them drift apart.
    const src = (file: string) => readFileSync(resolve(import.meta.dirname, '../../../src', file), 'utf8');
    for (const file of ['services/account-switch.ts', 'services/provider-accounts.ts', 'control-plane/streams/provider-leases.ts'])
      expect(src(file), file).toMatch(/accountScore\(\{/);
  });

  it('launches on the account below its ceiling once the reserve is added', async () => {
    const h = pool();
    // 70 % + 20 reserve = 90 is at the 85 % limit; 80 % without a reserve is below it.
    const lease = await acquireOwnedProvider(h.owner, 1, 'claude', 'scope', randomUUID().replace(/-/g, ''), 85);
    expect(lease.account.id).toBe(2);
    // Without the reserve the less used account wins as before.
    const plain = pool(0);
    expect((await acquireOwnedProvider(plain.owner, 1, 'claude', 'scope', randomUUID().replace(/-/g, ''), 85)).account.id).toBe(1);
  });

  it('honours a soft preference only below the reserved ceiling', async () => {
    const h = pool();
    const into = async (prefer: number) =>
      (await acquireOwnedProvider(h.owner, 1, 'claude', randomUUID(), randomUUID().replace(/-/g, ''), 95, undefined, 'connection', { prefer })).account.id;
    // 70 + 20 = 90 is below 95: the preference holds.
    expect(await into(1)).toBe(1);
    const tight = pool();
    const intoTight = async (prefer: number) =>
      (await acquireOwnedProvider(tight.owner, 1, 'claude', randomUUID(), randomUUID().replace(/-/g, ''), 85, undefined, 'connection', { prefer })).account.id;
    // At its reserve: the policy chooses instead.
    expect(await intoTight(1)).toBe(2);
    // An account without a reserve keeps the old rule (the preference wins whatever its usage).
    expect(await intoTight(2)).toBe(2);
  });
});

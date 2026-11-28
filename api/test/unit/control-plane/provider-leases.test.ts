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
  ownedProviderSession,
  releaseOwnedProvider,
} from '../../../src/control-plane/streams/provider-leases.js';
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

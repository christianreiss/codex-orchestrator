import { afterEach, describe, expect, it, vi } from 'vitest';
import { memoryOwner, type MemoryOwner } from '../../helpers/memory-owner.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { providerDrainObligations } from '../../../src/ops/account-policy-worker.js';
import { createOwnerWorker } from '../../../src/ops/owner-worker.js';
import { ProviderAccountsService } from '../../../src/services/provider-accounts.js';
import { drainOwnedProviders } from '../../../src/control-plane/streams/provider-leases.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';

const NOW = Date.parse('2026-12-01T00:00:00Z');
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const account = (id: number, state = 'enabled') => ({
  id, engine: 'claude', state, label: `a${id}`, identityKey: null, providerEmail: null, mergedIntoAccountId: null,
  payloadId: null, generation: 1, lastSelectedAt: null, createdAt: at(-600), updatedAt: at(-600),
});
const lease = (id: string, accountId: number, ownershipMode: 'timed' | 'connection', expiresAt: string) => ({
  id, hostId: 0, engine: 'claude', scopeId: `scope-${id}`, accountId, ownershipMode, expiresAt, createdAt: at(-10),
  bindingGeneration: 1, desiredAccountId: null, desiredReason: null, desiredAt: null, boundAt: at(-10), boundReason: null,
  pauseCapable: 0, pauseRound: null, pauseDeadline: null, pauseState: null, pauseReportedAt: null, pauseReadyAt: null,
  switchModes: null, adoptedGeneration: null, adoptedAt: null, previousAccountId: null,
});

let owner: MemoryOwner | undefined;
afterEach(() => {
  owner?.close();
  owner = undefined;
});

describe('provider drain obligations', () => {
  it('is due at once for a removing account without leases', () => {
    owner = memoryOwner({ providerAccounts: [account(1), account(2, 'removing')] });
    expect(providerDrainObligations(owner.state.snapshot(), NOW)).toEqual([
      { key: 'provider-drain', dueAt: 0, revision: '2' },
    ]);
  });

  it('is due when the last timed lease of a removing account runs out', () => {
    owner = memoryOwner({
      providerAccounts: [account(1, 'removing')],
      providerAccountSessions: [lease('t1', 1, 'timed', at(3)), lease('t2', 1, 'timed', at(5))],
    });
    expect(providerDrainObligations(owner.state.snapshot(), NOW)).toEqual([
      { key: 'provider-drain', dueAt: Date.parse(at(5)), revision: '1' },
    ]);
  });

  it('waits for a connection lease to be released or reaped, and ignores other accounts', () => {
    owner = memoryOwner({
      providerAccounts: [account(1, 'removing'), account(2)],
      providerAccountSessions: [lease('c1', 1, 'connection', at(-60)), lease('t2', 2, 'timed', at(-60))],
    });
    expect(providerDrainObligations(owner.state.snapshot(), NOW)).toEqual([]);
  });
});

describe('provider drain worker', () => {
  it('retires a removing account whose lease went without a release', async () => {
    owner = memoryOwner({
      providerAccounts: [account(1, 'removing')],
      providerAccountSessions: [lease('c1', 1, 'connection', at(5))],
    });
    const worker = createOwnerWorker(owner.owner, {
      name: 'provider-drain-test',
      tables: ['providerAccounts', 'providerAccountSessions'],
      select: providerDrainObligations,
      run: async () => {
        await drainOwnedProviders(owner!.owner);
      },
      error(error) {
        throw error;
      },
    });
    // The reaper (or owner recovery) removes the lease; nothing releases or lists.
    await mutateOwnerState(owner.owner, {
      kind: 'fixture.reap',
      payload: {},
      prepare({ draft }) {
        draft.remove('providerAccountSessions', 'c1');
        return null;
      },
    });
    await vi.waitFor(() => expect(owner!.state.snapshot().accounts.get(1)?.state).toBe('removed'));
    await worker.close();
    expect(owner.state.snapshot().accounts.get(1)?.state).toBe('removed');
  });

  it('is not run by a listing', async () => {
    owner = memoryOwner({ providerAccounts: [account(1), account(2, 'removing')] });
    const listed = await new ProviderAccountsService(owner.db, testKeyring()).list();
    expect(listed.find((a) => a.id === 2)?.state).toBe('removing');
    expect(owner.state.snapshot().accounts.get(2)?.state).toBe('removing');
  });
});

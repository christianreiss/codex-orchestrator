import { afterEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { acquireOwnedProvider } from '../../../src/control-plane/streams/provider-leases.js';
import { isLiveLease, leaseExpired } from '../../../src/control-plane/streams/provider-lease-rules.js';
import { continueLeases } from '../../../src/services/quota-pool.js';
import { recordQuotaExhaustion } from '../../../src/services/quota-exhaustion.js';
import { AccountSwitchService } from '../../../src/services/account-switch.js';
import { ProviderAccountsService } from '../../../src/services/provider-accounts.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { memoryOwner } from '../../helpers/memory-owner.js';
import { changeRow, storedRow } from '../../helpers/owner-rows.js';

const NOW = Date.parse('2026-12-10T12:00:00.500Z');
/** An expiry half a second ago, written without milliseconds: after `NOW` as text, before it as a time. */
const LAPSED = '2026-12-10T12:00:00Z';

const open: Array<() => void> = [];
afterEach(() => {
  vi.useRealTimers();
  open.splice(0).forEach((close) => close());
});

function harness() {
  const at = new Date(NOW - 3_600_000).toISOString();
  const memory = memoryOwner({
    providerAccounts: [1, 2].map((id) =>
      storedRow(schema.providerAccounts, { id, engine: 'claude', label: `a${id}`, state: 'enabled', payloadId: id, createdAt: at, updatedAt: at }),
    ),
    authPayloads: [1, 2].map((id) =>
      storedRow(schema.authPayloads, { id, accountId: id, engine: 'claude', lastRefresh: at, sha256: String(id).padStart(64, '0'), createdAt: at, verificationState: 'verified' }),
    ),
    // Account 1 is nearly full, so a fresh launch takes account 2.
    claudeUsageSnapshots: [
      storedRow(schema.claudeUsageSnapshots, { id: 1, accountId: 1, fiveHourUsedPercent: 97, fiveHourResetsAt: '2026-12-10T14:00:00Z', sevenDayUsedPercent: 50, sevenDayResetsAt: '2026-12-15T00:00:00Z', fetchedAt: at, createdAt: at }),
    ],
    providerAccountSessions: [
      storedRow(schema.providerAccountSessions, { id: 'l'.repeat(32), hostId: 1, engine: 'claude', scopeId: 'scope', accountId: 1, ownershipMode: 'timed', expiresAt: LAPSED, createdAt: at }),
    ],
  });
  open.push(memory.close);
  return memory;
}

describe('provider lease timing', () => {
  it('compares expiries as instants, whatever their text form', () => {
    const timed = { ownershipMode: 'timed', expiresAt: LAPSED };
    expect(isLiveLease(timed, NOW)).toBe(false);
    expect(isLiveLease(timed, new Date(NOW).toISOString())).toBe(false);
    expect(isLiveLease({ ...timed, expiresAt: '2026-12-10T12:00:01Z' }, new Date(NOW).toISOString())).toBe(true);
    expect(isLiveLease({ ownershipMode: 'connection', expiresAt: LAPSED }, NOW)).toBe(true);
    expect(leaseExpired(timed, NOW)).toBe(true);
    // An unreadable expiry is neither live nor expired.
    expect(isLiveLease({ ownershipMode: 'timed', expiresAt: 'soon' }, NOW)).toBe(false);
    expect(leaseExpired({ ownershipMode: 'timed', expiresAt: 'soon' }, NOW)).toBe(false);
  });

  it('does not let a lapsed lease pin a new launch to its scope', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    const h = harness();
    const lease = await acquireOwnedProvider(h.owner, 1, 'claude', 'scope', 'n'.repeat(32), 95);
    expect(lease.joined).toBe(false);
    expect(lease.account.id).toBe(2);
  });

  it('lets the switch see a lease lapse at its exact time, not at the end of its second', async () => {
    // Expired 300 ms ago; a "now" cut to whole seconds (nowIso) would still be before it.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-10T12:00:00.800Z') });
    const h = harness();
    await changeRow(h.db, 'providerAccountSessions', 'l'.repeat(32), { expiresAt: '2026-12-10T12:00:00.500Z' });
    const svc = new AccountSwitchService(h.db, testKeyring());
    expect(await svc.scopeOf(1, 'claude', 'l'.repeat(32))).toBeNull();
  });

  it('lists no session on an account whose lease lapsed earlier in the same second', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-10T12:00:00.800Z') });
    const h = harness();
    await changeRow(h.db, 'providerAccountSessions', 'l'.repeat(32), { expiresAt: '2026-12-10T12:00:00.500Z' });
    const listed = await new ProviderAccountsService(h.db, testKeyring()).list('claude', { maintenance: false });
    expect(listed.find((a) => a.id === 1)?.sessions).toEqual([]);
  });

  it('lets a refusal be recorded on a lease that holds for the rest of its second', async () => {
    // 300 ms left; compared as text against a "now" cut to whole seconds it looked lapsed.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-10T12:00:00.200Z') });
    const h = harness();
    await changeRow(h.db, 'providerAccountSessions', 'l'.repeat(32), { expiresAt: '2026-12-10T12:00:00.500Z' });
    expect(await recordQuotaExhaustion(h.db, { engine: 'claude', accountId: 1, hostId: 1, sessionId: 'session-1' })).not.toBeNull();
  });

  it('gives a continuation no lease that has lapsed', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    const h = harness();
    expect(await continueLeases(h.db, 'claude', { hostId: 1, leaseId: 'l'.repeat(32) })).toBeNull();
  });
});

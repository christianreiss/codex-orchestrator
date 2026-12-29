import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireOwnedProvider } from '../../../src/control-plane/streams/provider-leases.js';
import { AccountSwitchService } from '../../../src/services/account-switch.js';
import { checkTargetReading, TARGET_READING_WAIT_MS } from '../../../src/services/account-switch/target-reading.js';
import { accountPolicyKey, DEFAULT_ACCOUNT_POLICY } from '../../../src/services/account-policy.js';
import { ClaudeUsageService } from '../../../src/services/claude-usage.js';
import { readClaudeAccountUsage } from '../../../src/services/claude-usage-read.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { memoryOwner } from '../../helpers/memory-owner.js';

vi.mock('../../../src/services/claude-usage-read.js', async (original) => ({
  ...(await original<typeof import('../../../src/services/claude-usage-read.js')>()),
  readClaudeAccountUsage: vi.fn(),
}));

const read = vi.mocked(readClaudeAccountUsage);
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
const SESSION = 'a'.repeat(32);
const SCOPE = 's'.repeat(32);
const open: Array<() => void> = [];
beforeEach(() => {
  read.mockReset();
});
afterEach(() => open.splice(0).forEach((close) => close()));

/** Account 1 is full and carries the session; 2 and 3 have rested for four days, 2 expires first. */
async function fleet() {
  const now = iso(0);
  const ids = [1, 2, 3];
  const reading = (id: number, percent: number, age: number, resets: number) => ({
    id, accountId: id, hostId: null, source: 'statusline', fiveHourUsedPercent: null, fiveHourResetsAt: null,
    sevenDayUsedPercent: percent, sevenDayResetsAt: iso(resets), fetchedAt: iso(-age), createdAt: iso(-age),
  });
  const { db, owner, state, presence, close } = memoryOwner({
    hosts: [{ id: 1, fqdn: 'one.test' }],
    providerAccounts: ids.map((id) => ({ id, engine: 'claude', label: `a${id}`, identityKey: null, state: 'enabled', payloadId: id, lastSelectedAt: null, mergedIntoAccountId: null, createdAt: now, updatedAt: now })),
    authPayloads: ids.map((id) => ({ id, engine: 'claude', accountId: id, verificationState: 'verified', verificationCheckedAt: now })),
    versions: [{ name: accountPolicyKey('claude'), version: JSON.stringify({ ...DEFAULT_ACCOUNT_POLICY, mode: 'auto', strategy: 'reset_aware' }), updatedAt: now }],
    claudeUsageSnapshots: [reading(1, 10, 0, 10 * HOUR), reading(2, 0, 96 * HOUR, 50 * HOUR), reading(3, 0, 96 * HOUR, 100 * HOUR)],
  } as never);
  open.push(close);
  await acquireOwnedProvider(owner, 1, 'claude', SCOPE, SESSION, 90, 1, 'connection', {});
  presence.attach({ connectionId: randomUUID(), hostId: 1, username: 'u', scope: { topic: 'provider', provider_session_id: SESSION, engine: 'claude' } as never });
  const store = (accountId: number, percent: number, resets: number) =>
    new ClaudeUsageService(db, accountId).store({ accountId, hostId: null, source: 'server_read', fiveHourUsedPercent: null, fiveHourResetsAt: null, sevenDayUsedPercent: percent, sevenDayResetsAt: iso(resets) });
  /** What Anthropic would say about an account now. */
  const answers = (percents: Record<number, number>) =>
    read.mockImplementation(async (_deps, id) => {
      const row = (await store(id, percents[id]!, id === 2 ? 50 * HOUR : 100 * HOUR))!;
      return { outcome: 'read', stored: { id: row.id, fetchedAt: row.fetchedAt, fiveHourResetsAt: null, sevenDayResetsAt: row.sevenDayResetsAt } };
    });
  const lease = () => state.snapshot().table('providerAccountSessions').get(SESSION)!;
  const head = (id: number) => state.snapshot().table('authPayloads').get(id)!;
  return { db, service: new AccountSwitchService(db, testKeyring()), store, answers, lease, head };
}

const asked = () => read.mock.calls.map(([, id]) => id);

describe('an account is checked before the fleet moves onto it', () => {
  it('asks nothing while the fleet stays where it is', async () => {
    const f = await fleet();
    await f.service.evaluate('claude');
    expect(asked()).toEqual([]);
    expect(f.lease().desiredAccountId).toBeNull();
  });

  it('reads the target once and moves onto it when it has room', async () => {
    const f = await fleet();
    await f.store(1, 100, 10 * HOUR);
    f.answers({ 2: 0, 3: 0 });
    await f.service.evaluate('claude');
    expect(asked()).toEqual([2]);
    expect(f.lease().desiredAccountId).toBe(2);
    await f.service.evaluate('claude');
    expect(asked()).toEqual([2]);
  });

  it('takes the next account when the fresh reading says the first is used up', async () => {
    const f = await fleet();
    await f.store(1, 100, 10 * HOUR);
    f.answers({ 2: 100, 3: 0 });
    await f.service.evaluate('claude');
    expect(asked()).toEqual([2, 3]);
    expect(f.lease().desiredAccountId).toBe(3);
  });

  it('drops the proof of an account whose token is refused and takes the next', async () => {
    const f = await fleet();
    await f.store(1, 100, 10 * HOUR);
    f.answers({ 3: 0 });
    const good = read.getMockImplementation()!;
    read.mockImplementation(async (deps, id, opts) => (id === 2 ? { outcome: 'rejected' } : good(deps, id, opts)));
    await f.service.evaluate('claude');
    expect(f.head(2).verificationCheckedAt).toBeNull();
    expect(f.lease().desiredAccountId).toBe(3);
  });

  it('moves on the known reading when Anthropic does not answer', async () => {
    const f = await fleet();
    await f.store(1, 100, 10 * HOUR);
    read.mockResolvedValue({ outcome: 'unavailable' });
    await f.service.evaluate('claude');
    expect(f.lease().desiredAccountId).toBe(2);
  });

  it('does not wait longer than its limit', async () => {
    const f = await fleet();
    vi.useFakeTimers();
    try {
      read.mockReturnValue(new Promise(() => undefined));
      const check = checkTargetReading({ db: f.db, keyring: testKeyring() }, 'claude', { id: 2, fetched_at: null });
      await vi.advanceTimersByTimeAsync(TARGET_READING_WAIT_MS);
      expect(await check).toBe('unknown');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads the account new launches turn to once, and never polls it while the fleet rests', async () => {
    const f = await fleet();
    await f.store(1, 100, 10 * HOUR);
    read.mockResolvedValue({ outcome: 'unavailable' });
    await f.service.refreshReadings('claude');
    await f.service.refreshReadings('claude');
    await f.service.refreshReadings('claude');
    expect(asked()).toEqual([2]);
  });

  it('leaves the engines the server polls alone', async () => {
    const f = await fleet();
    expect(await checkTargetReading({ db: f.db, keyring: testKeyring() }, 'codex', { id: 2, fetched_at: null })).toBe('current');
    expect(asked()).toEqual([]);
  });
});

import { describe, it, expect } from 'vitest';
import { quotaSnapshot, quotaInterruption, quotaResumeGate } from '../../../src/services/quota-observation.js';
import { readQuotaPolicy, DEFAULT_QUOTA_POLICY } from '../../../src/services/quota-policy.js';
import { agentBusMessages, providerAccounts, versions, chatgptUsageSnapshots, claudeUsageSnapshots, grokUsageSnapshots } from '../../../src/db/schema.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { memoryOwner, persisted } from '../../helpers/memory-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { withOwnerBackgroundScope } from '../../../src/control-plane/state/runtime.js';
import { createOwnerProviderMaintenance } from '../../../src/ops/owner-provider-maintenance.js';
import type { RouteContext } from '../../../src/routes/index.js';
import type { FastifyInstance } from 'fastify';
const now = Date.parse('2026-10-20T12:00:00Z');
const iso = (delta: number) => new Date(now + delta * 1000).toISOString();
function fixture(engine = 'claude') {
  const db = createDbFake();
  db.tables.set(providerAccounts, [{ id: 1, engine, state: 'enabled', label: 'One' }, { id: 2, engine, state: 'enabled', label: 'Two' }]);
  db.tables.set(claudeUsageSnapshots, [{ id: 1, accountId: 1, fetchedAt: iso(-10), fiveHourUsedPercent: 100, fiveHourResetsAt: iso(300), sevenDayUsedPercent: 80, sevenDayResetsAt: iso(86400) }, { id: 2, accountId: 2, fetchedAt: iso(-10), fiveHourUsedPercent: 0 }]);
  return db;
}
describe('account quota observation and recovery policy', () => {
  it('isolates accounts and retains true zero and absent windows', async () => {
    const db = fixture();
    const one = await quotaSnapshot(db as never, 1, 'claude', now);
    const two = await quotaSnapshot(db as never, 2, 'claude', now);
    expect(one?.short?.used_percent).toBe(100);
    expect(two?.short?.used_percent).toBe(0);
    expect(two?.long).toBeNull();
    expect(await quotaSnapshot(db as never, 1, 'codex', now)).toBeNull();
  });
  it('uses duration instead of provider slot order and reports stale reset data', async () => {
    const db = fixture('codex');
    db.tables.set(chatgptUsageSnapshots, [{ id: 1, accountId: 1, status: 'ok', fetchedAt: iso(-1), primaryUsedPercent: 0, primaryLimitSeconds: 604800, primaryResetAt: iso(900), secondaryUsedPercent: 90, secondaryLimitSeconds: 18000, secondaryResetAt: iso(-1) }]);
    const q = await quotaSnapshot(db as never, 1, 'codex', now);
    expect(q?.long?.used_percent).toBe(0);
    expect(q?.short?.status).toBe('stale');
    expect(q?.status).toBe('stale');
  });
  it('supports Grok monthly periods without fabricating a short window', async () => {
    const db = fixture('grok');
    db.tables.set(grokUsageSnapshots, [{ accountId: 1, usedPercent: 71, periodType: 'monthly', periodResetsAt: iso(900), fetchedAt: iso(-1) }]);
    const q = await quotaSnapshot(db as never, 1, 'grok', now);
    expect(q?.short).toBeNull(); expect(q?.long?.used_percent).toBe(71);
  });
  it('inherits defaults and makes explicit unlimited authoritative', async () => {
    const db = fixture();
    db.tables.set(versions, [{ name: 'quota_policy_claude', version: JSON.stringify({ ...DEFAULT_QUOTA_POLICY, short_warn_percent: 70 }) }, { name: 'quota_policy_account_1', version: JSON.stringify({ ...DEFAULT_QUOTA_POLICY, unlimited: true }) }]);
    const policy = await readQuotaPolicy(db as never, 'claude', 2);
    expect(policy.effective.short_warn_percent).toBe(70);
    const q = await quotaSnapshot(db as never, 1, 'claude', now);
    expect(q?.status).toBe('unlimited'); expect(q?.short?.used_percent).toBe(100);
    expect(quotaInterruption(q, true, iso(300), now)).toBeNull();
    expect(quotaResumeGate(q, 'short', iso(300), 0, null, now)).toEqual({ stop: 'quota_policy_disabled' });
  });
  it('does not arm from high usage below a proven exhausted window', async () => {
    const db = fixture();
    const q = await quotaSnapshot(db as never, 1, 'claude', now);
    expect(quotaInterruption(q, false, undefined, now)).toMatchObject({ kind: 'short', enabled: true, retry_at: iso(360) });
    const two = await quotaSnapshot(db as never, 2, 'claude', now);
    expect(quotaInterruption(two, false, undefined, now)).toBeNull();
    expect(quotaInterruption(two, true, undefined, now)).toBeNull();
  });
  it('waits for all blocking windows and honors disabled long resume', async () => {
    const db = fixture();
    db.tables.get(claudeUsageSnapshots)![0]!.sevenDayUsedPercent = 100;
    const q = await quotaSnapshot(db as never, 1, 'claude', now);
    expect(quotaInterruption(q, false, undefined, now)).toMatchObject({ kind: 'long', enabled: false });
    expect(quotaResumeGate(q, 'short', iso(300), 0, null, now)).toEqual({ stop: 'long_quota_limit' });
    q!.policy.long_auto_resume = true;
    expect(quotaResumeGate(q, 'short', iso(300), 0, null, now)).toEqual({ wait_until: iso(86460) });
  });
  it('keeps a session off the quota reserve: resumes only once the window has room above it', async () => {
    const db = fixture();
    // 80 % weekly: no block without a reserve, a block with 20 reserved.
    const plain = await quotaSnapshot(db as never, 1, 'claude', now);
    expect(plain!.reserve_percent).toBe(0);
    plain!.policy.long_auto_resume = true;
    expect(quotaResumeGate(plain!, 'short', iso(300), 0, null, now)).toEqual({ wait_until: iso(360) });
    db.tables.get(providerAccounts)![0]!.reservePercent = 20;
    db.syncOwner();
    const q = await quotaSnapshot(db as never, 1, 'claude', now);
    expect(q!.reserve_percent).toBe(20);
    q!.policy.long_auto_resume = true;
    expect(quotaResumeGate(q!, 'short', iso(300), 0, null, now)).toEqual({ wait_until: iso(86460) });
  });
  it('permits bounded reset probes with stale data and stops unlimited retry loops', async () => {
    const db = fixture(); const q = await quotaSnapshot(db as never, 1, 'claude', now + 1000000);
    expect(quotaResumeGate(q, 'short', iso(300), 0, null, now + 1000000)).toEqual({ ready: true });
    expect(quotaResumeGate(q, 'short', null, 1, iso(1000), now + 1000000)).toEqual({ wait_until: iso(1300) });
    expect(quotaResumeGate(q, 'short', null, 4, iso(1000), now + 1000000)).toEqual({ stop: 'quota_resume_attempts_exhausted' });
  });
  it('warns a connected session once per window and level, across sweeps and restarts', async () => {
    const real = Date.now(), at = (ms: number) => new Date(real + ms).toISOString();
    const session = (id: string, address: string) => ({ id, hostId: 1, engine: 'claude', username: 'user', cwd: '/srv', status: 'active', endedAt: null, providerAccountId: 1, agentBusAddressId: address, bindingGeneration: 1, heartbeatAt: at(0) });
    const address = (id: string, sessionId: string) => ({ id, address: `agent:${id}`, hostId: 1, username: 'user', engine: 'claude', enabled: 1, archivedAt: null, currentSessionId: sessionId, bindingGeneration: 1, adapterCapabilities: {} });
    const { db, fake, presence, close } = memoryOwner({
      versions: [{ name: 'agent_messaging_enabled', version: '1' }],
      hosts: [{ id: 1, fqdn: 'host.example.org', apiKey: 'test', status: 'active', secure: 1, engines: 'claude', expiresAt: null }],
      providerAccounts: [{ id: 1, engine: 'claude', state: 'enabled', label: 'One' }],
      claudeUsageSnapshots: [{ id: 1, accountId: 1, fetchedAt: at(0), fiveHourUsedPercent: 100, fiveHourResetsAt: at(3_600_000), sevenDayUsedPercent: 10, sevenDayResetsAt: at(86_400_000) }],
      agentSessions: [session('s1', 'a1'), session('s2', 'a2')],
      agentBusAddresses: [address('a1', 's1'), address('a2', 's2')],
    });
    try {
      // s2 is bound to the same full account but has no connection.
      presence.attach({ connectionId: 'c1', hostId: 1, username: 'user', scope: { topic: 'session', session_id: 's1', binding_generation: 1 } });
      const sweep = async (handlers: ReturnType<typeof createOwnerProviderMaintenance>) => {
        for (const key of ['s1', 's2'])
          expect(await withOwnerBackgroundScope(() => handlers['quota-notices']({ key, revision: '1', dueAt: 0 }))).toEqual({ observed: true });
      };
      const start = () => createOwnerProviderMaintenance({ log: { error() {}, warn() {} } } as unknown as FastifyInstance, { db, env: loadTestEnv(), keyring: testKeyring() } as RouteContext);
      const first = start();
      await sweep(first);
      await sweep(first);
      await sweep(start());
      expect(persisted(fake, agentBusMessages).map((row) => [row.targetAddressId, row.targetSessionId, row.kind])).toEqual([['a1', 's1', 'presence_notice']]);
    } finally { close(); }
  });
});

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq, inArray, like } from 'drizzle-orm';
import {
  agentBusAddresses,
  agentSessions,
  authCanonicalHeads,
  authEntries,
  authPayloads,
  hosts,
  kimiAuthRefreshState,
  kimiUsageSnapshots,
  logs,
  providerAccounts,
  plans,
  providerAccountSessions,
  versions,
} from '../../../src/db/schema.js';
import { PLANS_ENABLED_FLAG } from '../../../src/services/plans/contract.js';
import type { Database } from '../../../src/db/client.js';
import { getTestDb } from '../../helpers/test-db.js';
import { sqlOwner } from '../../helpers/test-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { buildHostApiTestApp } from '../../helpers/build-host-api-app.js';
import { buildRouteApp } from '../../helpers/build-route-app.js';
import { registerAgentPortalAdminHostRoutes } from '../../../src/routes/agent-portal/admin-host.js';
import { randomBytes } from 'node:crypto';
import { hashApiKey } from '../../../src/util/api-key-helpers.js';
import { createRunnerValidationService } from '../../../src/services/runner-validation.js';
import { createPooledAuthStoreService } from '../../../src/services/pooled-auth-store.js';
import { ProviderAccountsService } from '../../../src/services/provider-accounts.js';
import { AccountSwitchService } from '../../../src/services/account-switch.js';
import { AgentMessagingService } from '../../../src/services/agent-messaging.js';
import { liveSwitchKey, writeAccountPolicy } from '../../../src/services/account-policy.js';
import { setKimiIdentityFetch } from '../../../src/services/kimi-identity.js';
import { quotaSnapshot } from '../../../src/services/quota-observation.js';
import { recordQuotaExhaustion } from '../../../src/services/quota-exhaustion.js';
import type { RunnerClient, RunnerVerifyResult } from '../../../src/services/runner-client.js';

// Multi-account phase 2 for Kimi Code: a launch advertises `restart`; the
// server moves it only for urgent reasons, answers the commit with the
// access-only projection, and moves only the agent sessions of that launch.
const handle = await getTestDb();
const owner = handle && await sqlOwner(handle.db);
describe.skipIf(!handle)('Kimi account switching over the host routes (MySQL)', () => {
  const db = handle?.db as Database;
  const owned = owner?.db as typeof db;
  const keyring = testKeyring();
  const validation = createRunnerValidationService({ db: owned, keyring });
  const switches = new AccountSwitchService(owned, keyring);
  const verified: RunnerVerifyResult = { ok: true, status: 'ok', reachable: true, definitive: true };
  const runner: RunnerClient = { isConfigured: () => true, verify: async () => verified, verifyClaude: async () => verified, verifyKimi: async () => verified };
  const store = createPooledAuthStoreService({ db: owned, keyring, runnerValidation: validation, runner });
  const env = { INSTALLATION_ID: 'kimi-switch', ENCRYPTION_ACTIVE_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    PUBLIC_BASE_URL: 'https://fleet.test', STATIC_ROOT: '', INSECURE_GRACE_MINUTES: 60 } as Parameters<typeof buildHostApiTestApp>[0]['env'];
  const created: number[] = [];
  let serial = 0;
  // Every Kimi login has its own device id.
  const kimi = (who: string) => ({
    kimi_code: {
      access_token: `fixture-${who}_${++serial}-access-token-123456789`,
      refresh_token: `fixture-${who}_${serial}-refresh-token-123456789`,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      expires_in: 3600,
      scope: 'kimi-code',
      token_type: 'Bearer',
    },
    device_id: who === 'one' ? '0123456789abcdef0123456789abcdef' : 'fedcba9876543210fedcba9876543210',
    oauth_host: 'https://auth.kimi.com',
    base_url: 'https://api.kimi.com/coding/v1',
    last_refresh: new Date(Date.now() - 1000).toISOString(),
  });
  const enroll = async (who: string) =>
    (await store.storeCandidate({ engine: 'kimi', auth: kimi(who), sourceHostId: null, requireLastRefresh: false, logAction: 'test.kimi.login', enrollAccount: true })).account_id!;
  const host = async () => {
    const key = `sk-kimi-${randomUUID().replaceAll('-', '')}`;
    const at = new Date().toISOString();
    const [row] = await db.insert(hosts).values({ fqdn: `kimi-${randomUUID()}.test`, apiKey: key, apiKeyHash: hashApiKey(key),
      engines: 'kimi,codex', secure: 1, vip: 0, createdAt: at, updatedAt: at });
    await owner!.sync();
    created.push(Number(row.insertId));
    return { id: Number(row.insertId), key };
  };
  const post = async (key: string, url: string, body: Record<string, unknown>) => {
    const app = await buildHostApiTestApp({ db: owned, env, keyring });
    try {
      const r = await app.inject({ method: 'POST', url, headers: { 'x-api-key': key, 'content-type': 'application/json' }, payload: JSON.stringify(body) });
      return { status: r.statusCode, body: JSON.parse(r.payload) as Record<string, any>, raw: r.payload };
    } finally {
      await app.close();
    }
  };
  const agentSession = async (hostId: number, accountId: number, providerSessionId: string | null, agentBusAddressId: string | null = null) => {
    const id = randomUUID(),
      stamp = new Date().toISOString();
    await db.insert(agentSessions).values({ id, hostId, engine: 'kimi', username: 'fixture', cwd: '/srv', invocationKind: 'interactive', agentBusAddressId,
      providerAccountId: accountId, providerSessionId, hostAuthFingerprint: 'a'.repeat(64), bridgeTokenHash: 'b'.repeat(64),
      bridgeExpiresAt: stamp, startedAt: stamp, heartbeatAt: stamp, createdAt: stamp, updatedAt: stamp });
    await owner!.sync();
    return id;
  };
  const accountOf = async (id: string) => (await db.select().from(agentSessions).where(eq(agentSessions.id, id)))[0]!.providerAccountId;
  const cleanup = async () => {
    await db.delete(kimiAuthRefreshState);
    await db.delete(kimiUsageSnapshots);
    await db.delete(providerAccountSessions);
    await db.delete(authCanonicalHeads);
    await db.delete(authEntries);
    await db.delete(authPayloads);
    await db.delete(providerAccounts);
    await db.delete(versions).where(inArray(versions.name, [liveSwitchKey('kimi'), 'account_policy_kimi']));
    await db.delete(versions).where(like(versions.name, 'account_quota_exhausted_%'));
    if (created.length) {
      await db.delete(agentSessions).where(inArray(agentSessions.hostId, created));
      await db.delete(agentBusAddresses).where(inArray(agentBusAddresses.hostId, created));
      await db.delete(logs).where(inArray(logs.hostId, created));
      await db.delete(hosts).where(inArray(hosts.id, created.splice(0)));
    }
    await owner!.sync();
  };
  beforeEach(async () => {
    await cleanup();
    setKimiIdentityFetch((async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      const who = String(init?.headers?.Authorization ?? '').replace('Bearer fixture-', '').split('_')[0];
      return new Response(JSON.stringify({ user_id: `u-${who}`, email: `${who}@example.invalid` }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    setKimiIdentityFetch(null);
    await cleanup();
    owner!.close();
    await handle!.pool.end();
  });
  const liveSwitchOn = async () => {
    await db.insert(versions).values({ name: liveSwitchKey('kimi'), version: '1', updatedAt: new Date().toISOString() })
      .onDuplicateKeyUpdate({ set: { version: '1' } });
    await owner!.sync();
  };

  it('answers a heartbeat whose account was removed meanwhile instead of failing it', async () => {
    const a = await enroll('one');
    const b = await enroll('two');
    const runs = await host();
    const lease = 'kimi-lease-777777777777';
    expect((await post(runs.key, '/auth/sessions', { engine: 'kimi', scope_id: 'kimi-scope-777777777777', session_id: lease, account_id: a, switch_modes: ['restart'] })).status).toBe(200);
    const beat = () => post(runs.key, '/auth/sessions/heartbeat', { engine: 'kimi', session_id: lease });
    expect((await beat()).body).toMatchObject({ account_id: a, refresh_state: 'idle' });
    // The removal lands between the lease renewal and the refresh: the
    // refresher refuses the removed account.
    const renew = ProviderAccountsService.prototype.heartbeat;
    vi.spyOn(ProviderAccountsService.prototype, 'heartbeat').mockImplementation(async function (this: ProviderAccountsService, ...args) {
      const renewed = await renew.apply(this, args);
      await db.update(providerAccounts).set({ state: 'removed' }).where(eq(providerAccounts.id, a));
      await owner!.sync();
      return renewed;
    });
    const gone = await beat();
    expect(gone.status, gone.raw).toBe(200);
    expect(gone.body).toMatchObject({ account_id: a, refresh_state: 'account_removed' });
    expect(gone.body).not.toHaveProperty('access_token_digest');
    // With live switching on, that answer carries the directive off the removed account.
    vi.restoreAllMocks();
    await db.update(providerAccounts).set({ state: 'enabled' }).where(eq(providerAccounts.id, a));
    await owner!.sync();
    await liveSwitchOn();
    await writeAccountPolicy(owned, 'kimi', { mode: 'auto' });
    vi.spyOn(ProviderAccountsService.prototype, 'heartbeat').mockImplementation(async function (this: ProviderAccountsService, ...args) {
      const renewed = await renew.apply(this, args);
      await db.update(providerAccounts).set({ state: 'removed' }).where(eq(providerAccounts.id, a));
      await owner!.sync();
      await switches.evaluate('kimi');
      return renewed;
    });
    const moved = await beat();
    expect(moved.status, moved.raw).toBe(200);
    expect(moved.body).toMatchObject({ account_id: a, refresh_state: 'account_removed', account_switch: { account_id: b, urgent: true, mode: 'restart' } });
    // Any other refusal of an account that is still there keeps failing the heartbeat.
    vi.restoreAllMocks();
    await db.update(providerAccounts).set({ state: 'enabled' }).where(eq(providerAccounts.id, a));
    await db.update(authPayloads).set({ verificationState: 'failed' }).where(eq(authPayloads.accountId, a));
    await owner!.sync();
    expect(await beat()).toMatchObject({ status: 401, body: { code: 'kimi_login_required' } });
  });

  it('keeps a Kimi launch exactly as before while the setting is stored as 0', async () => {
    const a = await enroll('one');
    await enroll('two');
    const runs = await host();
    await db.insert(versions).values({ name: liveSwitchKey('kimi'), version: '0', updatedAt: new Date().toISOString() });
    await owner!.sync();
    const acquired = await post(runs.key, '/auth/sessions', { engine: 'kimi', scope_id: 'kimi-scope-aaaaaaaaaaaa', session_id: 'kimi-lease-aaaaaaaaaaaa', account_id: a, switch_modes: ['restart'] });
    expect(acquired.status).toBe(200);
    expect(acquired.body).not.toHaveProperty('account_switch');
    const refused = await post(runs.key, '/auth/sessions/switch-request', { engine: 'kimi', session_id: 'kimi-lease-aaaaaaaaaaaa', account_id: 'auto' });
    expect(refused).toMatchObject({ status: 409, body: { code: 'account_switch_unsupported_engine' } });
  });

  it('restarts one launch onto another account and moves only that launch\'s agent session', async () => {
    const a = await enroll('one');
    const b = await enroll('two');
    const runs = await host();
    await liveSwitchOn();
    // Two launches on one host, both on account A, each with its own scope.
    const first = await post(runs.key, '/auth/sessions', { engine: 'kimi', scope_id: 'kimi-scope-111111111111', session_id: 'kimi-lease-111111111111', account_id: a, switch_modes: ['restart'] });
    const second = await post(runs.key, '/auth/sessions', { engine: 'kimi', scope_id: 'kimi-scope-222222222222', session_id: 'kimi-lease-222222222222', account_id: a, switch_modes: ['restart'] });
    expect([first.status, second.status]).toEqual([200, 200]);
    const mine = await agentSession(runs.id, a, 'kimi-lease-111111111111');
    const sibling = await agentSession(runs.id, a, 'kimi-lease-222222222222');
    const legacy = await agentSession(runs.id, a, null);
    const orphan = await agentSession(runs.id, a, 'kimi-lease-gone0000000');
    const asked = await switches.requestSwitch({ hostId: runs.id, engine: 'kimi', scopeId: 'kimi-scope-111111111111', target: b, reason: 'admin' });
    // The scope can only restart kimi-code: the directive says so.
    expect(asked.account_switch).toMatchObject({ account_id: b, urgent: true, mode: 'restart' });
    const body = { engine: 'kimi', session_id: 'kimi-lease-111111111111', scope_id: 'kimi-scope-111111111111', account_id: b,
      binding_generation: asked.binding_generation, switch_mode: 'restart' };
    const committed = await post(runs.key, '/auth/sessions/switch', body);
    expect(committed.status).toBe(200);
    expect(committed.body).toMatchObject({ account_id: b, previous_account_id: a, binding_generation: asked.binding_generation + 1, replayed: false, verification_state: 'verified' });
    expect(committed.body.access_token_digest).toEqual(expect.any(String));
    expect(committed.body.canonical_generation).toEqual(expect.any(Number));
    expect(committed.body.auth).toMatchObject({ device_id: 'fedcba9876543210fedcba9876543210', kimi_code: { access_token: expect.stringContaining('fixture-two_') } });
    // The projection's refresh field is always empty and its expiry pinned to zero.
    expect(committed.body.auth.kimi_code).toMatchObject({ refresh_token: '', expires_at: 0 });
    expect(committed.raw).not.toContain('-refresh-token-');
    // Only the switching launch's agent session follows; the sibling still runs
    // on A, so neither it nor a session without a recorded lease moves.
    expect(await accountOf(mine)).toBe(b);
    expect(await accountOf(sibling)).toBe(a);
    expect(await accountOf(legacy)).toBe(a);
    // A recorded lease that is gone counts as no record.
    expect(await accountOf(orphan)).toBe(a);
    const again = await post(runs.key, '/auth/sessions/switch', body);
    expect(again.body).toMatchObject({ replayed: true, account_id: b });
  });

  it('tells the agent whether kimi-code was restarted or switched in place', async () => {
    // Logins of `two` and `three` share a device id; `one` has another.
    const a = await enroll('one');
    const b = await enroll('two');
    const c = await enroll('three');
    const runs = await host();
    await liveSwitchOn();
    const notices: string[] = [];
    vi.spyOn(AgentMessagingService.prototype, 'noticeAddresses').mockImplementation(async (_addresses: string[], content: string) => {
      notices.push(content);
      return undefined as never;
    });
    const scope = 'kimi-scope-666666666666', lease = 'kimi-lease-666666666666';
    expect((await post(runs.key, '/auth/sessions', { engine: 'kimi', scope_id: scope, session_id: lease, account_id: b, switch_modes: ['restart'] })).status).toBe(200);
    await agentSession(runs.id, b, lease, randomUUID());
    const commit = async (target: number) => {
      const asked = await switches.requestSwitch({ hostId: runs.id, engine: 'kimi', scopeId: scope, target, reason: 'admin' });
      const done = await post(runs.key, '/auth/sessions/switch', { engine: 'kimi', session_id: lease, scope_id: scope, account_id: target,
        binding_generation: asked.binding_generation, switch_mode: 'restart' });
      expect(done.status, done.raw).toBe(200);
      return notices.at(-1)!;
    };
    // Same device id, OAuth host and base URL: the wrapper rewrites the file under the running process.
    const inPlace = await commit(c);
    expect(inPlace).toContain('switched in place');
    expect(inPlace).not.toContain('restarted');
    // Another device id: kimi-code is stopped and resumed with -S.
    const restarted = await commit(a);
    expect(restarted).toContain('restarted the session backend');
    expect(restarted).not.toContain('in place');
    expect(notices).toHaveLength(2);
  });

  it('appends the current plan brief to the ACCOUNT/1 notice of a session holding a plan role (card #2)', async () => {
    const a = await enroll('one');
    const b = await enroll('two');
    const runs = await host();
    await liveSwitchOn();
    const sent: Array<{ addresses: string[]; content: string }> = [];
    vi.spyOn(AgentMessagingService.prototype, 'noticeAddresses').mockImplementation(async (addresses: string[], content: string) => {
      sent.push({ addresses, content });
      return undefined as never;
    });
    const address = randomUUID(), stamp = new Date().toISOString(), planId = randomUUID(), slug = `kimi-switch-${planId.slice(0, 8)}`;
    await db.insert(versions).values({ name: PLANS_ENABLED_FLAG, version: '1', updatedAt: stamp }).onDuplicateKeyUpdate({ set: { version: '1' } });
    await db.insert(plans).values({
      id: planId, slug, title: 'Switch plan', state: 'active', revision: 1, requester: { kind: 'admin', id: '1' }, orderEnc: 'x', orderSha256: 'a'.repeat(64),
      hostIds: [], rules: { push: 'never', deploy: 'never' }, startState: {}, target: { statement: 'Keep going on the new account.' },
      coordinatorAddressId: address, coordinatorGeneration: 1, journalTail: [], createdBy: { kind: 'admin', id: '1' }, createdAt: stamp, updatedAt: stamp,
    });
    try {
      await owner!.sync();
      const scope = 'kimi-scope-777777777777', lease = 'kimi-lease-777777777777';
      expect((await post(runs.key, '/auth/sessions', { engine: 'kimi', scope_id: scope, session_id: lease, account_id: a, switch_modes: ['restart'] })).status).toBe(200);
      await agentSession(runs.id, a, lease, address);
      const asked = await switches.requestSwitch({ hostId: runs.id, engine: 'kimi', scopeId: scope, target: b, reason: 'admin' });
      const done = await post(runs.key, '/auth/sessions/switch', { engine: 'kimi', session_id: lease, scope_id: scope, account_id: b,
        binding_generation: asked.binding_generation, switch_mode: 'restart' });
      expect(done.status, done.raw).toBe(200);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.addresses).toEqual([address]);
      expect(sent[0]!.content).toMatch(/^ACCOUNT\/1 switched: /);
      expect(sent[0]!.content).toMatch(new RegExp(`\\n\\nPLAN/1 ${slug} rev 1 · active · you: coordinator \\(gen 1\\)\\nGoal: Keep going on the new account\\.`));
    } finally {
      await db.delete(plans).where(eq(plans.id, planId));
      await db.delete(versions).where(eq(versions.name, PLANS_ENABLED_FLAG));
      await owner!.sync();
    }
  });

  it('moves a restart-only launch for an exhausted account, never to balance', async () => {
    const a = await enroll('one');
    const b = await enroll('two');
    const runs = await host();
    await liveSwitchOn();
    await writeAccountPolicy(owned, 'kimi', { mode: 'auto' });
    const acquired = await post(runs.key, '/auth/sessions', { engine: 'kimi', scope_id: 'kimi-scope-333333333333', session_id: 'kimi-lease-333333333333', account_id: a, switch_modes: ['restart'] });
    expect(acquired.status).toBe(200);
    await db.update(providerAccountSessions).set({ boundAt: '2026-11-26T00:00:00Z' });
    await owner!.sync();
    const now = new Date().toISOString();
    const hours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
    const reading = async (accountId: number, fiveHour: number, weekly: number, month = 0) => {
      await db.insert(kimiUsageSnapshots).values({ accountId, fiveHourUsedPercent: fiveHour, fiveHourResetsAt: hours(3), weeklyUsedPercent: weekly, weeklyResetsAt: hours(100),
        monthTotalUsedPercent: month, monthTotalResetsAt: hours(400), fetchedAt: now, checkedAt: now })
        .onDuplicateKeyUpdate({ set: { fiveHourUsedPercent: fiveHour, weeklyUsedPercent: weekly, monthTotalUsedPercent: month, fetchedAt: now, checkedAt: now } });
      await owner!.sync();
    };
    // A has more used than B, but within the band: a balancing move would
    // restart kimi-code for nothing.
    await reading(a, 70, 40);
    await reading(b, 5, 10);
    await switches.evaluate('kimi');
    expect((await switches.sessionBinding(runs.id, 'kimi', 'kimi-lease-333333333333')).account_switch).toBeNull();
    // The weekly window is full: the launch cannot carry on, so it moves.
    await reading(a, 20, 100);
    await switches.evaluate('kimi');
    expect((await switches.sessionBinding(runs.id, 'kimi', 'kimi-lease-333333333333')).account_switch).toMatchObject({ account_id: b, reason: 'policy', urgent: true, mode: 'restart' });
  });

  it('turns a Kimi quota refusal into an urgent restart move of the launch', async () => {
    const a = await enroll('one');
    const b = await enroll('two');
    const runs = await host();
    const acquired = await post(runs.key, '/auth/sessions', { engine: 'kimi', scope_id: 'kimi-scope-444444444444', session_id: 'kimi-lease-444444444444', account_id: a, switch_modes: ['restart'] });
    expect(acquired.status).toBe(200);
    const now = new Date().toISOString();
    const later = new Date(Date.now() + 3 * 3_600_000).toISOString();
    for (const id of [a, b])
      await db.insert(kimiUsageSnapshots).values({ accountId: id, fiveHourUsedPercent: 40, fiveHourResetsAt: later, weeklyUsedPercent: 30, weeklyResetsAt: later, fetchedAt: now, checkedAt: now });
    await owner!.sync();
    const input = { engine: 'kimi' as const, accountId: a, hostId: runs.id, sessionId: randomUUID() };
    // Off (stored '0'; unset reads as on): the refusal is recorded (it steers new launches) but nothing running moves.
    await db.insert(versions).values({ name: liveSwitchKey('kimi'), version: '0', updatedAt: new Date().toISOString() });
    await owner!.sync();
    expect(await recordQuotaExhaustion(owned, input)).toMatchObject({ host_id: runs.id });
    await switches.evaluate('kimi');
    expect((await switches.sessionBinding(runs.id, 'kimi', 'kimi-lease-444444444444')).account_switch).toBeNull();
    await liveSwitchOn();
    await writeAccountPolicy(owned, 'kimi', { mode: 'auto' });
    // What the StopFailure hook's watchdog report records (watchdogs.activity).
    expect(await recordQuotaExhaustion(owned, input)).toMatchObject({ host_id: runs.id });
    await switches.evaluate('kimi');
    expect((await switches.sessionBinding(runs.id, 'kimi', 'kimi-lease-444444444444')).account_switch).toMatchObject({ account_id: b, urgent: true, mode: 'restart' });
  });

  it('records the provider lease an agent session registers with', async () => {
    const a = await enroll('one');
    const runs = await host();
    await db.insert(versions).values({ name: 'agent_messaging_enabled', version: '1', updatedAt: new Date().toISOString() })
      .onDuplicateKeyUpdate({ set: { version: '1' } });
    await owner!.sync();
    const acquired = await post(runs.key, '/auth/sessions', { engine: 'kimi', scope_id: 'kimi-scope-555555555555', session_id: 'kimi-lease-555555555555', account_id: a, switch_modes: ['restart'] });
    expect(acquired.status).toBe(200);
    const app = await buildRouteApp();
    await registerAgentPortalAdminHostRoutes(app, { db: owned, env: loadTestEnv(), keyring });
    try {
      const id = randomUUID();
      const registered = await app.inject({ method: 'POST', url: '/host/agent-sessions', headers: { 'x-api-key': runs.key }, payload: {
        session_id: id, bridge_token: randomBytes(32).toString('base64url'), engine: 'kimi', username: 'fixture', cwd: '/srv',
        invocation_kind: 'interactive', provider_session_id: 'kimi-lease-555555555555',
        adapter_capabilities: { scope_protocol_version: 1, execution_contract_version: 2, launch_identity_version: 1 },
      } });
      expect(registered.statusCode, registered.body).toBe(200);
      const [row] = await db.select().from(agentSessions).where(eq(agentSessions.id, id));
      expect(row).toMatchObject({ providerAccountId: a, providerSessionId: 'kimi-lease-555555555555' });
    } finally {
      await app.close();
    }
  });

  it('includes the leased Kimi account in startup advice, independently of other account readings', async () => {
    const a = await enroll('one');
    const b = await enroll('two');
    const runs = await host();
    const fetchedAt = new Date().toISOString();
    const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
    await db.insert(kimiUsageSnapshots).values([a, b].map((id) => ({
      accountId: id, fiveHourUsedPercent: id === b ? 17 : 91, fiveHourResetsAt: resetsAt, checkedAt: fetchedAt, fetchedAt,
    })));
    await owner!.sync();
    const leased = await post(runs.key, '/auth/sessions', {
      engine: 'kimi', scope_id: 'kimi-scope-quota-0001', session_id: 'kimi-lease-quota-0001', account_id: b,
    });
    expect(leased.status, leased.raw).toBe(200);
    expect(leased.body).toMatchObject({
      account_id: b,
      usage: { short_used_percent: 17 },
      quota_advice: {
        kimi: { status: 'ok', windows: [{ used_percent: 17, reset_at: resetsAt }], pool: { bound_account_id: b } },
        grok: { available: false },
      },
    });
  });

  it('scores Kimi on the 5-hour and weekly windows only, not the monthly totals', async () => {
    const a = await enroll('one');
    const now = new Date().toISOString();
    const later = new Date(Date.now() + 3_600_000).toISOString();
    await db.insert(kimiUsageSnapshots).values({ accountId: a, fiveHourUsedPercent: 12, fiveHourResetsAt: later, weeklyUsedPercent: 34, weeklyResetsAt: later,
      monthTotalUsedPercent: 99, monthTotalResetsAt: later, monthCodeUsedPercent: 98, monthCodeResetsAt: later, fetchedAt: now, checkedAt: now });
    await owner!.sync();
    const snapshot = await quotaSnapshot(owned, a, 'kimi');
    expect(snapshot?.windows.map((w) => [w.kind, w.used_percent, w.limit_seconds])).toEqual([['short', 12, 18000], ['long', 34, 604800]]);
    const [pooled] = await switches.pool('kimi');
    expect(pooled).toMatchObject({ id: a, short_used_percent: 12, weekly_used_percent: 34 });
    expect(pooled!.score).toBeLessThan(99);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildRouteApp } from '../../helpers/build-route-app.js';
import { memoryOwner, type MemoryOwner } from '../../helpers/memory-owner.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import Fastify from 'fastify';
import { decrypt, encrypt } from '../../../src/security/secret-box.js';
import { drainOwnedProviders } from '../../../src/control-plane/streams/provider-leases.js';
import { registerAdminAccountsRoutes } from '../../../src/routes/admin/accounts/index.js';
import { registerCompanionAccounts } from '../../../src/routes/companion/accounts.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { companionAccounts } from '../../../src/services/companion/accounts.js';
import { ProviderAccountsService } from '../../../src/services/provider-accounts.js';
import { ENGINE_DISABLED_FLAGS } from '../../../src/services/engine-switch.js';
import { buildEnginePace } from '../../../src/services/quota-pace.js';
import * as paceInputs from '../../../src/services/quota-pace/inputs.js';
import { resetPaceCache, writeEnginePace } from '../../../src/services/quota-pace/cache.js';

// Pass-through spies: the console listing must still decrypt, the companion one never;
// no listing drains (the provider drain worker retires removing accounts).
vi.mock('../../../src/security/secret-box.js', async (original) => {
  const actual = await original<typeof import('../../../src/security/secret-box.js')>();
  return { ...actual, decrypt: vi.fn(actual.decrypt) };
});
vi.mock('../../../src/control-plane/streams/provider-leases.js', async (original) => {
  const actual = await original<typeof import('../../../src/control-plane/streams/provider-leases.js')>();
  return { ...actual, drainOwnedProviders: vi.fn(actual.drainOwnedProviders) };
});

const NOW = Date.parse('2026-11-29T08:00:00Z');
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwt = (claims: Record<string, unknown>) => `${b64url({ alg: 'none' })}.${b64url(claims)}.sig`;

const account = (id: number, engine: string, patch: Record<string, unknown> = {}) => ({
  id, engine, state: 'enabled', label: `${engine}-${id}`, identityKey: null, providerEmail: null, mergedIntoAccountId: null,
  payloadId: id, generation: 1, lastSelectedAt: null, createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', ...patch,
});
const payload = (id: number, engine: string, body: unknown, patch: Record<string, unknown> = {}) => ({
  id, accountId: id, engine, lastRefresh: at(-60), sha256: String(id).padStart(64, '0'), sourceHostId: null, createdAt: at(-60),
  body: body === null ? null : encrypt(JSON.stringify(body), testKeyring()),
  verificationState: 'verified', verificationCheckedAt: at(-5), verificationReason: null, generation: 1, sourceKind: 'admin',
  parentPayloadId: null, credentialKind: null, fingerprintKid: null, accessFingerprint: null, refreshFingerprint: null,
  pairFingerprint: null, credentialIssuedAt: null, accessExpiresAt: null, refreshExpiresAt: null, supersededAt: null, purgeAfter: null,
  ...patch,
});

/**
 * Every head kind whose listing reads the credential body today: a verified
 * Claude OAuth head (plan name), a Codex head (id-token e-mail), a legacy
 * Claude head without credential metadata (expiry from the body). Plus a
 * removing account (the maintenance pass would retire it) and live leases.
 */
function seed() {
  const claudeBody = { claudeAiOauth: { accessToken: 'claude-access-1', refreshToken: 'claude-refresh-1', expiresAt: NOW + 3 * 3_600_000, subscriptionType: 'max', rateLimitTier: 'default_claude_max_5x' } };
  const codexBody = { tokens: { access_token: jwt({ exp: Math.floor(NOW / 1000) + 3600 }), refresh_token: 'codex-refresh', id_token: jwt({ email: 'ops@example.test' }) }, last_refresh: at(-60) };
  const legacyBody = { claudeAiOauth: { accessToken: 'claude-access-3', refreshToken: 'claude-refresh-3', expiresAt: NOW + 2 * 3_600_000 } };
  return {
    providerAccounts: [
      account(1, 'claude', { label: 'Private' }),
      account(2, 'codex'),
      account(3, 'claude', { label: 'Claude 3' }),
      account(4, 'claude', { label: 'Old', state: 'removing' }),
    ],
    authPayloads: [
      payload(1, 'claude', claudeBody, { credentialKind: 'claude_oauth', accessExpiresAt: at(180) }),
      payload(2, 'codex', codexBody, { credentialKind: 'codex_oauth', accessExpiresAt: at(60) }),
      payload(3, 'claude', legacyBody),
      payload(4, 'claude', claudeBody, { credentialKind: 'claude_oauth', accessExpiresAt: at(180) }),
    ],
    claudeUsageSnapshots: [
      { id: 1, accountId: 1, fetchedAt: at(-2), fiveHourUsedPercent: 30, fiveHourResetsAt: at(120), sevenDayUsedPercent: 64, sevenDayResetsAt: at(3000) },
    ],
    chatgptUsageSnapshots: [
      { id: 1, accountId: 2, fetchedAt: at(-30), status: 'ok', planType: 'plus', primaryUsedPercent: 12, primaryResetAt: at(100), primaryLimitSeconds: 18000, secondaryUsedPercent: 88, secondaryResetAt: at(4000), secondaryLimitSeconds: 604800 },
    ],
    providerAccountSessions: [
      { id: 'lease-a', hostId: 7, engine: 'claude', scopeId: 'scope-aaaaaaaaaaaaaaaa', accountId: 1, ownershipMode: 'connection', expiresAt: at(5), createdAt: at(-90), bindingGeneration: 3, desiredAccountId: 3, desiredReason: 'policy', desiredAt: at(-1), boundAt: at(-90), boundReason: null, pauseCapable: 0, pauseRound: null, pauseDeadline: null, pauseState: null, pauseReportedAt: null, pauseReadyAt: null, switchModes: 'live', adoptedGeneration: null, adoptedAt: null, previousAccountId: null },
      { id: 'lease-b', hostId: 0, engine: 'codex', scopeId: 'runner-scope-0000000', accountId: 2, ownershipMode: 'timed', expiresAt: at(5), createdAt: at(-10), bindingGeneration: 1, desiredAccountId: null, desiredReason: null, desiredAt: null, boundAt: at(-10), boundReason: null, pauseCapable: 0, pauseRound: null, pauseDeadline: null, pauseState: null, pauseReportedAt: null, pauseReadyAt: null, switchModes: null, adoptedGeneration: null, adoptedAt: null, previousAccountId: null },
    ],
    hosts: [{ id: 7, fqdn: 'build-02.example.test' }],
    agentQuotaStops: [
      { id: 'stop-1', state: 'open', engine: 'claude', hostId: 7, addressId: 'a', sessionId: 's', nativeSessionId: 'n', proof: 'quota_limit', stoppedAt: at(-30), version: 1, createdAt: at(-30), updatedAt: at(-30) },
      { id: 'stop-2', state: 'resumed', engine: 'claude', hostId: 7, addressId: 'a', sessionId: 's', nativeSessionId: 'n', proof: 'quota_limit', stoppedAt: at(-90), version: 2, createdAt: at(-90), updatedAt: at(-60) },
    ],
  };
}
const ctxOf = (o: MemoryOwner) => ({ db: o.db, keyring: testKeyring(), env: {} }) as unknown as RouteContext;
type Body = Awaited<ReturnType<typeof companionAccounts>>;

let app: FastifyInstance | undefined;
let owner: MemoryOwner | undefined;
beforeEach(() => {
  resetPaceCache();
  vi.mocked(decrypt).mockClear();
  vi.mocked(drainOwnedProviders).mockClear();
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
});
afterEach(async () => {
  await app?.close();
  owner?.close();
  app = undefined;
  owner = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetPaceCache();
});

describe('console GET /admin/accounts', () => {
  it('keeps its full output (the default listing still reads the credential bodies)', async () => {
    owner = memoryOwner(seed());
    // The drain worker's pass, which retires the removing account before any listing.
    await drainOwnedProviders(owner.owner);
    vi.mocked(drainOwnedProviders).mockClear();
    app = await buildRouteApp();
    await registerAdminAccountsRoutes(app, {
      db: owner.db,
      keyring: testKeyring(),
      env: { AUTH_RUNNER_URL: 'https://runner.example/verify', AUTH_RUNNER_TIMEOUT: 2, STATIC_ROOT: '' },
    } as unknown as RouteContext);
    const response = await app.inject({ method: 'GET', url: '/admin/accounts', headers: { accept: 'application/json' } });
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json() as { accounts: Array<Record<string, unknown>> };
    // Body-derived fields, the ones the credential-free variant gives up.
    expect(body.accounts.find((a) => a.id === 1)).toMatchObject({ plan: { name: 'Max 5×', source: 'claude_login' } });
    expect(body.accounts.find((a) => a.id === 2)).toMatchObject({ email: 'ops@example.test', provider_email: 'ops@example.test' });
    expect(body.accounts.find((a) => a.id === 3)).toMatchObject({ access_expires_at: new Date(NOW + 2 * 3_600_000).toISOString(), login_health: 'ok' });
    expect(body).toMatchSnapshot();
    // The spies see the console path, so their silence below means something.
    expect(decrypt).toHaveBeenCalled();
    // A read never writes: the listing no longer runs the drain.
    expect(drainOwnedProviders).not.toHaveBeenCalled();
  });

  it('lists the same with explicit defaults', async () => {
    owner = memoryOwner(seed());
    const service = new ProviderAccountsService(owner.db, testKeyring());
    const implicit = await service.list();
    owner.close();
    owner = memoryOwner(seed());
    const explicit = await new ProviderAccountsService(owner.db, testKeyring()).list(undefined, { decryptBodies: true });
    expect(explicit).toEqual(implicit);
  });
});

describe('credential-free listing', () => {
  it('never decrypts or drains, and keeps every other field', async () => {
    owner = memoryOwner(seed());
    const drain = vi.spyOn(ProviderAccountsService.prototype, 'drainRemoved');
    const free = await new ProviderAccountsService(owner.db, testKeyring()).list(undefined, { decryptBodies: false });
    expect(drain).not.toHaveBeenCalled();
    expect(drainOwnedProviders).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
    // The removing account is still listed: nothing retired it.
    expect(free.map((a) => [a.id, a.state])).toEqual([[1, 'enabled'], [2, 'enabled'], [3, 'enabled'], [4, 'removing']]);
    owner.close();
    owner = memoryOwner(seed());
    const full = await new ProviderAccountsService(owner.db, testKeyring()).list();
    const byId = (rows: typeof full, id: number) => rows.find((a) => a.id === id)!;
    // The documented losses, and only those.
    expect(byId(free, 1).plan).toMatchObject({ name: null, source: 'claude_login' });
    expect(byId(full, 1).plan).toMatchObject({ name: 'Max 5×' });
    expect([byId(free, 2).email, byId(free, 2).provider_email]).toEqual([null, null]);
    expect(byId(free, 3)).toMatchObject({ access_expires_at: null, login_health: 'unchecked', proven: false, proof_gap: 'access_expired' });
    expect(byId(full, 3)).toMatchObject({ login_health: 'ok', proven: true });
    for (const id of [1, 2, 3]) {
      const { plan: _p1, email: _e1, provider_email: _pe1, access_expires_at: _a1, login_health: _l1, proven: _v1, proof_gap: _g1, ...rest } = byId(free, id);
      const { plan: _p2, email: _e2, provider_email: _pe2, access_expires_at: _a2, login_health: _l2, proven: _v2, proof_gap: _g2, ...expected } = byId(full, id);
      expect(rest, `account ${id}`).toEqual(expected);
    }
    expect(byId(free, 1)).toMatchObject({ login_health: byId(full, 1).login_health, proven: true, access_expires_at: byId(full, 1).access_expires_at });
  });
});

describe('GET /companion/v1/accounts', () => {
  it('builds codes from the credential-free rows without decrypting, draining or computing pace', async () => {
    owner = memoryOwner(seed());
    const compute = vi.spyOn(paceInputs, 'computeEnginePace');
    const drain = vi.spyOn(ProviderAccountsService.prototype, 'drainRemoved');
    const body = await companionAccounts(ctxOf(owner));
    expect(decrypt).not.toHaveBeenCalled();
    expect(drain).not.toHaveBeenCalled();
    expect(drainOwnedProviders).not.toHaveBeenCalled();
    expect(compute).not.toHaveBeenCalled();
    expect(body.generated_at).toBe(new Date(NOW).toISOString());
    expect(body.engines.map((e) => e.engine)).toEqual(['codex', 'claude']);
    // Codex near quota only: account 3's unproven login (unknown expiry without its body) failed no
    // check and no renewal, so it is neutral and counted nowhere (2026-12-15).
    expect(body.attention).toEqual({ level: 'warning', count: 1 });

    const [codex, claude] = body.engines as [Body['engines'][number], Body['engines'][number]];
    expect(codex).toMatchObject({
      ceiling_percent: 95,
      pace: null,
      stops_open: 0,
      pool: { code: 'near_quota', tone: 'warning', accounts: 1, usable: 1, with_headroom: 0, avg_weekly_percent: 88, least_used: { account_id: 2, percent: 88 } },
      scopes: [],
    });
    expect(codex.accounts[0]).toMatchObject({
      id: 2, name: 'codex-2', email: null, label: 'codex-2', rank: 1, near_quota: true, in_use: true, usable: true, score: 88,
      // An OK sign-in is plain words: tone neutral, as the contract's `sign_in.ok` (no glyph, no tone).
      login: { code: 'ok', tone: 'neutral', sign_in: false, proof_gap: false },
      usage: { code: 'active', until: null },
      sessions: { count: 1, hosts: [], runner: true },
      note: null,
    });
    // Account controls (account_actions_protocol 1): additive fields.
    expect(codex.accounts[0]).toMatchObject({ drain: null, drain_min_percent: 50, reserve_configured_percent: 0, reserve_suspended: false });
    expect(typeof codex.accounts[0]!.drain_max_percent).toBe('number');
    expect(codex.accounts[0]!.windows).toEqual([
      { slot: 'short', kind: 'five_hour', label_hours: 5, emulated: false, used_percent: 12, level: 'ok', resets_at: at(100), reset_passed: false, observed_at: at(-30), stale: true, reading_age: { value: 30, unit: 'min' } },
      { slot: 'long', kind: 'weekly', label_hours: 168, emulated: false, used_percent: 88, level: 'warn', resets_at: at(4000), reset_passed: false, observed_at: at(-30), stale: true, reading_age: { value: 30, unit: 'min' } },
    ]);

    expect(claude).toMatchObject({
      stops_open: 1,
      pool: { code: 'ok', tone: 'ok', count: 0, accounts: 3, usable: 2, least_used: { account_id: 1, percent: 64 } },
      scopes: [{ id: 'scope-aaaaaaaaaaaaaaaa', host_id: 7, host_short_name: 'build-02', account_id: 1, bound_reason: null, pending_switch_account_id: 3 }],
    });
    // By the next weekly reset, as the console sorts (2026-12-10); `rank` still says how urgent a row is.
    expect(claude.accounts.map((a) => [a.id, a.rank, a.login.code])).toEqual([[1, 2, 'ok'], [3, 2, 'unchecked'], [4, 2, 'removing']]);
    expect(claude.accounts[1]).toMatchObject({ name: 'Claude account #3', label: null, login: { tone: 'neutral', proof_gap: true, proof_gap_code: 'access_expired', renewal: null } });
    expect(claude.accounts[2]).toMatchObject({ usage: null, in_use: false });
    expect(claude.accounts[0]).toMatchObject({ label: 'Private', usage: { code: 'active' }, sessions: { count: 1, hosts: ['build-02'], runner: false }, in_use: true });
    expect(JSON.stringify(body)).not.toMatch(/claude-access|claude-refresh|codex-refresh|sbox:v1|Max 5/);
  });

  it('sends a planned renewal as neutral and uncounted, and a failed one as the warning (2026-12-15)', async () => {
    const base = seed();
    // Account 3 rests in the Claude pool; its access token expired 5 min ago: the renewal due an hour before that is pending.
    const expired = { credentialKind: 'claude_oauth', accessExpiresAt: at(-5) };
    owner = memoryOwner({ ...base, authPayloads: base.authPayloads.map((p) => (p.id === 3 ? { ...p, ...expired } : p)) });
    const planned = (await companionAccounts(ctxOf(owner))).engines.find((e) => e.engine === 'claude')!;
    const row = planned.accounts.find((a) => a.id === 3)!;
    expect(row).toMatchObject({ rank: 2, login: { code: 'unchecked', tone: 'neutral', renewal: { state: 'overdue', due_at: at(-65), failure: null } } });
    expect(planned.pool).toMatchObject({ code: 'ok', tone: 'ok', count: 0 });
    owner.close();
    // The fence of an earlier spend whose outcome is unknown: the server never sends this token again.
    const fence = { engine: 'claude', state: 'uncertain', attempt_id: 'a', base_payload_id: 3, base_digest: 'd', base_generation: 1, candidate_payload_id: null, error_code: 'outcome_unknown', started_at: at(6), updated_at: at(6) };
    owner = memoryOwner({
      ...base,
      versions: [{ name: 'account_refresh_spend:3', version: JSON.stringify(fence), updatedAt: at(6) }],
      authPayloads: base.authPayloads.map((p) => (p.id === 3 ? { ...p, ...expired } : p)),
    });
    const failed = await companionAccounts(ctxOf(owner));
    const claude = failed.engines.find((e) => e.engine === 'claude')!;
    expect(claude.accounts.find((a) => a.id === 3)).toMatchObject({ rank: 1, login: { code: 'unchecked', tone: 'warning', renewal: { state: 'failed', failure: { code: 'unverifiable' } } } });
    expect(claude.pool).toMatchObject({ code: 'logins_unchecked', tone: 'warning', count: 1 });
  });

  it('reads a refused window full, with the age of the refusal rather than of the last reading (2026-12-16)', async () => {
    const base = seed();
    const marker = { at: at(-1), until: at(3000), window: 'long', source: 'provider_reset', short_resets_at: at(120), long_resets_at: at(3000), host_id: 7, session_id: 's' };
    owner = memoryOwner({ ...base, versions: [{ name: 'account_quota_exhausted_1', version: JSON.stringify(marker), updatedAt: at(-1) }] });
    const claude = (await companionAccounts(ctxOf(owner))).engines.find((e) => e.engine === 'claude')!;
    expect(claude.accounts.find((a) => a.id === 1)!.windows).toEqual([
      expect.objectContaining({ slot: 'short', used_percent: 30 }),
      expect.objectContaining({ slot: 'long', used_percent: 100, level: 'critical', observed_at: at(-1), stale: false, reading_age: null, resets_at: at(3000) }),
    ]);
    // The pool average counts the account at 100, not at its older 64.
    expect(claude.pool.avg_weekly_percent).toBe(100);
  });

  it('reads Grok and Kimi rows the same way and writes nothing', async () => {
    const base = seed();
    owner = memoryOwner({
      ...base,
      providerAccounts: [...base.providerAccounts, account(5, 'grok', { label: 'Grok' }), account(6, 'kimi', { label: 'Kimi Code' })],
      authPayloads: [
        ...base.authPayloads,
        payload(5, 'grok', { secret: 'grok-token' }, { credentialKind: 'grok_oauth', accessExpiresAt: at(60) }),
        payload(6, 'kimi', { secret: 'kimi-token' }, { credentialKind: 'kimi_oauth', accessExpiresAt: at(60) }),
      ],
      grokUsageSnapshots: [{ accountId: 5, planName: 'SuperGrok', planFetchedAt: at(-5), planErrorCode: null, usedPercent: 41, periodType: 'monthly', periodStartsAt: at(-20_000), periodResetsAt: at(20_000), shared: 0, fetchedAt: at(-5), checkedAt: at(-5), errorCode: null }],
      kimiUsageSnapshots: [{ accountId: 6, planName: null, planFetchedAt: null, planErrorCode: null, fiveHourUsedPercent: 33, fiveHourResetsAt: at(60), weeklyUsedPercent: 96, weeklyResetsAt: at(4000), monthTotalUsedPercent: 12, monthTotalResetsAt: at(30_000), monthCodeUsedPercent: null, monthCodeResetsAt: null, extraUsageJson: null, fetchedAt: at(-3), checkedAt: at(-3), errorCode: null }],
    });
    const before = { revision: owner.state.revision(), inserts: owner.fake.inserts.length, updates: owner.fake.updates.length, deletes: owner.fake.deletes.length };
    const body = await companionAccounts(ctxOf(owner));
    expect({ revision: owner.state.revision(), inserts: owner.fake.inserts.length, updates: owner.fake.updates.length, deletes: owner.fake.deletes.length }).toEqual(before);
    expect(decrypt).not.toHaveBeenCalled();
    expect(drainOwnedProviders).not.toHaveBeenCalled();
    expect(body.engines.map((e) => e.engine)).toEqual(['codex', 'claude', 'grok', 'kimi']);
    const grok = body.engines.find((e) => e.engine === 'grok')!;
    // The billing window scores the pool (`grokPoolWindow`), but a monthly period has no weekly average.
    expect(grok).toMatchObject({ ceiling_percent: null, pool: { code: 'ok', least_used: { account_id: 5, percent: 41 }, usage_line: { window: null, percent: null, reporting: 0, of: 1 } } });
    expect(grok.accounts[0]).toMatchObject({ name: 'Grok account #5', login: { code: 'ok' }, note: null });
    expect(grok.accounts[0]!.windows).toEqual([
      { slot: 'long', kind: 'monthly', label_hours: null, emulated: false, used_percent: 41, level: 'ok', resets_at: at(20_000), reset_passed: false, observed_at: at(-5), stale: false, reading_age: null },
    ]);
    const kimi = body.engines.find((e) => e.engine === 'kimi')!;
    expect(kimi.accounts[0]!.windows.map((w) => [w.slot, w.kind, w.label_hours, w.used_percent, w.level])).toEqual([
      ['short', 'five_hour', 5, 33, 'ok'],
      ['long', 'weekly', 168, 96, 'critical'],
      ['extra', 'month_total', null, 12, 'ok'],
    ]);
    expect(kimi).toMatchObject({ pool: { code: 'near_quota' } });
    expect(JSON.stringify(body)).not.toMatch(/grok-token|kimi-token|SuperGrok/);
  });

  it('omits engines switched off fleet-wide', async () => {
    owner = memoryOwner({ ...seed(), versions: [{ name: ENGINE_DISABLED_FLAGS.codex, version: '1', updatedAt: at(-60) }] });
    const body = await companionAccounts(ctxOf(owner));
    expect(body.engines.map((e) => e.engine)).toEqual(['claude']);
    expect(JSON.stringify(body)).not.toContain('codex');
  });

  it('serves the cached pace and the per-account mark', async () => {
    owner = memoryOwner(seed());
    const pace = buildEnginePace(
      {
        engine: 'claude', now: NOW, target_percent: 95, mode: 'auto', strategy: 'balanced',
        accounts: [{ id: 1, label: 'Private', state: 'enabled', verification_state: 'verified', unlimited: false, plan: null, sessions: 1, exhausted_until: null,
          long: { used_percent: 64, resets_at: at(3000), limit_seconds: 604800, observed_at: at(-2), history: null }, short: null }],
      },
      null,
    );
    writeEnginePace('claude', pace);
    const claude = (await companionAccounts(ctxOf(owner))).engines.find((e) => e.engine === 'claude')!;
    const counted = pace.accounts.find((a) => a.account_id === 1)!;
    expect(claude.pace).toEqual({
      verdict: { room: 'room', on_course: 'on_course', tight: 'tight', hot: 'too_hot', unknown: 'no_data' }[pace.verdict],
      confidence: pace.confidence, since: pace.verdict_since, with_room: pace.now.with_room, counted: pace.now.counted, computed_at: pace.computed_at, action: pace.text.action,
      dry_from: null, unused_points: pace.verdict === 'room' ? Math.round(pace.waste.total) : null, paced_accounts: 1,
    });
    const private1 = claude.accounts.find((a) => a.id === 1)!;
    expect([private1.pace_mark, private1.pace_mark_kind]).toEqual([counted.long.delta === null ? null : Math.round(counted.long.delta), counted.mark]);
  });

  it('sends Tight as its own word and only Too hot as too_hot, both with the server action (D-17)', async () => {
    owner = memoryOwner(seed());
    const base = buildEnginePace(
      {
        engine: 'claude', now: NOW, target_percent: 95, mode: 'auto', strategy: 'balanced',
        accounts: [{ id: 1, label: 'Private', state: 'enabled', verification_state: 'verified', unlimited: false, plan: null, sessions: 1, exhausted_until: null,
          long: { used_percent: 64, resets_at: at(3000), limit_seconds: 604800, observed_at: at(-2), history: null }, short: null }],
      },
      null,
    );
    for (const [verdict, wire] of [['tight', 'tight'], ['hot', 'too_hot']] as const) {
      writeEnginePace('claude', { ...base, verdict, text: { ...base.text, action: 'Run about 1 fewer agent.' } });
      const claude = (await companionAccounts(ctxOf(owner))).engines.find((e) => e.engine === 'claude')!;
      expect(claude.pace?.verdict).toBe(wire);
      expect(claude.pace?.action).toBe('Run about 1 fewer agent.');
    }
  });

  it('sends the figure behind the pace word: when the pool is full, or how much of it goes unused', async () => {
    const mem = memoryOwner(seed());
    owner = mem;
    const base = buildEnginePace(
      {
        engine: 'claude', now: NOW, target_percent: 95, mode: 'auto', strategy: 'balanced',
        accounts: [{ id: 1, label: 'Private', state: 'enabled', verification_state: 'verified', unlimited: false, plan: null, sessions: 1, exhausted_until: null,
          long: { used_percent: 64, resets_at: at(3000), limit_seconds: 604800, observed_at: at(-2), history: null }, short: null }],
      },
      null,
    );
    const dry = [{ from: at(600), until: at(3000) }];
    const waste = { total: 52.4, by_account: [] };
    const paceFor = async (verdict: typeof base.verdict) => {
      writeEnginePace('claude', { ...base, verdict, dry, waste });
      const { dry_from, unused_points, paced_accounts } = (await companionAccounts(ctxOf(mem))).engines.find((e) => e.engine === 'claude')!.pace!;
      return { dry_from, unused_points, paced_accounts };
    };
    expect(await paceFor('hot')).toEqual({ dry_from: at(600), unused_points: null, paced_accounts: 1 });
    expect(await paceFor('tight')).toEqual({ dry_from: at(600), unused_points: null, paced_accounts: 1 });
    expect(await paceFor('room')).toEqual({ dry_from: null, unused_points: 52, paced_accounts: 1 });
    // A pace that fits has no figure of its own: the reset comes first.
    expect(await paceFor('on_course')).toEqual({ dry_from: null, unused_points: null, paced_accounts: 1 });
  });

  it('authorises before and after the read', async () => {
    const app2 = Fastify();
    const read = vi.fn(async () => ({ engines: [{ engine: 'codex' }] }));
    registerCompanionAccounts(app2, { authorize: async () => { throw Object.assign(new Error('Forbidden'), { statusCode: 403 }); }, read });
    expect((await app2.inject('/companion/v1/accounts')).statusCode).toBe(403);
    expect(read).not.toHaveBeenCalled();
    await app2.close();
    const app3 = Fastify();
    const authorize = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { statusCode: 403 }));
    registerCompanionAccounts(app3, { authorize, read });
    const response = await app3.inject('/companion/v1/accounts');
    expect(response.statusCode).toBe(403);
    expect(response.body).not.toContain('codex');
    expect(authorize).toHaveBeenCalledTimes(2);
    await app3.close();
  });
});

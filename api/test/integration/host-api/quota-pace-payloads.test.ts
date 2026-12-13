/**
 * Quota pace on the host surfaces: `quota_pool.pace` on /sync/bootstrap's
 * nested auth answer (the same `withPoolExtras` as /auth), `pace` on
 * GET /auth/accounts, the /claude/usage/report response and `quota_get`. All of
 * them read the owner cache only: present when cached, absent when cold.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildHostApiTestApp } from '../../helpers/build-host-api-app.js';
import { buildRouteApp } from '../../helpers/build-route-app.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { hosts, versions } from '../../../src/db/schema.js';
import { hashApiKey } from '../../../src/util/api-key-helpers.js';
import { Keyring } from '../../../src/security/keyring.js';
import { ProviderAccountsService } from '../../../src/services/provider-accounts.js';
import { AccountSwitchService } from '../../../src/services/account-switch.js';
import { ClaudeUsageService } from '../../../src/services/claude-usage.js';
import { WatchdogsService } from '../../../src/services/watchdogs.js';
import * as pooledAuth from '../../../src/services/pooled-auth-store.js';
import * as quotaExhaustion from '../../../src/services/quota-exhaustion.js';
import * as quotaObservation from '../../../src/services/quota-observation.js';
import { registerQuotaRoutes } from '../../../src/routes/quota.js';
import { resetPaceCache, writeEnginePace } from '../../../src/services/quota-pace/cache.js';
import { buildEnginePace, HOUR_MS, type EnginePace } from '../../../src/services/quota-pace.js';
import type { RouteContext } from '../../../src/routes/index.js';

const apiKey = 'sk-quota-pace-payloads';
const env = {
  INSTALLATION_ID: 'inst', ENCRYPTION_ACTIVE_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  STATIC_ROOT: '', PUBLIC_BASE_URL: 'https://o.example',
} as Parameters<typeof buildHostApiTestApp>[0]['env'];
const createAuthStore = pooledAuth.createPooledAuthStoreService;
const candidate = { last_refresh: '2026-07-01T00:00:00Z', auths: { 'api.openai.com': { token: 'new-token', token_type: 'bearer' } } };

/** A cached pace for accounts 1 (counted) and 8 (excluded: no reading). */
function cachedPace(): EnginePace {
  const now = Date.now();
  const at = (h: number) => new Date(now + h * HOUR_MS).toISOString();
  return buildEnginePace(
    {
      engine: 'claude', now, target_percent: 95, mode: 'auto', strategy: 'reset_aware',
      accounts: [
        { id: 1, label: 'a1@example.com', state: 'enabled', verification_state: 'verified', unlimited: false, plan: null, sessions: 1, exhausted_until: null,
          long: { used_percent: 15, resets_at: at(120), limit_seconds: 604800, observed_at: at(0), history: [{ at: now - 30 * HOUR_MS, used: 15, resetsAt: now + 120 * HOUR_MS }] }, short: null },
        { id: 8, label: 'a8@example.com', state: 'enabled', verification_state: 'verified', unlimited: false, plan: null, sessions: 0, exhausted_until: null, long: null, short: null },
      ],
    },
    null,
  );
}

function fixture() {
  const db = createDbFake();
  db.tables.set(hosts, [{ id: 1, fqdn: 'host.example', apiKey, apiKeyHash: hashApiKey(apiKey),
    status: 'active', secure: 1, engines: 'codex,claude,grok,kimi', apiCalls: 0,
    autoUpdateOverride: null, allowRoamingIps: 0, reverseDnsMode: null, ip4: null, ip6: null,
    insecureEnabledUntil: null, insecureGraceUntil: null }]);
  db.tables.set(versions, [
    { name: 'client_version_claude', version: '2.1.300' },
    { name: 'runner_state_claude', version: 'ok' },
    { name: 'github_release_claude-cli', version: JSON.stringify({ version: '2.1.300' }) },
  ]);
  const app = () => buildHostApiTestApp({ db: db as never, env, keyring: Keyring.fromEnv(env) });
  return { db, app };
}

const poolAccount = (id: number, score: number | null) => ({ id, label: `a${id}@example.com`, state: 'enabled', verified: true, short_used_percent: null,
  short_resets_at: null, weekly_used_percent: score, weekly_resets_at: null, fetched_at: null, score, emulation_blocked: false, last_selected_at: null });
function mockPool(ids: number[] = [1, 8]) {
  return vi.spyOn(AccountSwitchService.prototype, 'poolView').mockResolvedValue({
    policy: { mode: 'auto', strategy: 'reset_aware' }, accounts: ids.map((id) => poolAccount(id, id === 1 ? 15 : null)),
    recommendation: { action: 'continue', account_id: null, message: 'Account a1@example.com is at 15%.' },
    bound_account_id: 1, headroom: true, launch_account_id: 1,
  } as never);
}

beforeEach(() => resetPaceCache());
afterEach(() => {
  vi.restoreAllMocks();
  resetPaceCache();
});

describe('quota pace on host payloads', () => {
  const bootstrap = async () => {
    const f = fixture();
    vi.spyOn(ProviderAccountsService.prototype, 'resolveCandidateDetailed').mockResolvedValue({ account: { id: 1 }, created: false } as never);
    vi.spyOn(pooledAuth, 'createPooledAuthStoreService').mockImplementation((deps) => ({ ...createAuthStore(deps),
      storeCandidate: vi.fn(async () => ({ status: 'valid' as const, engine: 'claude' as const, account_id: 1,
        canonical_last_refresh: candidate.last_refresh, canonical_digest: 'a'.repeat(64), verification_state: 'verified' as const, pending_payload_id: 2, runner_applied: true })) }));
    mockPool();
    const app = await f.app();
    try {
      const response = await app.inject({ method: 'POST', url: '/sync/bootstrap', headers: { authorization: `Bearer ${apiKey}` },
        payload: { engine: 'claude', include_content: false, metadata_only: false, auth_candidate: candidate } });
      expect(response.statusCode, response.body).toBe(200);
      return response.json().auth.quota_pool as Record<string, any>;
    } finally {
      await app.close();
    }
  };

  it('quota_pool carries pace and account cells when the cache holds one', async () => {
    const pace = cachedPace();
    writeEnginePace('claude', pace);
    const pool = await bootstrap();
    expect(pool.pace).toEqual({
      verdict: pace.verdict,
      headline: pace.text.headline,
      line: pace.text.line,
      statusline: pace.text.statusline,
      computed_at: pace.computed_at,
    });
    expect(pool.pace.verdict).toBe('room');
    expect(pool.accounts.map((a: { id: number; pace?: string }) => [a.id, a.pace])).toEqual([[1, 'expires 80'], [8, 'not counted']]);
  });

  it('quota_pool omits pace on a cold cache', async () => {
    const pool = await bootstrap();
    expect(pool).not.toHaveProperty('pace');
    expect(pool.accounts.every((a: Record<string, unknown>) => !('pace' in a))).toBe(true);
  });

  it('GET /auth/accounts carries the same pace and cells', async () => {
    const f = fixture();
    mockPool();
    const app = await f.app();
    try {
      const get = async () => (await app.inject({ method: 'GET', url: '/auth/accounts?engine=claude', headers: { authorization: `Bearer ${apiKey}` } })).json();
      const cold = await get();
      expect(cold).not.toHaveProperty('pace');
      writeEnginePace('claude', cachedPace());
      const warm = await get();
      expect(warm.pace).toMatchObject({ verdict: 'room', statusline: 'pool room +0.7/h' });
      expect(warm.accounts.map((a: { id: number; pace?: string }) => a.pace)).toEqual(['expires 80', 'not counted']);
    } finally {
      await app.close();
    }
  });

  it('the usage report answers with the cached statusline token', async () => {
    const f = fixture();
    vi.spyOn(AccountSwitchService.prototype, 'usageReportAccount').mockResolvedValue({ accountId: 1 } as never);
    vi.spyOn(AccountSwitchService.prototype, 'evaluate').mockResolvedValue(0);
    vi.spyOn(ClaudeUsageService.prototype, 'latest').mockResolvedValue(null);
    vi.spyOn(ClaudeUsageService.prototype, 'store').mockResolvedValue({
      id: 9, accountId: 1, fetchedAt: new Date().toISOString(), fiveHourResetsAt: null, sevenDayResetsAt: null,
    } as never);
    vi.spyOn(quotaExhaustion, 'reconcileQuotaExhaustion').mockResolvedValue(false);
    const app = await f.app();
    const report = async (body: Record<string, unknown>) =>
      (await app.inject({ method: 'POST', url: '/claude/usage/report', headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' }, payload: JSON.stringify(body) })).json();
    const window = { used_percent: 20, resets_at: new Date(Date.now() + 2 * HOUR_MS).toISOString() };
    try {
      // The standard envelope also copies the fields under `data`.
      const cold = await report({ account_id: 1, five_hour: window });
      expect(cold.status).toBe('ok');
      expect(cold).not.toHaveProperty('pace');
      const pace = cachedPace();
      writeEnginePace('claude', pace);
      const warm = await report({ account_id: 1, five_hour: window });
      expect(warm.status).toBe('ok');
      expect(warm.pace).toEqual({ statusline: pace.text.statusline, computed_at: pace.computed_at });
      // An ignored report says nothing about the pace.
      const ignored = await report({ account_id: 1 });
      expect(ignored.status).toBe('ignored');
      expect(ignored).not.toHaveProperty('pace');
    } finally {
      await app.close();
    }
  });
});

describe('quota pace on quota_get', () => {
  const quotaGet = async (poolIds: number[]) => {
    const db = createDbFake();
    const app = await buildRouteApp();
    await registerQuotaRoutes(app, { db, keyring: Keyring.fromEnv(env), env } as unknown as RouteContext);
    vi.spyOn(WatchdogsService.prototype, 'bridge').mockResolvedValue({ providerAccountId: 1, engine: 'claude' } as never);
    vi.spyOn(quotaObservation, 'quotaSnapshot').mockResolvedValue({ status: 'ok', short: null, long: null } as never);
    mockPool(poolIds);
    try {
      const r = await app.inject({
        method: 'POST',
        url: '/host/agent-sessions/0b9f0a3e-58e1-4f5e-9a55-2a8c1c9f2a10/agent-messaging/quota/get',
        headers: { 'x-agent-bridge-token': 'token', 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(r.statusCode, r.body).toBe(200);
      return r.json() as Record<string, any>;
    } finally {
      await app.close();
    }
  };

  it('adds an advisory top-level pace whenever cached, also for a single account', async () => {
    expect(await quotaGet([1])).not.toHaveProperty('pace');
    const pace = cachedPace();
    writeEnginePace('claude', pace);
    const single = await quotaGet([1]);
    expect(single.pace).toEqual({
      verdict: 'room',
      sentence: pace.text.sentence,
      confidence: pace.confidence,
      band: { floor_per_hour: pace.band!.floor_per_hour, ceiling_per_hour: pace.band!.ceiling_per_hour, demand_per_hour: 0 },
      computed_at: pace.computed_at,
    });
    expect(single).not.toHaveProperty('pool');
    const pooled = await quotaGet([1, 8]);
    expect(pooled.pace.verdict).toBe('room');
    // `recommendation` keeps its meaning; pace never says pause.
    expect(pooled.pool.recommendation.action).toBe('continue');
  });
});

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import * as schema from '../../../src/db/schema.js';
import { authCanonicalHeads, authEntries, authPayloads, grokAuthRefreshState, hosts, logs, providerAccounts, providerAccountSessions, versions } from '../../../src/db/schema.js';
import type { Database } from '../../../src/db/client.js';
import { getTestDb } from '../../helpers/test-db.js';
import { sqlOwner } from '../../helpers/test-owner.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { buildHostApiTestApp } from '../../helpers/build-host-api-app.js';
import { hashApiKey } from '../../../src/util/api-key-helpers.js';
import { createRunnerValidationService } from '../../../src/services/runner-validation.js';
import { createPooledAuthStoreService } from '../../../src/services/pooled-auth-store.js';
import { ProviderAccountsService } from '../../../src/services/provider-accounts.js';
import { AccountSwitchService } from '../../../src/services/account-switch.js';
import { liveSwitchKey } from '../../../src/services/account-policy.js';
import { recordQuotaExhaustion } from '../../../src/services/quota-exhaustion.js';
import { GROK_AUTH_SCOPE, GROK_OIDC_CLIENT_ID, GROK_OIDC_ISSUER } from '../../../src/services/grok-auth.js';
import type { RunnerClient, RunnerVerifyResult } from '../../../src/services/runner-client.js';

const handle = await getTestDb();
const owner = handle && await sqlOwner(handle.db);
describe.skipIf(!handle)('per-engine live-switching gate over the host routes (MySQL)', () => {
  const db = handle?.db as Database;
  const owned = owner?.db as typeof db;
  const keyring = testKeyring();
  const validation = createRunnerValidationService({ db: owned, keyring });
  const accounts = new ProviderAccountsService(owned, keyring);
  const switches = new AccountSwitchService(owned, keyring);
  const verified: RunnerVerifyResult = { ok: true, status: 'ok', reachable: true, definitive: true };
  const runner: RunnerClient = { isConfigured: () => true, verify: async () => verified, verifyClaude: async () => verified, verifyGrok: async () => verified };
  const store = createPooledAuthStoreService({ db: owned, keyring, runnerValidation: validation, runner });
  const env = { INSTALLATION_ID: 'live-switch-gate', ENCRYPTION_ACTIVE_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    PUBLIC_BASE_URL: 'https://fleet.test', STATIC_ROOT: '', INSECURE_GRACE_MINUTES: 60 } as Parameters<typeof buildHostApiTestApp>[0]['env'];
  const created: number[] = [];
  const grok = (who: string, expiresInMs = 7200_000) => ({
    [GROK_AUTH_SCOPE]: {
      auth_mode: 'oidc', key: `fixture-${who}-access-token-123456789`, refresh_token: `fixture-${who}-refresh-token-123456789`,
      create_time: new Date(Date.now() - 1000).toISOString(), expires_at: new Date(Date.now() + expiresInMs).toISOString(),
      oidc_issuer: GROK_OIDC_ISSUER, oidc_client_id: GROK_OIDC_CLIENT_ID, user_id: `fixture-user-${who}`, email: `${who}@example.invalid`,
    },
  });
  const enroll = async (who: string, expiresInMs?: number) =>
    (await store.storeCandidate({ engine: 'grok', auth: grok(who, expiresInMs), sourceHostId: null, requireLastRefresh: false, logAction: 'test.grok.login', enrollAccount: true })).account_id!;
  const host = async () => {
    const key = `sk-gate-${randomUUID().replaceAll('-', '')}`;
    const at = new Date().toISOString();
    const [row] = await db.insert(hosts).values({ fqdn: `gate-${randomUUID()}.test`, apiKey: key, apiKeyHash: hashApiKey(key),
      engines: 'grok,codex', secure: 1, vip: 0, createdAt: at, updatedAt: at });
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
  const cleanup = async () => {
    await db.delete(grokAuthRefreshState);
    await db.delete(schema.grokUsageSnapshots);
    await db.delete(providerAccountSessions);
    await db.delete(authCanonicalHeads);
    await db.delete(authEntries);
    await db.delete(authPayloads);
    await db.delete(providerAccounts);
    await db.delete(versions).where(eq(versions.name, liveSwitchKey('grok')));
    if (created.length) {
      await db.delete(logs).where(inArray(logs.hostId, created));
      await db.delete(hosts).where(inArray(hosts.id, created.splice(0)));
    }
    await db.delete(schema.chatgptUsageSnapshots);
    await owner!.sync();
  };
  beforeEach(cleanup);
  afterAll(async () => {
    await cleanup();
    owner!.close();
    await handle!.pool.end();
  });
  const scope = 'gate-scope-aaaaaaaaaaaa';
  const session = 'gate-session-aaaaaaaaaa';

  it('keeps a Grok launch exactly as before while the setting is stored as 0, even when it advertises a mode', async () => {
    const a = await enroll('one');
    await enroll('two');
    const runs = await host();
    await db.insert(versions).values({ name: liveSwitchKey('grok'), version: '0', updatedAt: new Date().toISOString() });
    await owner!.sync();
    const acquired = await post(runs.key, '/auth/sessions', { engine: 'grok', scope_id: scope, session_id: session, account_id: a, switch_modes: ['live'] });
    expect(acquired.status).toBe(200);
    expect(acquired.body).not.toHaveProperty('binding_generation');
    expect(acquired.body).not.toHaveProperty('account_switch');
    expect((await db.select().from(providerAccountSessions).where(eq(providerAccountSessions.id, session)))[0]?.switchModes).toBe('live');
    const refused = await post(runs.key, '/auth/sessions/switch-request', { engine: 'grok', session_id: session, account_id: 'auto' });
    expect(refused).toMatchObject({ status: 409, body: { code: 'account_switch_unsupported_engine' } });
    expect((await post(runs.key, '/auth/sessions', { engine: 'grok', scope_id: scope, session_id: session, switch_modes: ['hot'] })).status).toBe(422);
  });

  it('answers a Grok switch commit with the access-only projection, never a refresh credential', async () => {
    const a = await enroll('one');
    const b = await enroll('two');
    const runs = await host();
    await db.insert(versions).values({ name: liveSwitchKey('grok'), version: '1', updatedAt: new Date().toISOString() });
    await owner!.sync();
    const acquired = await post(runs.key, '/auth/sessions', { engine: 'grok', scope_id: scope, session_id: session, account_id: a, switch_modes: ['live'] });
    expect(acquired.status).toBe(200);
    expect(acquired.body.binding_generation).toEqual(expect.any(Number));
    const asked = await switches.requestSwitch({ hostId: runs.id, engine: 'grok', scopeId: scope, target: b, reason: 'admin' });
    expect(asked.account_switch).toMatchObject({ account_id: b, urgent: true, mode: 'live' });
    const body = { engine: 'grok', session_id: session, scope_id: scope, account_id: b, binding_generation: asked.binding_generation };
    const committed = await post(runs.key, '/auth/sessions/switch', body);
    expect(committed.status).toBe(200);
    expect(committed.body).toMatchObject({ account_id: b, binding_generation: asked.binding_generation + 1, replayed: false, verification_state: 'verified' });
    expect(committed.body.access_token_digest).toEqual(expect.any(String));
    expect(committed.raw).toContain('fixture-two-access-token');
    expect(committed.raw).not.toMatch(/refresh_token|fixture-two-refresh/);
    const again = await post(runs.key, '/auth/sessions/switch', body);
    expect(again.body).toMatchObject({ replayed: true, account_id: b });
    expect(again.raw).not.toMatch(/refresh_token|fixture-two-refresh/);
    expect((await accounts.session(runs.id, 'grok', session)).accountId).toBe(b);
  });

  it('marks the account a scope just left when a late refusal names it (SQL path), and never one the host never ran on', async () => {
    const a = await enroll('one');
    const b = await enroll('two');
    const c = await enroll('three');
    const runs = await host();
    await db.insert(versions).values({ name: liveSwitchKey('grok'), version: '1', updatedAt: new Date().toISOString() });
    await owner!.sync();
    expect((await post(runs.key, '/auth/sessions', { engine: 'grok', scope_id: scope, session_id: session, account_id: a, switch_modes: ['live'] })).status).toBe(200);
    const asked = await switches.requestSwitch({ hostId: runs.id, engine: 'grok', scopeId: scope, target: b, reason: 'admin' });
    const committed = await post(runs.key, '/auth/sessions/switch', { engine: 'grok', session_id: session, scope_id: scope, account_id: b, binding_generation: asked.binding_generation });
    expect(committed.status).toBe(200);
    const [row] = await db.select().from(providerAccountSessions).where(eq(providerAccountSessions.id, session));
    expect(row).toMatchObject({ accountId: b, previousAccountId: a });
    // The refusal of the turn that ran on A arrives after the switch (a replayed observation).
    expect(await recordQuotaExhaustion(owned, { engine: 'grok', accountId: a, hostId: runs.id, sessionId: session })).toMatchObject({ host_id: runs.id });
    // An account this host never ran on concludes nothing.
    expect(await recordQuotaExhaustion(owned, { engine: 'grok', accountId: c, hostId: runs.id, sessionId: session })).toBeNull();
    await db.delete(versions).where(eq(versions.name, `account_quota_exhausted_${a}`));
    await owner!.sync();
  });

  it('records a native adoption report with its evidence, idempotently, and refuses a binding the scope does not have', async () => {
    const a = await enroll('one');
    const runs = await host();
    const acquired = await post(runs.key, '/auth/sessions', { engine: 'grok', scope_id: scope, session_id: session, account_id: a });
    expect(acquired.status).toBe(200);
    expect(acquired.body.adoption_report).toBe(true);
    const gen = (await db.select().from(providerAccountSessions).where(eq(providerAccountSessions.id, session)))[0]!.bindingGeneration!;
    const report = { engine: 'grok', session_id: session, account_id: a, binding_generation: gen, evidence: 'principal' };
    const first = await post(runs.key, '/auth/sessions/adopted', report);
    expect(first).toMatchObject({ status: 200, body: { adopted_generation: gen, binding_generation: gen, current: true, evidence: 'principal' } });
    expect((await post(runs.key, '/auth/sessions/adopted', report)).body).toMatchObject({ adopted_generation: gen, current: true });
    // Without evidence (older drafts) it is the same report.
    expect((await post(runs.key, '/auth/sessions/adopted', { ...report, evidence: undefined })).body).toMatchObject({ adopted_generation: gen, evidence: null });
    expect((await post(runs.key, '/auth/sessions/adopted', { ...report, evidence: 'Not A Word!' })).status).toBe(422);
    expect((await post(runs.key, '/auth/sessions/adopted', { ...report, binding_generation: gen + 1 })).body).toMatchObject({ code: 'account_switch_stale' });
    const [row] = await db.select().from(providerAccountSessions).where(eq(providerAccountSessions.id, session));
    expect(row).toMatchObject({ adoptedGeneration: gen });
  });

  it('restates switch modes without an acquire, keeps a pending launch out of the scope, and withdraws a switch nobody executes', async () => {
    const a = await enroll('one');
    const b = await enroll('two');
    const runs = await host();
    await db.insert(versions).values({ name: liveSwitchKey('grok'), version: '1', updatedAt: new Date().toISOString() });
    await owner!.sync();
    const first = await post(runs.key, '/auth/sessions', { engine: 'grok', scope_id: scope, session_id: session, account_id: a, switch_modes: ['live'] });
    expect(first).toMatchObject({ status: 200, body: { modes_restate: true, adoption_report: true } });
    const sibling = 'gate-session-bbbbbbbbbb';
    const joined = await post(runs.key, '/auth/sessions', { engine: 'grok', scope_id: scope, session_id: sibling, account_id: a, switch_modes_pending: true });
    expect(joined.status).toBe(200);
    const row = async (id: string) => (await db.select().from(providerAccountSessions).where(eq(providerAccountSessions.id, id)))[0]!;
    expect((await row(sibling)).switchModes).toBe('');
    expect((await post(runs.key, '/auth/sessions', { engine: 'grok', scope_id: scope, session_id: sibling, switch_modes_pending: 'yes' })).status).toBe(422);
    // The pending launch does not block the scope while it arms.
    const asked = await switches.requestSwitch({ hostId: runs.id, engine: 'grok', scopeId: scope, target: b, reason: 'admin' });
    expect(asked.account_switch).toMatchObject({ account_id: b, mode: 'live' });
    const selected = (await db.select().from(providerAccounts).where(eq(providerAccounts.id, a)))[0]!.lastSelectedAt;
    const before = await row(sibling);
    const stated = await post(runs.key, '/auth/sessions/modes', { engine: 'grok', session_id: sibling, switch_modes: ['live', 'restart'] });
    expect(stated).toMatchObject({ status: 200, body: { session_id: sibling, switch_modes: ['live', 'restart'], scope_switch_modes: ['live'], withdrawn: false } });
    expect(await row(sibling)).toMatchObject({ switchModes: 'live,restart', accountId: a, bindingGeneration: before.bindingGeneration, expiresAt: before.expiresAt, desiredAccountId: b });
    expect((await db.select().from(providerAccounts).where(eq(providerAccounts.id, a)))[0]!.lastSelectedAt).toBe(selected);
    expect((await post(runs.key, '/auth/sessions/modes', { engine: 'grok', session_id: sibling, switch_modes: ['hot'] })).status).toBe(422);
    expect((await post(runs.key, '/auth/sessions/modes', { engine: 'grok', session_id: 'gate-session-unknownxx', switch_modes: ['live'] })).status).toBe(404);
    // Cleared: nobody in the scope can execute the pending switch any more.
    const cleared = await post(runs.key, '/auth/sessions/modes', { engine: 'grok', session_id: sibling });
    expect(cleared).toMatchObject({ status: 200, body: { switch_modes: [], scope_switch_modes: [], withdrawn: true } });
    expect(await row(session)).toMatchObject({ desiredAccountId: null, accountId: a });
    const withdrawals = (await db.select().from(logs).where(eq(logs.action, 'provider_account.switch_withdrawn'))).filter((l) => l.hostId === runs.id);
    expect(withdrawals.map((l) => JSON.parse(l.details!))).toEqual([expect.objectContaining({ withdrawn: 'scope_cannot_switch', to_account_id: b })]);
  });

  describe('launch fallback (#18)', () => {
    afterEach(() => vi.unstubAllGlobals());
    it('retries a new Grok launch on another account when the picked one\'s refresh is refused, and audits it', async () => {
      // A: verified, but its access token has expired and the provider refuses the refresh grant.
      const a = await enroll('dead', -60_000);
      const b = await enroll('alive');
      const fetchedAt = new Date().toISOString();
      const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
      await db.insert(schema.grokUsageSnapshots).values([a, b].map((id) => ({
        accountId: id, usedPercent: id === a ? 86 : 12, periodType: 'weekly',
        periodResetsAt: resetsAt, fetchedAt, checkedAt: fetchedAt,
      })));
      await owner!.sync();
      vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
        const target = String(url);
        if (target.includes('.well-known')) return new Response(JSON.stringify({ issuer: GROK_OIDC_ISSUER, token_endpoint: `${GROK_OIDC_ISSUER}/oauth2/token` }), { status: 200 });
        if (target.includes('/oauth2/token')) return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
        return new Response('{}', { status: 404 });
      }));
      const runs = await host();
      // The launch prefers A softly (as `accounts use` would); the refusal moves it to B.
      const acquired = await post(runs.key, '/auth/sessions', { engine: 'grok', scope_id: scope, session_id: session, prefer_account_id: a });
      expect(acquired.status).toBe(200);
      expect(acquired.body).toMatchObject({
        account_id: b, adoption_report: true,
        quota_advice: { grok: { status: 'ok', windows: [{ used_percent: 12, reset_at: resetsAt }], pool: { bound_account_id: b } } },
      });
      // Additive: the provider e-mail when the server knows one (Grok stores none yet), else null.
      expect(acquired.body).toHaveProperty('account_email');
      const audit = (await db.select().from(logs).where(eq(logs.action, 'provider_account.launch_fallback'))).map((r) => JSON.parse(r.details ?? '{}'));
      expect(audit).toEqual([expect.objectContaining({ account_id: a, code: 'grok_login_required', attempt: 1 })]);
      expect((await accounts.session(runs.id, 'grok', session)).accountId).toBe(b);
    });

    it('does not fall back for a launch that names its account explicitly', async () => {
      const a = await enroll('dead', -60_000);
      await enroll('alive');
      vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
        const target = String(url);
        if (target.includes('.well-known')) return new Response(JSON.stringify({ issuer: GROK_OIDC_ISSUER, token_endpoint: `${GROK_OIDC_ISSUER}/oauth2/token` }), { status: 200 });
        return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
      }));
      const runs = await host();
      const refused = await post(runs.key, '/auth/sessions', { engine: 'grok', scope_id: scope, session_id: session, account_id: a });
      expect(refused.status).not.toBe(200);
      expect((await db.select().from(logs).where(eq(logs.action, 'provider_account.launch_fallback')))).toHaveLength(0);
    });
  });
});

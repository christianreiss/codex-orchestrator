import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq, inArray, like, or } from 'drizzle-orm';
import { createHash, randomUUID } from 'node:crypto';
import * as schema from '../../../src/db/schema.js';
import {
  agentSessions,
  authCanonicalHeads,
  authEntries,
  authPayloads,
  hostAuthStates,
  hosts,
  logs,
  providerAccounts,
  providerAccountSessions,
  versions,
} from '../../../src/db/schema.js';
import type { Database } from '../../../src/db/client.js';
import { getTestDb } from '../../helpers/test-db.js';
import { sqlOwner } from '../../helpers/test-owner.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { hashApiKey } from '../../../src/util/api-key-helpers.js';
import { createRunnerValidationService } from '../../../src/services/runner-validation.js';
import { createPooledAuthStoreService } from '../../../src/services/pooled-auth-store.js';
import { setClaudeIdentityFetch } from '../../../src/services/claude-identity.js';
import {
  createAccountRefreshSpender,
  readRefreshSpendIntent,
  refreshSpendIntentKey,
  type RefreshSpendIntent,
} from '../../../src/services/account-refresh-spend.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import type { RunnerClient, RunnerRefreshResult, RunnerVerifyInput, RunnerVerifyResult } from '../../../src/services/runner-client.js';

const MINUTE = 60_000;

const handle = await getTestDb();
const owner = handle && await sqlOwner(handle.db);
describe.skipIf(!handle)('Claude/Codex refresh spend on MySQL', () => {
  const db = handle?.db as Database;
  const owned = owner?.db as typeof db;
  const keyring = testKeyring();
  const validation = createRunnerValidationService({ db: owned, keyring });
  const okProbe: RunnerVerifyResult = { ok: true, status: 'ok', reachable: true, definitive: true };
  let probe: RunnerVerifyResult;
  let probed: Record<string, unknown>[];
  let sent: Record<string, unknown>[];
  let refreshImpl: (input: RunnerVerifyInput) => Promise<RunnerRefreshResult>;
  let run = 0;
  const refreshCall = async (input: RunnerVerifyInput) => {
    sent.push(input.authJson);
    return refreshImpl(input);
  };
  const runner: RunnerClient = {
    isConfigured: () => true,
    verify: async ({ authJson }) => { probed.push(authJson); return probe; },
    verifyClaude: async ({ authJson }) => { probed.push(authJson); return probe; },
    refreshClaude: refreshCall,
    refreshCodex: refreshCall,
  };
  const store = createPooledAuthStoreService({ db: owned, keyring, runnerValidation: validation, runner });
  const spender = () => createAccountRefreshSpender({ db: owned, keyring, runner });

  const claude = (tag: string, expiresAt: number) => ({
    last_refresh: new Date(Date.now() - 120 * MINUTE).toISOString(),
    claudeAiOauth: {
      accessToken: `sk-ant-oat01-alice-${tag}-r${run}`,
      refreshToken: `sk-ant-ort01-alice-${tag}-r${run}`,
      expiresAt,
      scopes: ['user:inference', 'user:profile'],
      subscriptionType: 'max',
    },
  });
  /** A verified head whose access token expired long ago and whose check is stale. */
  const enrollClaude = async (expiredMinutes = 120) => {
    const result = await store.storeCandidate({
      engine: 'claude',
      auth: claude('base', Date.now() - expiredMinutes * MINUTE),
      sourceHostId: null,
      requireLastRefresh: false,
      logAction: 'test.enroll',
      enrollAccount: true,
      runnerVerified: true,
    });
    const accountId = result.account_id!;
    await db.update(authPayloads).set({ verificationCheckedAt: new Date(Date.now() - 3 * 86_400_000).toISOString() }).where(eq(authPayloads.accountId, accountId));
    await owner!.sync();
    return accountId;
  };
  const rotatedClaude = (input: RunnerVerifyInput, tag = 'new'): RunnerRefreshResult => {
    const oauth = input.authJson.claudeAiOauth as Record<string, unknown>;
    return {
      outcome: 'refreshed',
      consumed: true,
      reason: 'refresh token exchanged',
      updated_auth: {
        ...input.authJson,
        claudeAiOauth: { ...oauth, accessToken: `sk-ant-oat01-alice-${tag}-r${run}`, refreshToken: `sk-ant-ort01-alice-${tag}-r${run}`, expiresAt: Date.now() + 8 * 60 * MINUTE },
        last_refresh: new Date().toISOString(),
      },
    };
  };
  const head = (engine: 'claude' | 'codex', accountId: number) => validation.resolveCanonicalPayload(engine, accountId);
  const payload = async (id: number) => (await db.select().from(authPayloads).where(eq(authPayloads.id, id)))[0]!;
  const audits = async (action: string) =>
    (await db.select().from(logs).where(eq(logs.action, action))).map((row) => JSON.parse(row.details ?? '{}') as Record<string, unknown>);
  const createdHosts: number[] = [];
  const host = async () => {
    const key = `sk-spend-${randomUUID().replaceAll('-', '')}`;
    const at = new Date().toISOString();
    const [row] = await db.insert(hosts).values({ fqdn: `spend-${randomUUID()}.test`, apiKey: key, apiKeyHash: hashApiKey(key),
      engines: 'claude,codex', secure: 1, vip: 0, status: 'active', createdAt: at, updatedAt: at });
    await owner!.sync();
    createdHosts.push(Number(row.insertId));
    return { id: Number(row.insertId), apiKeyHash: hashApiKey(key) };
  };
  const agentSession = async (hostId: number, apiKeyHash: string, accountId: number, heartbeatAgoMs: number, connected: boolean) => {
    const at = new Date().toISOString();
    const id = randomUUID();
    await db.insert(agentSessions).values({
      id, hostId, providerAccountId: accountId, engine: 'claude', username: 'fixture', cwd: '/srv',
      invocationKind: 'interactive', status: 'running', hostAuthFingerprint: createHash('sha256').update(apiKeyHash).digest('hex'),
      bridgeTokenHash: 'a'.repeat(64), bridgeExpiresAt: new Date(Date.now() + 60 * MINUTE).toISOString(),
      startedAt: at, heartbeatAt: new Date(Date.now() - heartbeatAgoMs).toISOString(), createdAt: at, updatedAt: at,
    });
    await owner!.sync();
    return connected
      ? owner!.presence.attach({ connectionId: randomUUID(), hostId, username: 'fixture', scope: { topic: 'session', session_id: id, binding_generation: 1, native_instance_id: randomUUID() } })
      : null;
  };
  const setIntent = async (accountId: number, intent: Partial<RefreshSpendIntent> & Pick<RefreshSpendIntent, 'state' | 'base_payload_id'>) => {
    await db.insert(versions).values({
      name: refreshSpendIntentKey(accountId),
      version: JSON.stringify({ engine: 'claude', attempt_id: 'fixture', base_digest: '', base_generation: 0, candidate_payload_id: null, error_code: null, started_at: '', updated_at: '', ...intent }),
      updatedAt: new Date().toISOString(),
    });
    await owner!.sync();
  };

  /** The wait for a host's login is over. */
  const endRecovery = async (accountId: number) => {
    const intent = (await readRefreshSpendIntent(owned, accountId))!;
    await db.update(versions).set({ version: JSON.stringify({ ...intent, recover_until: new Date(Date.now() - 1000).toISOString() }) }).where(eq(versions.name, refreshSpendIntentKey(accountId)));
    await owner!.sync();
  };
  const hostUpload = (accountId: number) => store.storeCandidate({
    engine: 'claude',
    accountId,
    auth: { ...claude('host', Date.now() + 8 * 60 * MINUTE), last_refresh: new Date().toISOString() },
    sourceHostId: null,
    requireLastRefresh: false,
    logAction: 'test.host_upload',
  });

  const cleanup = async () => {
    await db.delete(versions).where(like(versions.name, 'account_refresh_spend:%'));
    await db.delete(providerAccountSessions);
    await db.delete(agentSessions);
    if (createdHosts.length) {
      await db.delete(hostAuthStates).where(inArray(hostAuthStates.hostId, createdHosts));
      await db.delete(hosts).where(inArray(hosts.id, createdHosts.splice(0)));
    }
    await db.delete(authCanonicalHeads);
    await db.delete(authEntries);
    await db.delete(schema.claudeUsageSnapshots);
    await db.delete(schema.chatgptUsageSnapshots);
    await db.delete(authPayloads);
    await db.delete(providerAccounts);
    await db.delete(logs).where(or(like(logs.action, 'provider_account.%'), like(logs.action, 'auth.%'), like(logs.action, 'test.%')));
    await owner!.sync();
  };
  beforeEach(async () => {
    await cleanup();
    run += 1;
    probe = okProbe;
    probed = [];
    sent = [];
    refreshImpl = async (input) => rotatedClaude(input);
    setClaudeIdentityFetch((async () =>
      new Response(JSON.stringify({ account: { uuid: 'acc-alice', email: 'alice@example.com' }, organization: { uuid: 'org-alice' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch);
  });
  afterEach(() => setClaudeIdentityFetch(null));
  afterAll(async () => {
    await cleanup();
    owner!.close();
    await handle!.pool.end();
  });

  it('refreshes an idle login once, probes the new access token free and promotes it verified', async () => {
    const accountId = await enrollClaude();
    const base = (await head('claude', accountId))!;
    const startedAt = Date.now();
    const result = await spender()('claude', accountId, { actor: 'admin:fixture', trigger: 'test' });
    expect(result).toEqual({ ok: true });
    expect(sent).toHaveLength(1);
    expect((sent[0]!.claudeAiOauth as Record<string, unknown>).refreshToken).toBe(`sk-ant-ort01-alice-base-r${run}`);
    expect(probed).toHaveLength(1);
    expect((probed[0]!.claudeAiOauth as Record<string, unknown>).accessToken).toBe(`sk-ant-oat01-alice-new-r${run}`);
    const promoted = (await head('claude', accountId))!;
    expect(promoted.id).not.toBe(base.id);
    expect(promoted.verificationState).toBe('verified');
    expect(Date.parse(promoted.verificationCheckedAt!)).toBeGreaterThanOrEqual(startedAt - 1000);
    const row = await payload(promoted.id);
    expect(Date.parse(row.accessExpiresAt!)).toBeGreaterThan(Date.now() + 7 * 60 * MINUTE);
    expect(row.sourceKind).toBe('runner');
    expect(row.parentPayloadId).toBe(base.id);
    expect(validation.validateCanonicalPayload(promoted)!.auth.claudeAiOauth).toMatchObject({ refreshToken: `sk-ant-ort01-alice-new-r${run}`, subscriptionType: 'max' });
    expect((await readRefreshSpendIntent(owned, accountId))).toMatchObject({ state: 'done', base_payload_id: base.id, candidate_payload_id: promoted.id });
    expect((await audits('provider_account.refresh_spend')).map((entry) => entry.phase)).toEqual(['started', 'promoted']);
    expect(await audits('provider_account.refresh_spend')).toContainEqual(expect.objectContaining({ actor: 'admin:fixture', trigger: 'test' }));
    // Proven now: a later call spends nothing.
    expect(await spender()('claude', accountId)).toEqual({ ok: true });
    expect(sent).toHaveLength(1);
  });

  describe('spend safety', () => {
    it('a live lease on any host blocks the spend', async () => {
      const accountId = await enrollClaude();
      const h = await host();
      await db.insert(providerAccountSessions).values({ id: randomUUID(), hostId: h.id, engine: 'claude', scopeId: 'scope', accountId,
        expiresAt: new Date(Date.now() + 4 * MINUTE).toISOString(), createdAt: new Date().toISOString() });
      await owner!.sync();
      expect(await spender()('claude', accountId)).toMatchObject({ ok: false, code: 'holder_present', reason: expect.stringContaining('lease') });
      expect(sent).toHaveLength(0);
    });

    it('a connection-owned lease blocks even past its stored expiry; an expired timed lease does not', async () => {
      const accountId = await enrollClaude();
      const h = await host();
      const past = new Date(Date.now() - 30 * MINUTE).toISOString();
      await db.insert(providerAccountSessions).values({ id: randomUUID(), hostId: h.id, engine: 'claude', scopeId: 'a', accountId, ownershipMode: 'timed', expiresAt: past, createdAt: past });
      await owner!.sync();
      const connection = randomUUID();
      await db.insert(providerAccountSessions).values({ id: connection, hostId: h.id, engine: 'claude', scopeId: 'b', accountId, ownershipMode: 'connection', expiresAt: past, createdAt: past });
      await owner!.sync();
      expect(await spender()('claude', accountId)).toMatchObject({ code: 'holder_present' });
      await db.delete(providerAccountSessions).where(eq(providerAccountSessions.id, connection));
      await owner!.sync();
      expect(await spender()('claude', accountId)).toEqual({ ok: true });
      expect(sent).toHaveLength(1);
    });

    it('a running agent session bound to the account blocks only on an online host', async () => {
      const accountId = await enrollClaude();
      const online = await host();
      const live = await agentSession(online.id, online.apiKeyHash, accountId, 10 * MINUTE, true);
      expect(await spender()('claude', accountId)).toMatchObject({ code: 'holder_present', reason: expect.stringContaining('agent session') });
      expect(sent).toHaveLength(0);
      live!.detach();
      await db.delete(agentSessions);
      await owner!.sync();
      const offline = await host();
      // Only the connection counts: a recent stored heartbeat does not make the host online.
      await agentSession(offline.id, offline.apiKeyHash, accountId, 5_000, false);
      expect(await spender()('claude', accountId)).toEqual({ ok: true });
      expect(sent).toHaveLength(1);
    });

    it('a recent fetch by a host does not hold up an account that is needed now', async () => {
      const accountId = await enrollClaude();
      const base = (await head('claude', accountId))!;
      const h = await host();
      await db.insert(hostAuthStates).values({ hostId: h.id, payloadId: base.id, seenDigest: base.sha256, seenAt: new Date(Date.now() - 2 * MINUTE).toISOString(), engine: 'claude' });
      await owner!.sync();
      expect(await spender()('claude', accountId, { demand: true })).toEqual({ ok: true });
      expect(sent).toHaveLength(1);
    });

    it('a host that fetched the head within lease TTL + grace blocks; an older fetch does not', async () => {
      const accountId = await enrollClaude();
      const base = (await head('claude', accountId))!;
      const h = await host();
      await db.insert(hostAuthStates).values({ hostId: h.id, payloadId: base.id, seenDigest: base.sha256, seenAt: new Date(Date.now() - 2 * MINUTE).toISOString(), engine: 'claude' });
      await owner!.sync();
      expect(await spender()('claude', accountId)).toMatchObject({ code: 'holder_present', reason: expect.stringContaining('fetched') });
      expect(sent).toHaveLength(0);
      await db.update(hostAuthStates).set({ seenAt: new Date(Date.now() - 60 * MINUTE).toISOString() }).where(eq(hostAuthStates.hostId, h.id));
      await owner!.sync();
      expect(await spender()('claude', accountId)).toEqual({ ok: true });
    });

    it('a just expired login is renewed at once, one that ends within the hour ahead of it; a valid one needs no spend', async () => {
      const recent = await enrollClaude(3);
      expect(await spender()('claude', recent)).toEqual({ ok: true });
      await cleanup();
      run += 1;
      sent.length = 0;
      const ending = await enrollClaude(-40);
      expect(await spender()('claude', ending)).toEqual({ ok: true });
      expect(sent).toHaveLength(1);
      await cleanup();
      run += 1;
      sent.length = 0;
      const valid = await enrollClaude(-90);
      expect(await spender()('claude', valid)).toMatchObject({ code: 'unverifiable', reason: expect.stringContaining('still valid') });
      expect(sent).toHaveLength(0);
    });

    it('never spends for Grok or Kimi, a disabled account, or a failed head', async () => {
      expect(await spender()('grok', 1)).toMatchObject({ code: 'unverifiable' });
      expect(await spender()('kimi', 1)).toMatchObject({ code: 'unverifiable' });
      const accountId = await enrollClaude();
      await db.update(providerAccounts).set({ state: 'paused' }).where(eq(providerAccounts.id, accountId));
      await owner!.sync();
      expect(await spender()('claude', accountId)).toMatchObject({ code: 'unverifiable', reason: 'account is paused' });
      await db.update(providerAccounts).set({ state: 'enabled' }).where(eq(providerAccounts.id, accountId));
      await db.update(authPayloads).set({ verificationState: 'failed' }).where(eq(authPayloads.accountId, accountId));
      await owner!.sync();
      expect(await spender()('claude', accountId)).toMatchObject({ code: 'unverifiable', reason: 'login is failed' });
      expect(sent).toHaveLength(0);
    });
  });

  it('two spenders at the same time send one refresh and both see the login proven', async () => {
    const accountId = await enrollClaude();
    refreshImpl = async (input) => { await new Promise((resolve) => setTimeout(resolve, 150)); return rotatedClaude(input); };
    const results = await Promise.all([spender()('claude', accountId), spender()('claude', accountId)]);
    expect(results).toEqual([{ ok: true }, { ok: true }]);
    expect(sent).toHaveLength(1);
  });

  it('concurrent calls on one spender share one attempt', async () => {
    const accountId = await enrollClaude();
    const spend = spender();
    const results = await Promise.all([spend('claude', accountId), spend('claude', accountId), spend('claude', accountId)]);
    expect(results).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
    expect(sent).toHaveLength(1);
  });

  describe('intent recovery', () => {
    it('an intent left refreshing becomes uncertain and its token is never sent again', async () => {
      const accountId = await enrollClaude();
      const base = (await head('claude', accountId))!;
      await setIntent(accountId, { state: 'refreshing', base_payload_id: base.id, base_digest: base.sha256 });
      expect(await spender()('claude', accountId)).toMatchObject({ ok: false, code: 'unverifiable', reason: expect.stringContaining('never sent again') });
      expect(await readRefreshSpendIntent(owned, accountId)).toMatchObject({ state: 'uncertain', error_code: 'owner_lost_after_send' });
      expect(await spender()('claude', accountId)).toMatchObject({ code: 'unverifiable' });
      expect(sent).toHaveLength(0);
      expect((await head('claude', accountId))!.verificationState).toBe('verified');
    });

    it('a fence for an older head does not block a new head', async () => {
      const accountId = await enrollClaude();
      await setIntent(accountId, { state: 'uncertain', base_payload_id: 999_999 });
      expect(await spender()('claude', accountId)).toEqual({ ok: true });
      expect(sent).toHaveLength(1);
    });

    it('an outcome-unknown runner answer fences; a provably unsent one does not', async () => {
      const accountId = await enrollClaude();
      refreshImpl = async () => ({ outcome: 'unavailable', consumed: false, reason: 'runner unreachable (ECONNREFUSED)' });
      expect(await spender()('claude', accountId)).toMatchObject({ code: 'runner_unavailable' });
      expect(await readRefreshSpendIntent(owned, accountId)).toMatchObject({ state: 'idle' });
      refreshImpl = async () => ({ outcome: 'unavailable', consumed: null, reason: 'provider token endpoint timed out' });
      expect(await spender()('claude', accountId)).toMatchObject({ code: 'runner_unavailable', reason: expect.stringContaining('never sent again') });
      expect(await readRefreshSpendIntent(owned, accountId)).toMatchObject({ state: 'uncertain', error_code: 'outcome_unknown' });
      expect(await spender()('claude', accountId)).toMatchObject({ code: 'unverifiable' });
      expect(sent).toHaveLength(2);
    });

    it('an inconclusive probe keeps the refreshed login and the next call re-probes without re-sending', async () => {
      const accountId = await enrollClaude();
      const base = (await head('claude', accountId))!;
      probe = { ok: false, status: 'fail', reachable: false, definitive: false, reason: 'runner unreachable' };
      expect(await spender()('claude', accountId)).toMatchObject({ code: 'runner_unavailable', reason: expect.stringContaining('kept') });
      const captured = (await readRefreshSpendIntent(owned, accountId))!;
      expect(captured).toMatchObject({ state: 'captured', base_payload_id: base.id });
      expect((await payload(captured.candidate_payload_id!)).verificationState).toBe('pending');
      expect((await head('claude', accountId))!.id).toBe(base.id);
      probe = okProbe;
      expect(await spender()('claude', accountId)).toEqual({ ok: true });
      expect(sent).toHaveLength(1);
      expect((await head('claude', accountId))!.id).toBe(captured.candidate_payload_id);
    });
  });

  describe('a captured login whose access token lapsed before its probe (incident 2026-12-04)', () => {
    const captureThenLapse = async () => {
      const accountId = await enrollClaude();
      const base = (await head('claude', accountId))!;
      probe = { ok: false, status: 'fail', reachable: false, definitive: false, reason: 'usage limit' };
      expect(await spender()('claude', accountId)).toMatchObject({ code: 'runner_unavailable' });
      const captured = (await readRefreshSpendIntent(owned, accountId))!;
      await db.update(authPayloads).set({ accessExpiresAt: new Date(Date.now() - MINUTE).toISOString() }).where(eq(authPayloads.id, captured.candidate_payload_id!));
      await owner!.sync();
      // The provider would refuse the lapsed access token; the server must not ask it.
      probe = { ok: false, status: 'fail', reachable: true, definitive: true, reason: 'API Error: 401 OAuth access token has expired' };
      return { accountId, base, kept: captured.candidate_payload_id! };
    };

    it('spends the captured refresh token once more instead of failing the login', async () => {
      const { accountId, base, kept } = await captureThenLapse();
      probed = [];
      refreshImpl = async (input) => { probe = okProbe; return rotatedClaude(input, 'again'); };
      expect(await spender()('claude', accountId)).toEqual({ ok: true });
      expect(sent).toHaveLength(2);
      expect((sent[1]!.claudeAiOauth as Record<string, unknown>).refreshToken).toBe(`sk-ant-ort01-alice-new-r${run}`);
      expect(probed).toHaveLength(1);
      expect((probed[0]!.claudeAiOauth as Record<string, unknown>).accessToken).toBe(`sk-ant-oat01-alice-again-r${run}`);
      const promoted = (await head('claude', accountId))!;
      expect([promoted.id === base.id, promoted.id === kept, promoted.verificationState]).toEqual([false, false, 'verified']);
      expect((await payload(kept)).supersededAt).not.toBeNull();
      expect((await payload(base.id)).verificationState).toBe('verified');
      expect(await audits('provider_account.live_check_failed')).toEqual([]);
      expect((await audits('provider_account.refresh_spend')).map((entry) => entry.phase)).toEqual(['started', 'started', 'promoted']);
    });

    it('fails the login only when the provider refuses that refresh token', async () => {
      const { accountId, base, kept } = await captureThenLapse();
      refreshImpl = async () => ({ outcome: 'invalid_grant', consumed: true, reason: 'invalid_grant', error_code: 'invalid_grant' });
      expect(await spender()('claude', accountId)).toMatchObject({ code: 'recovering' });
      expect((await payload(kept)).verificationState).toBe('failed');
      expect((await payload(base.id)).verificationState).toBe('verified');
      await endRecovery(accountId);
      expect(await spender()('claude', accountId)).toMatchObject({ code: 'login_rejected' });
      expect((await payload(base.id)).verificationState).toBe('failed');
    });

    it('a provably unsent request keeps the candidate captured for the next attempt', async () => {
      const { accountId, kept } = await captureThenLapse();
      refreshImpl = async () => ({ outcome: 'unavailable', consumed: false, reason: 'runner busy' });
      expect(await spender()('claude', accountId)).toMatchObject({ code: 'runner_unavailable' });
      expect(await readRefreshSpendIntent(owned, accountId)).toMatchObject({ state: 'captured', candidate_payload_id: kept });
      expect((await payload(kept)).verificationState).toBe('pending');
    });
  });

  it('a host upload that lands during the spend wins: rotated_elsewhere, no failed mark', async () => {
    const accountId = await enrollClaude();
    refreshImpl = async (input) => {
      await store.storeCandidate({
        engine: 'claude',
        accountId,
        auth: { ...claude('host', Date.now() + 8 * 60 * MINUTE), last_refresh: new Date().toISOString() },
        sourceHostId: null,
        requireLastRefresh: false,
        logAction: 'test.host_upload',
      });
      return rotatedClaude(input);
    };
    expect(await spender()('claude', accountId)).toMatchObject({ ok: false, code: 'rotated_elsewhere' });
    const current = (await head('claude', accountId))!;
    expect(current.verificationState).toBe('verified');
    expect(validation.validateCanonicalPayload(current)!.auth.claudeAiOauth).toMatchObject({ accessToken: `sk-ant-oat01-alice-host-r${run}` });
    expect(await readRefreshSpendIntent(owned, accountId)).toMatchObject({ state: 'superseded' });
    expect(await audits('provider_account.live_check_failed')).toEqual([expect.objectContaining({ code: 'rotated_elsewhere', account_id: accountId })]);
    expect((await db.select().from(authPayloads).where(eq(authPayloads.verificationState, 'failed')))).toHaveLength(0);
  });

  describe('a refused refresh token (operator rule 2026-12-29: repair before alarm)', () => {
    const refuse = async () => ({ outcome: 'invalid_grant' as const, consumed: true, reason: 'provider rejected the refresh token (invalid_grant)', error_code: 'invalid_grant' });

    it('waits for a host first, and marks the head failed only when none came', async () => {
      const accountId = await enrollClaude();
      const base = (await head('claude', accountId))!;
      refreshImpl = refuse;
      const context = { actor: 'system:proof', trigger: 'drain' };
      expect(await spender()('claude', accountId, context)).toMatchObject({ ok: false, code: 'recovering' });
      // A new spender is what a restarted server has: the wait survives it and nothing is sent again.
      expect(await spender()('claude', accountId, context)).toMatchObject({ code: 'recovering' });
      expect((await payload(base.id)).verificationState).toBe('verified');
      expect(await audits('provider_account.live_check_failed')).toEqual([]);
      expect((await audits('provider_account.refresh_spend')).map((entry) => entry.phase)).toEqual(['started', 'recovering']);

      await endRecovery(accountId);
      expect(await spender()('claude', accountId, context)).toMatchObject({ code: 'login_rejected' });
      const failed = await payload(base.id);
      expect(failed.verificationState).toBe('failed');
      expect(failed.verificationReason).toContain('invalid_grant');
      expect(await audits('provider_account.live_check_failed')).toEqual([
        expect.objectContaining({ engine: 'claude', account_id: accountId, code: 'login_rejected', actor: 'system:proof', trigger: 'drain', reason: expect.stringContaining('invalid_grant') }),
      ]);
      expect(await readRefreshSpendIntent(owned, accountId)).toMatchObject({ state: 'rejected' });
      expect(sent).toHaveLength(1);
    });

    it('a host that renewed the login unseen heals the account without an alarm', async () => {
      const accountId = await enrollClaude();
      refreshImpl = refuse;
      expect(await spender()('claude', accountId)).toMatchObject({ code: 'recovering' });
      await hostUpload(accountId);
      await endRecovery(accountId);
      expect(await spender()('claude', accountId)).toEqual({ ok: true });
      expect((await head('claude', accountId))!.verificationState).toBe('verified');
      expect(await audits('provider_account.live_check_failed')).toEqual([]);
      expect(sent).toHaveLength(1);
    });

    it('asks the online hosts before it sends, and sends nothing when one brings a newer login', async () => {
      const accountId = await enrollClaude();
      const base = (await head('claude', accountId))!;
      const h = await host();
      await db.insert(hostAuthStates).values({ hostId: h.id, payloadId: base.id, seenDigest: base.sha256, seenAt: new Date(Date.now() - 60 * MINUTE).toISOString(), engine: 'claude' });
      await owner!.sync();
      const attached = owner!.presence.attach({ connectionId: randomUUID(), hostId: h.id, username: 'fixture', scope: { topic: 'host' } } as never);
      const asked: unknown[] = [];
      const stop = wsPublisher.subscribe((event) => {
        if (event.type !== 'provider.login.wanted') return;
        asked.push(event.payload);
        void hostUpload(accountId);
      });
      try {
        expect(await spender()('claude', accountId)).toMatchObject({ code: 'rotated_elsewhere', reason: expect.stringContaining('nothing was sent') });
      } finally {
        stop();
        attached.detach();
      }
      expect(asked).toEqual([{ engine: 'claude', account_id: accountId, host_ids: [h.id] }]);
      expect(sent).toHaveLength(0);
      expect((await head('claude', accountId))!.verificationState).toBe('verified');
    });
  });

  it('a reused refresh token is rotated_elsewhere: audited, never marked failed', async () => {
    const accountId = await enrollClaude();
    const base = (await head('claude', accountId))!;
    refreshImpl = async () => ({ outcome: 'rotated_elsewhere', consumed: true, reason: 'provider reports the refresh token was already used', error_code: 'refresh_token_reused' });
    expect(await spender()('claude', accountId)).toMatchObject({ ok: false, code: 'rotated_elsewhere' });
    expect((await payload(base.id)).verificationState).toBe('verified');
    expect(await audits('provider_account.live_check_failed')).toEqual([expect.objectContaining({ code: 'rotated_elsewhere' })]);
    expect(await spender()('claude', accountId)).toMatchObject({ code: 'rotated_elsewhere' });
    expect(sent).toHaveLength(1);
  });

  it('a refreshed token the provider rejects at once fails both rows', async () => {
    const accountId = await enrollClaude();
    const base = (await head('claude', accountId))!;
    probe = { ok: false, status: 'fail', reachable: true, definitive: true, reason: 'authentication_error' };
    expect(await spender()('claude', accountId)).toMatchObject({ code: 'login_rejected' });
    expect((await payload(base.id)).verificationState).toBe('failed');
    const candidate = (await readRefreshSpendIntent(owned, accountId))!.candidate_payload_id!;
    expect((await payload(candidate)).verificationState).toBe('failed');
  });

  it('refreshes a Codex login the same way', async () => {
    const jwt = (claims: Record<string, unknown>) =>
      `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
    const auth = {
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: null,
      last_refresh: new Date(Date.now() - 120 * MINUTE).toISOString(),
      tokens: {
        id_token: jwt({ 'https://api.openai.com/auth': { chatgpt_user_id: 'user-fixture' } }),
        access_token: jwt({ iat: Math.floor((Date.now() - 180 * MINUTE) / 1000), exp: Math.floor((Date.now() - 120 * MINUTE) / 1000), r: run }),
        refresh_token: `rt-codex-base-${run}`,
        account_id: 'workspace-fixture',
      },
    };
    const enrolled = await store.storeCandidate({ engine: 'codex', auth, sourceHostId: null, requireLastRefresh: false, logAction: 'test.enroll', enrollAccount: true, runnerVerified: true });
    const accountId = enrolled.account_id!;
    await db.update(authPayloads).set({ verificationCheckedAt: new Date(Date.now() - 86_400_000).toISOString() }).where(eq(authPayloads.accountId, accountId));
    await owner!.sync();
    refreshImpl = async (input) => {
      const tokens = input.authJson.tokens as Record<string, unknown>;
      expect(tokens.refresh_token).toBe(`rt-codex-base-${run}`);
      return {
        outcome: 'refreshed',
        consumed: true,
        reason: 'refresh token exchanged',
        updated_auth: {
          ...input.authJson,
          tokens: { ...tokens, access_token: jwt({ iat: Math.floor(Date.now() / 1000), exp: Math.floor((Date.now() + 600 * MINUTE) / 1000), r: run }), refresh_token: `rt-codex-new-${run}` },
          last_refresh: new Date().toISOString(),
        },
      };
    };
    expect(await spender()('codex', accountId)).toEqual({ ok: true });
    const promoted = (await head('codex', accountId))!;
    expect(promoted.verificationState).toBe('verified');
    expect((validation.validateCanonicalPayload(promoted)!.auth.tokens as Record<string, unknown>).refresh_token).toBe(`rt-codex-new-${run}`);
    expect(Date.parse((await payload(promoted.id)).accessExpiresAt!)).toBeGreaterThan(Date.now() + 9 * 60 * MINUTE);
  });
});

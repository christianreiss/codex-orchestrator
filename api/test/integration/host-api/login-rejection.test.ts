import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../../src/db/client.js';
import { buildHostApiTestApp } from '../../helpers/build-host-api-app.js';
import { createDbFake } from '../../helpers/db-fake.js';
import {
  authCanonicalHeads,
  authEntries,
  authPayloads,
  claudeUsageSnapshots,
  hostAuthDigests,
  hostAuthStates,
  hosts as hostsTable,
  logs as logsTable,
  providerAccounts,
  providerAccountSessions,
  versions as versionsTable,
} from '../../../src/db/schema.js';
import { Keyring } from '../../../src/security/keyring.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { hashApiKey } from '../../../src/util/api-key-helpers.js';
import { createRunnerValidationService } from '../../../src/services/runner-validation.js';
import { ProviderAccountsService } from '../../../src/services/provider-accounts.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { isHostLoginRejection } from '../../../src/services/host-login-rejection.js';
import { assertContract } from '../../helpers/contract-schema.js';

// A Claude login that the server cannot re-verify on its own: its access token
// expired, its refresh token did not. Only a host that tried the refresh knows.
const env = {
  INSTALLATION_ID: 'inst',
  ENCRYPTION_ACTIVE_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  INSECURE_GRACE_MINUTES: 60,
  STATIC_ROOT: '',
  PUBLIC_BASE_URL: 'https://o.example',
  AUTH_RUNNER_URL: 'https://runner.example/verify',
  AUTH_RUNNER_TIMEOUT: 2,
} as unknown as Parameters<typeof buildHostApiTestApp>[0]['env'];
const apiKey = 'sk-login-rejection-host';
const keyring = Keyring.fromEnv({ ENCRYPTION_ACTIVE_KEY: env.ENCRYPTION_ACTIVE_KEY } as unknown as Parameters<typeof Keyring.fromEnv>[0]);
const stamp = '2026-11-26T13:25:00Z';

function hostRow(): Record<string, unknown> {
  return {
    id: 7, fqdn: 'mail.example', apiKey, apiKeyHash: hashApiKey(apiKey), apiKeyEnc: null, status: 'active', secure: 1,
    allowRoamingIps: 0, reverseDnsMode: null, apiCalls: 0, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    engines: 'codex,claude', vip: 0, curlInsecure: 0, browserosMcpEnabled: 0, configVersion: 0, wrapperCanary: 0, internalRole: null,
    lastRefresh: null, authDigest: null, ip4: null, ip6: null, insecureEnabledUntil: null, insecureGraceUntil: null,
    insecureWindowMinutes: null, insecureRequestedAt: null, lanePreference: null, modelOverride: null, reasoningEffortOverride: null,
    autoUpdateOverride: 0, lastCronCheck: null, claudeLastRefresh: null, claudeClientVersion: null, claudeClientVersionOverride: null,
    claudeWrapperVersion: null, claudeAuthDigest: null, claudeModelOverride: null, claudeReasoningEffortOverride: null,
    clientVersion: null, clientVersionOverride: null, wrapperVersion: null, agentsDocumentIdOverride: null,
  };
}

function payloadRow(db: ReturnType<typeof createDbFake>, id: number, accountId: number, token: string, expiresAt: number, lastRefresh = stamp) {
  const validation = createRunnerValidationService({ db: db as never, keyring });
  const source = {
    last_refresh: lastRefresh,
    claudeAiOauth: { accessToken: `sk-ant-oat01-${token}`, refreshToken: `sk-ant-ort01-${token}`, expiresAt, accountUuid: `acc-${accountId}` },
  };
  const withFallback = validation.ensureAuthsFallback(source, 'claude');
  const canonical = validation.canonicalizeAuthPayload(withFallback, validation.normalizeAuthEntries(withFallback, 'claude'), lastRefresh, 'claude');
  const encoded = JSON.stringify(canonical);
  return {
    id, accountId, lastRefresh, sha256: validation.calculateDigest(encoded), sourceHostId: null, createdAt: lastRefresh,
    body: encrypt(encoded, keyring), verificationState: 'verified', verificationCheckedAt: lastRefresh, verificationReason: null,
    engine: 'claude', generation: id, sourceKind: 'host',
  };
}

function accountRow(id: number, label: string, payloadId: number) {
  return { id, engine: 'claude', label, identityKey: `claude:acc-${id}`, mergedIntoAccountId: null, state: 'enabled', payloadId,
    generation: payloadId, lastSelectedAt: null, createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z' };
}

/** Account 1 (#934) idles on an expired access token; account 2 (#935) is fresh. */
function seed() {
  const db = createDbFake();
  const idle = payloadRow(db, 934, 1, 'private', Date.now() - 2 * 86_400_000);
  const fresh = payloadRow(db, 935, 2, 'dls', Date.now() + 6 * 3_600_000);
  db.tables.set(hostsTable, [hostRow()]);
  db.tables.set(versionsTable, []);
  db.tables.set(authPayloads, [idle, fresh]);
  db.tables.set(authEntries, []);
  db.tables.set(hostAuthDigests, []);
  db.tables.set(hostAuthStates, []);
  db.tables.set(logsTable, []);
  db.tables.set(claudeUsageSnapshots, []);
  db.tables.set(providerAccounts, [accountRow(1, 'Private', 934), accountRow(2, 'DLS', 935)]);
  db.tables.set(providerAccountSessions, []);
  db.tables.set(authCanonicalHeads, [{ engine: 'claude', payloadId: 934, generation: 934, updatedAt: stamp }]);
  return { db, idle, fresh };
}

async function app(db: ReturnType<typeof createDbFake>) {
  return buildHostApiTestApp({ db: db as unknown as Database, env, keyring });
}

const report = (digest: string, extra: Record<string, unknown> = {}) => ({ digest, last_refresh: stamp, account_uuid: 'acc-1', reason: 'refresh_rejected', ...extra });

async function retrieve(server: Awaited<ReturnType<typeof app>>, body: Record<string, unknown>) {
  const response = await server.inject({
    method: 'POST',
    url: '/auth',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    payload: JSON.stringify({ command: 'retrieve', engine: 'claude', ...body }),
  });
  return { status: response.statusCode, body: JSON.parse(response.payload) as Record<string, any> };
}

const loginRejectedLogs = (db: ReturnType<typeof createDbFake>) =>
  (db.tables.get(logsTable) ?? []).filter((row) => row.action === 'provider_account.login_rejected');

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('centrally refreshed account health', () => {
  it.each(['kimi', 'grok'] as const)('shows a proven %s login as healthy through access renewal', async (engine) => {
    const { db } = seed();
    const expires = new Date(Date.now() + 60_000).toISOString();
    db.tables.set(providerAccounts, [{ ...accountRow(1, 'Test', 934), engine }]);
    db.tables.set(authPayloads, [{
      id: 934, accountId: 1, engine, credentialKind: engine + '_oauth',
      verificationState: 'verified', verificationCheckedAt: new Date().toISOString(), accessExpiresAt: expires,
    }]);
    const rows = await new ProviderAccountsService(db as unknown as Database, keyring)
      .list(engine, { maintenance: false, decryptBodies: false });
    expect(rows[0]).toMatchObject({ login_health: 'ok', proven: true, access_expires_at: expires });
  });
});

describe('POST /auth rejected_canonical', () => {
  it('fails the exact verified head, audits it, notifies the UI and answers with the failed head', async () => {
    const { db, idle } = seed();
    const published = vi.spyOn(wsPublisher, 'publish');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('no provider or runner call expected'); }));
    const server = await app(db);
    try {
      // Before any report, the idle head is verified but its access expired days ago: not OK, not proven.
      const before = await new ProviderAccountsService(db as unknown as Database, keyring).list('claude');
      expect(before.find((a) => a.id === 1)).toMatchObject({
        verification_state: 'verified', login_health: 'unchecked', proven: false, proof_gap: 'access_expired',
        login_rejected_at: null, login_rejected_host: null, last_refresh: stamp, login_checked_at: stamp,
      });
      expect(Date.parse(before.find((a) => a.id === 1)!.access_expires_at!)).toBeLessThan(Date.now());

      const { status, body } = await retrieve(server, { account_id: 1, rejected_canonical: report(idle.sha256) });
      expect(status).toBe(200);
      assertContract('auth-retrieve.schema.json', body);
      expect(body).toMatchObject({ rejected_canonical_result: 'applied', status: 'outdated', verification_state: 'failed', account_id: 1 });
      expect(body).not.toHaveProperty('auth');
      expect(body.verification_reason).toMatch(/^Claude Code on mail\.example could not refresh this login \(rejected by the provider\) at /);

      const row = db.tables.get(authPayloads)!.find((r) => r.id === 934)!;
      expect(row).toMatchObject({ verificationState: 'failed' });
      expect(isHostLoginRejection(row.verificationReason as string)).toBe(true);
      expect(db.tables.get(authPayloads)!.find((r) => r.id === 935)).toMatchObject({ verificationState: 'verified' });

      const audit = loginRejectedLogs(db);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ hostId: 7, engine: 'claude' });
      expect(JSON.parse(audit[0]!.details as string)).toMatchObject({ account_id: 1, payload_id: 934, host_id: 7, reason: 'refresh_rejected' });
      expect(published).toHaveBeenCalledWith('accounts.updated', { account_id: 1 });
      expect(published).toHaveBeenCalledWith('auth.invalidated', { engine: 'claude', account_id: 1 });

      // The Accounts page now reads it as a login to renew; the pool counts only DLS.
      const accounts = new ProviderAccountsService(db as unknown as Database, keyring);
      const rows = await accounts.list('claude');
      expect(rows.find((a) => a.id === 1)).toMatchObject({
        verification_state: 'failed', refresh_state: 'login_required', refresh_error: 'refresh_rejected',
        login_health: 'rejected', proven: false, login_rejected_host: 'mail.example', provider_email: null,
      });
      expect(rows.find((a) => a.id === 1)!.login_rejected_at).toBe(row.verificationCheckedAt);
      // A failed head still says when its access token expired (all engines, all states).
      expect(rows.find((a) => a.id === 1)!.access_expires_at).toEqual(expect.any(String));
      expect(rows.find((a) => a.id === 2)).toMatchObject({ verification_state: 'verified' });
      expect(rows.find((a) => a.id === 2)).not.toHaveProperty('refresh_state');
      // A new launch is leased to DLS, never to the failed head.
      const lease = await accounts.acquire(7, 'claude', 'scope-after-rejection', 'session-after-rejection', 100);
      expect(lease.account.id).toBe(2);

      // A retry of the same report is idempotent.
      const again = await retrieve(server, { account_id: 1, rejected_canonical: report(idle.sha256) });
      expect(again.body.rejected_canonical_result).toBe('already_failed');
      expect(loginRejectedLogs(db)).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it('settles the report on /sync/bootstrap without a candidate', async () => {
    const { db, idle } = seed();
    const server = await app(db);
    try {
      const response = await server.inject({
        method: 'POST',
        url: '/sync/bootstrap',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        payload: JSON.stringify({ engine: 'claude', include_auth: true, include_content: false, account_id: 1, rejected_canonical: report(idle.sha256) }),
      });
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.payload).auth).toMatchObject({ rejected_canonical_result: 'applied', verification_state: 'failed' });
      expect(db.tables.get(authPayloads)!.find((r) => r.id === 934)).toMatchObject({ verificationState: 'failed' });
    } finally {
      await server.close();
    }
  });

  it('ignores a report whose digest is no longer the account head', async () => {
    const { db, idle } = seed();
    // Another host won the refresh race and its upload became the head.
    const winner = payloadRow(db, 936, 1, 'winner', Date.now() + 8 * 3_600_000, '2026-11-28T16:17:00Z');
    db.tables.get(authPayloads)!.push(winner);
    db.tables.get(providerAccounts)![0]!.payloadId = 936;
    const server = await app(db);
    try {
      const { body } = await retrieve(server, { account_id: 1, rejected_canonical: report(idle.sha256) });
      expect(body).toMatchObject({ rejected_canonical_result: 'stale', verification_state: 'verified' });
      expect(db.tables.get(authPayloads)!.every((r) => r.verificationState === 'verified')).toBe(true);
      const unknown = await retrieve(server, { rejected_canonical: report('f'.repeat(64)) });
      expect(unknown.body.rejected_canonical_result).toBe('stale');
      expect(loginRejectedLogs(db)).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it('declines a head the refresh was not due for, or one of another Claude account', async () => {
    const { db, fresh, idle } = seed();
    const server = await app(db);
    try {
      // DLS's access token is still live: Claude Code would not have refreshed it.
      const live = await retrieve(server, { account_id: 2, rejected_canonical: report(fresh.sha256, { account_uuid: 'acc-2' }) });
      expect(live.body.rejected_canonical_result).toBe('declined');
      const other = await retrieve(server, { account_id: 1, rejected_canonical: report(idle.sha256, { account_uuid: 'acc-someone-else' }) });
      expect(other.body.rejected_canonical_result).toBe('declined');
      expect(db.tables.get(authPayloads)!.every((r) => r.verificationState === 'verified')).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('validates the field strictly', async () => {
    const { db, idle } = seed();
    const server = await app(db);
    try {
      for (const bad of [
        'not-an-object',
        { digest: 'ABC', reason: 'refresh_rejected' },
        { digest: idle.sha256, reason: 'logout' },
        { digest: idle.sha256, reason: 'refresh_rejected', last_refresh: 'yesterday' },
        { digest: idle.sha256, reason: 'refresh_rejected', account_uuid: '' },
      ]) {
        const { status, body } = await retrieve(server, { rejected_canonical: bad });
        expect(status, JSON.stringify(bad)).toBe(422);
        expect(body).toMatchObject({ code: 'validation_failed' });
      }
      const codex = await server.inject({
        method: 'POST',
        url: '/auth',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        payload: JSON.stringify({ command: 'retrieve', engine: 'codex', rejected_canonical: report(idle.sha256) }),
      });
      // The host runs Codex too, so this is the field's own refusal, not an engine gate.
      expect(codex.statusCode, codex.payload).toBe(422);
      expect(JSON.parse(codex.payload)).toMatchObject({ code: 'validation_failed' });
      expect(db.tables.get(authPayloads)!.every((r) => r.verificationState === 'verified')).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('lets a new login of the same account repair the failed head', async () => {
    const { db, idle } = seed();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ status: 'ok', reachable: true }), { status: 200 })));
    const server = await app(db);
    try {
      expect((await retrieve(server, { account_id: 1, rejected_canonical: report(idle.sha256) })).body.rejected_canonical_result).toBe('applied');
      const store = await server.inject({
        method: 'POST',
        url: '/auth',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        payload: JSON.stringify({
          command: 'store',
          engine: 'claude',
          account_id: 1,
          auth: {
            last_refresh: '2026-11-28T17:00:00Z',
            claudeAiOauth: { accessToken: 'sk-ant-oat01-relogin', refreshToken: 'sk-ant-ort01-relogin', expiresAt: Date.now() + 8 * 3_600_000, accountUuid: 'acc-1' },
          },
        }),
      });
      expect(store.statusCode, store.payload).toBe(200);
      expect(JSON.parse(store.payload)).toMatchObject({ status: 'updated', verification_state: 'verified', account_id: 1 });
      const account = db.tables.get(providerAccounts)!.find((a) => a.id === 1)!;
      expect(account.payloadId).not.toBe(934);
      const head = db.tables.get(authPayloads)!.find((r) => r.id === account.payloadId)!;
      expect(head).toMatchObject({ verificationState: 'verified', accountId: 1 });
      const rows = await new ProviderAccountsService(db as unknown as Database, keyring).list('claude');
      expect(rows.find((a) => a.id === 1)).toMatchObject({ verification_state: 'verified', login_health: 'ok', login_rejected_host: null });
      expect(rows.find((a) => a.id === 1)).not.toHaveProperty('refresh_state');
    } finally {
      await server.close();
    }
  });
});

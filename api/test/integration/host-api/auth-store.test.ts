import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../../src/db/client.js';
import { buildHostApiTestApp } from '../../helpers/build-host-api-app.js';
import { createDbFake, asDatabase } from '../../helpers/db-fake.js';
import {
  authCanonicalHeads,
  authEntries,
  authPayloads,
  chatgptUsageSnapshots,
  grokUsageSnapshots,
  providerAccounts,
  providerAccountSessions,
  hostAuthDigests,
  hostAuthStates,
  hosts as hostsTable,
  installTokens,
  logs as logsTable,
  versions as versionsTable,
} from '../../../src/db/schema.js';
import { Keyring } from '../../../src/security/keyring.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { hashApiKey } from '../../../src/util/api-key-helpers.js';
import { createRunnerValidationService } from '../../../src/services/runner-validation.js';
import { assertContract, compileContract } from '../../helpers/contract-schema.js';
import { ProviderAccountsService } from '../../../src/services/provider-accounts.js';
import { GROK_AUTH_SCOPE } from '../../../src/services/grok-auth.js';

const baseEnv = {
  INSTALLATION_ID: 'inst',
  ENCRYPTION_ACTIVE_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  INSECURE_GRACE_MINUTES: 60,
  STATIC_ROOT: '',
  PUBLIC_BASE_URL: 'https://o.example',
} as unknown as Parameters<typeof buildHostApiTestApp>[0]['env'];

function makeKeyring(): Keyring {
  return Keyring.fromEnv({
    ENCRYPTION_ACTIVE_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  } as unknown as Parameters<typeof Keyring.fromEnv>[0]);
}

function hostRow(apiKey: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 1,
    fqdn: 'host.example',
    apiKey,
    apiKeyHash: hashApiKey(apiKey),
    apiKeyEnc: null,
    status: 'active',
    secure: 1,
    allowRoamingIps: 0,
    reverseDnsMode: null,
    apiCalls: 0,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    engines: 'codex,claude',
    vip: 0,
    curlInsecure: 0,
    browserosMcpEnabled: 0, browserAccess: 1,
    configVersion: 0,
    wrapperCanary: 0, internalRole: null,
    lastRefresh: null,
    authDigest: null,
    ip4: null,
    ip6: null,
    insecureEnabledUntil: null,
    insecureGraceUntil: null,
    insecureWindowMinutes: null,
    insecureRequestedAt: null,
    lanePreference: null,
    modelOverride: null,
    reasoningEffortOverride: null,
    autoUpdateOverride: 0,
    lastCronCheck: null,
    claudeLastRefresh: null,
    claudeClientVersion: null,
    claudeClientVersionOverride: null,
    claudeWrapperVersion: null,
    claudeAuthDigest: null,
    claudeModelOverride: null,
    claudeReasoningEffortOverride: null,
    clientVersion: null,
    clientVersionOverride: null,
    wrapperVersion: null,
    agentsDocumentIdOverride: null,
    ...overrides,
  };
}

function seedDb(apiKey: string) {
  const db = createDbFake();
  db.tables.set(hostsTable, [hostRow(apiKey)]);
  db.tables.set(versionsTable, []);
  db.tables.set(authPayloads, []);
  db.tables.set(authEntries, []);
  db.tables.set(hostAuthDigests, []);
  db.tables.set(hostAuthStates, []);
  db.tables.set(logsTable, []);
  db.tables.set(chatgptUsageSnapshots, []);
  return db;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('POST /auth command=store', () => {
  it('accepts a valid candidate while an insecure host retrieve window is fully closed', async () => {
    const apiKey = 'sk-store-insecure-closed';
    const db = seedDb(apiKey);
    db.tables.set(hostsTable, [
      hostRow(apiKey, {
        secure: 0,
        insecureEnabledUntil: new Date(Date.now() - 120_000),
        insecureGraceUntil: new Date(Date.now() - 60_000),
      }),
    ]);
    const envWithRunner = {
      ...(baseEnv as Record<string, unknown>),
      AUTH_RUNNER_URL: 'https://runner.example/verify',
      AUTH_RUNNER_TIMEOUT: 2,
    } as typeof baseEnv;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ status: 'ok', reachable: true }), { status: 200 })),
    );
    const app = await buildHostApiTestApp({
      db: asDatabase(db),
      env: envWithRunner,
      keyring: makeKeyring(),
    });

    const r = await app.inject({
      method: 'POST',
      url: '/auth',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        command: 'store',
        engine: 'codex',
        auth: {
          last_refresh: '2026-06-13T06:00:00Z',
          tokens: {
            access_token: 'sk-openai-valid-closed-window-token',
            refresh_token: 'refresh-valid-closed-window-token',
          },
        },
      }),
    });

    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload);
    assertContract('auth-store.schema.json', body);
    expect(body).toMatchObject({ status: 'updated', engine: 'codex' });
    expect(db.tables.get(authPayloads)).toHaveLength(1);
    await app.close();
  });

  it('rejects payloads with no usable auth tokens', async () => {
    const apiKey = 'sk-store-poem';
    const db = seedDb(apiKey);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env: baseEnv, keyring: makeKeyring() });

    const r = await app.inject({
      method: 'POST',
      url: '/auth',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        command: 'store',
        engine: 'claude',
        auth: {
          last_refresh: '2026-06-13T06:00:00Z',
          poem: 'roses are red',
        },
      }),
    });

    expect(r.statusCode).toBe(422);
    expect(JSON.parse(r.payload)).toMatchObject({
      status: 'error',
      code: 'validation_failed',
      message: 'payload contains no usable auth tokens',
    });
    expect(db.tables.get(authPayloads)!).toHaveLength(0);
    await app.close();
  });

  it('returns 422 when the runner definitively rejects Claude credentials', async () => {
    const apiKey = 'sk-store-runner-fail';
    const db = seedDb(apiKey);
    const env = {
      ...baseEnv,
      AUTH_RUNNER_URL: 'https://runner.example/verify',
      AUTH_RUNNER_TIMEOUT: 2,
    } as typeof baseEnv;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ status: 'fail', definitive: true, reason: 'bad credentials' }), {
            status: 200,
          }),
      ),
    );
    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });

    const r = await app.inject({
      method: 'POST',
      url: '/auth',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        command: 'store',
        engine: 'claude',
        auth: {
          last_refresh: '2026-06-13T06:00:00Z',
          claudeAiOauth: { accessToken: 'sk-ant-oat01-bad-token', refreshToken: 'r' },
        },
      }),
    });

    expect(r.statusCode).toBe(422);
    expect(JSON.parse(r.payload)).toMatchObject({
      status: 'error',
      code: 'validation_failed',
      message: 'auth candidate failed live verification: bad credentials',
    });
    expect(db.tables.get(authPayloads)!).toHaveLength(0);
    await app.close();
  });

  it('returns 503 when the runner is unreachable (no credential verdict)', async () => {
    const apiKey = 'sk-store-runner-down';
    const db = seedDb(apiKey);
    const env = {
      ...baseEnv,
      AUTH_RUNNER_URL: 'https://runner.example/verify',
      AUTH_RUNNER_TIMEOUT: 2,
    } as typeof baseEnv;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('connect ECONNREFUSED');
      }),
    );
    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });

    const r = await app.inject({
      method: 'POST',
      url: '/auth',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        command: 'store',
        engine: 'claude',
        auth: {
          last_refresh: '2026-06-13T06:00:00Z',
          claudeAiOauth: { accessToken: 'sk-ant-oat01-fresh-token', refreshToken: 'r' },
        },
      }),
    });

    expect(r.statusCode).toBe(503);
    expect(JSON.parse(r.payload)).toMatchObject({
      status: 'error',
      code: 'runner_unreachable',
      message: 'Auth runner unavailable; canonical store is gated',
    });
    expect(db.tables.get(authPayloads)!).toHaveLength(0);
    await app.close();
  });
});

describe('DELETE /auth uninstall scope', () => {
  it.each(['codex', 'claude', 'grok', 'kimi'])('removes installer ciphertext on last-engine %s uninstall', async engine => {
    const apiKey = `sk-last-${engine}`; const db = seedDb(apiKey);
    db.tables.set(hostsTable, [hostRow(apiKey, { engines: engine })]);
    db.tables.set(installTokens, [{ id: 1, hostId: 1, engine, tokenEnc: 'encrypted-token', apiKeyEnc: 'encrypted-key' }]);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env: baseEnv, keyring: makeKeyring() });
    try {
      expect((await app.inject({ method: 'DELETE', url: `/auth?force=1&engine=${engine}`, headers: { authorization: `Bearer ${apiKey}` } })).statusCode).toBe(200);
      expect(db.tables.get(hostsTable)).toEqual([]);
      expect(db.tables.get(installTokens)).toEqual([]);
    } finally { await app.close(); }
  });

  it('removes only an explicitly requested engine from a dual-engine host', async () => {
    const apiKey = 'sk-delete-claude-only';
    const db = seedDb(apiKey);
    db.tables.set(hostsTable, [
      hostRow(apiKey, {
        engines: 'codex,claude',
        authDigest: 'codex-digest',
        lastRefresh: '2026-07-17T08:00:00Z',
        claudeAuthDigest: 'claude-digest',
        claudeLastRefresh: '2026-07-17T09:00:00Z',
        claudeClientVersionOverride: '9.9.9',
        claudeModelOverride: 'claude-test',
        claudeReasoningEffortOverride: 'high',
        modelOverride: 'codex-test',
      }),
    ]);
    db.tables.set(installTokens, [
      { id: 7, hostId: 1, engine: 'claude', token: 'pending-claude-installer' },
      { id: 8, hostId: 1, engine: 'codex', token: 'pending-codex-installer' },
    ]);
    db.tables.set(hostAuthDigests, [
      { id: 1, hostId: 1, engine: 'codex', digest: 'codex-digest' },
      { id: 2, hostId: 1, engine: 'claude', digest: 'claude-digest' },
    ]);
    db.tables.set(hostAuthStates, [
      { hostId: 1, engine: 'codex', payloadId: 10, digest: 'codex-digest' },
      { hostId: 1, engine: 'claude', payloadId: 11, digest: 'claude-digest' },
    ]);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env: baseEnv, keyring: makeKeyring() });

    const r = await app.inject({
      method: 'DELETE',
      url: '/auth?force=1&engine=claude',
      headers: { authorization: `Bearer ${apiKey}` },
    });

    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.payload)).toMatchObject({
      deleted_engine: 'claude',
      remaining_engines: ['codex'],
    });
    expect(db.tables.get(hostsTable)).toHaveLength(1);
    expect(db.tables.get(hostsTable)![0]).toMatchObject({
      engines: 'codex',
      authDigest: 'codex-digest',
      claudeAuthDigest: null,
      claudeLastRefresh: null,
      claudeClientVersionOverride: null,
      claudeModelOverride: null,
      claudeReasoningEffortOverride: null,
      modelOverride: 'codex-test',
    });
    expect(db.tables.get(installTokens)).toEqual([
      expect.objectContaining({ engine: 'codex', token: 'pending-codex-installer' }),
    ]);
    expect(db.tables.get(hostAuthDigests)).toEqual([
      expect.objectContaining({ engine: 'codex', digest: 'codex-digest' }),
    ]);
    expect(db.tables.get(hostAuthStates)).toEqual([
      expect.objectContaining({ engine: 'codex', digest: 'codex-digest' }),
    ]);
    expect(db.tables.get(logsTable)?.some((row) => row.action === 'host.engine.delete')).toBe(true);
    await app.close();
  });

  it('clears Codex-only policy while preserving Claude state on a Codex uninstall', async () => {
    const apiKey = 'sk-delete-codex-only';
    const db = seedDb(apiKey);
    db.tables.set(hostsTable, [
      hostRow(apiKey, {
        engines: 'codex,claude',
        authDigest: 'codex-digest',
        lastRefresh: '2026-07-17T08:00:00Z',
        clientVersionOverride: '9.9.9',
        lanePreference: 'spark',
        modelOverride: 'codex-test',
        reasoningEffortOverride: 'high',
        claudeAuthDigest: 'claude-digest',
        claudeLastRefresh: '2026-07-17T09:00:00Z',
        claudeModelOverride: 'claude-test',
      }),
    ]);
    db.tables.set(installTokens, [{ id: 8, hostId: 1, engine: 'codex', token: 'pending-codex-installer' }]);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env: baseEnv, keyring: makeKeyring() });

    const r = await app.inject({
      method: 'DELETE',
      url: '/auth?force=1&engine=codex',
      headers: { authorization: `Bearer ${apiKey}` },
    });

    expect(r.statusCode).toBe(200);
    expect(db.tables.get(hostsTable)![0]).toMatchObject({
      engines: 'claude',
      authDigest: null,
      lastRefresh: null,
      clientVersionOverride: null,
      lanePreference: null,
      modelOverride: null,
      reasoningEffortOverride: null,
      claudeAuthDigest: 'claude-digest',
      claudeModelOverride: 'claude-test',
    });
    expect(db.tables.get(installTokens)).toHaveLength(0);
    await app.close();
  });

  it('deletes a single-engine host when its last engine is uninstalled and answers 200', async () => {
    const apiKey = 'sk-delete-last-engine';
    const db = seedDb(apiKey);
    db.tables.set(hostsTable, [hostRow(apiKey, { engines: 'claude', claudeAuthDigest: 'claude-digest' })]);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env: baseEnv, keyring: makeKeyring() });

    const r = await app.inject({
      method: 'DELETE',
      url: '/auth?force=1&engine=claude',
      headers: { authorization: `Bearer ${apiKey}` },
    });

    expect(r.statusCode, r.payload).toBe(200);
    expect(JSON.parse(r.payload)).toMatchObject({ deleted: 'host.example' });
    expect(db.tables.get(hostsTable)).toHaveLength(0);
    await app.close();
  });

  it('retains legacy whole-host deletion and writes an FK-independent audit row', async () => {
    const apiKey = 'sk-delete-whole-host';
    const db = seedDb(apiKey);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env: baseEnv, keyring: makeKeyring() });

    const r = await app.inject({
      method: 'DELETE',
      url: '/auth?force=1',
      headers: { authorization: `Bearer ${apiKey}` },
    });

    expect(r.statusCode).toBe(200);
    expect(db.tables.get(hostsTable)).toHaveLength(0);
    expect(db.tables.get(logsTable)?.find((row) => row.action === 'host.delete')).toMatchObject({
      hostId: null,
    });
    await app.close();
  });
});

describe('POST /auth command=retrieve quota lane shaping', () => {
  it('keeps a same/newer local generation visible as drift until its store succeeds', async () => {
    const apiKey = 'sk-retrieve-upload-required-drift';
    const db = seedDb(apiKey);
    const keyring = makeKeyring();
    const validation = createRunnerValidationService({ db: db as never, keyring, tokenMinLength: 8 });
    const canonicalStamp = '2026-07-17T08:00:00Z';
    const canonicalSource = {
      last_refresh: canonicalStamp,
      tokens: { access_token: 'sk-openai-canonical-valid-token' },
    };
    const withFallback = validation.ensureAuthsFallback(canonicalSource, 'codex');
    const canonical = validation.canonicalizeAuthPayload(
      withFallback,
      validation.normalizeAuthEntries(withFallback, 'codex'),
      canonicalStamp,
'codex',
);
    const encoded = JSON.stringify(canonical);
    const canonicalDigest = validation.calculateDigest(encoded);
    db.tables.set(authPayloads, [
      {
        id: 41,
        lastRefresh: canonicalStamp,
        sha256: canonicalDigest,
        sourceHostId: null,
        createdAt: canonicalStamp,
        body: encrypt(encoded, keyring),
        verificationState: 'verified',
        verificationCheckedAt: canonicalStamp,
        verificationReason: null,
        engine: 'codex',
        accountId: null,
        generation: 1,
      },
    ]);
    db.tables.set(authCanonicalHeads, [
      { engine: 'codex', payloadId: 41, generation: 1, updatedAt: canonicalStamp },
    ]);
    const envWithRunner = {
      ...baseEnv,
      AUTH_RUNNER_URL: 'https://runner.example/verify',
      AUTH_RUNNER_TIMEOUT: 2,
    } as typeof baseEnv;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('runner unavailable');
      }),
    );
    const app = await buildHostApiTestApp({ db: asDatabase(db), env: envWithRunner, keyring });
    const localStamp = '2026-07-17T09:00:00Z';
    const localDigest = 'b'.repeat(64);

    const retrieve = await app.inject({
      method: 'POST',
      url: '/auth',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        command: 'retrieve',
        engine: 'codex',
        last_refresh: localStamp,
        digest: localDigest,
      }),
    });
    expect(retrieve.statusCode).toBe(200);
    expect(JSON.parse(retrieve.payload)).toMatchObject({ status: 'upload_required', action: 'store' });
    expect(db.tables.get(hostsTable)![0]).toMatchObject({
      lastRefresh: localStamp,
      authDigest: localDigest,
    });
    expect(db.tables.get(hostAuthStates)).toHaveLength(0);

    const store = await app.inject({
      method: 'POST',
      url: '/auth',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        command: 'store',
        engine: 'codex',
        auth: {
          last_refresh: localStamp,
          tokens: { access_token: 'sk-openai-local-valid-token' },
        },
      }),
    });
    expect(store.statusCode).toBe(503);
    expect(db.tables.get(hostsTable)![0]).toMatchObject({
      lastRefresh: localStamp,
      authDigest: localDigest,
    });
    expect(db.tables.get(authPayloads)).toHaveLength(1);
    await app.close();
  });

  it.each(['codex', 'claude'])('preserves all three engines in the %s retrieve host metadata', async (engine) => {
    const apiKey = 'sk-retrieve-engine-host-metadata';
    const db = seedDb(apiKey);
    db.tables.set(hostsTable, [hostRow(apiKey, {
      engines: 'codex,claude,grok,kimi',
      lastRefresh: '2026-09-29T10:00:00Z',
      clientVersion: '0.153.4',
      wrapperVersion: '0.9.10',
      claudeLastRefresh: '2026-09-30T11:00:00Z',
      claudeClientVersion: '2.1.89',
      claudeWrapperVersion: '0.9.9',
      grokLastRefresh: '2026-10-01T12:00:00Z',
      kimiLastRefresh: '2026-10-01T12:00:00Z',
      grokClientVersion: '1.0.46',
      kimiClientVersion: '1.0.46',
      grokClientVersionOverride: '1.0.46',
      kimiClientVersionOverride: '1.0.46',
      grokWrapperVersion: '0.9.11',
      kimiWrapperVersion: '0.9.11',
      grokAuthDigest: 'grok-canonical-digest',
      kimiAuthDigest: 'kimi-canonical-digest',
      grokModelOverride: 'grok-4.5',
      kimiModelOverride: 'kimi-4.5',
      grokReasoningEffortOverride: 'medium',
      kimiReasoningEffortOverride: 'medium',
    })]);
    const app = await buildHostApiTestApp({ db: db as unknown as Database, env: baseEnv, keyring: makeKeyring() });
    try {
      const r = await app.inject({
        method: 'POST',
        url: '/auth',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        payload: JSON.stringify({ command: 'retrieve', engine }),
      });
      expect(r.statusCode).toBe(200);
      const body = JSON.parse(r.payload);
      assertContract('auth-retrieve.schema.json', body);
      expect(body.host).toMatchObject({
        engines_list: ['codex', 'claude', 'grok', 'kimi'],
        last_refresh: '2026-09-29T10:00:00Z',
        client_version: '0.153.4',
        wrapper_version: '0.9.10',
        claude_last_refresh: '2026-09-30T11:00:00Z',
        claude_client_version: '2.1.89',
        claude_wrapper_version: '0.9.9',
        grok_last_refresh: '2026-10-01T12:00:00Z',
        grok_client_version: '1.0.46',
        grok_client_version_override: '1.0.46',
        grok_wrapper_version: '0.9.11',
        grok_auth_digest: 'grok-canonical-digest',
        grok_model_override: 'grok-4.5',
        grok_reasoning_effort_override: 'medium',
      });
    } finally {
      await app.close();
    }
  });

  it('reports unavailable telemetry when no snapshot exists', async () => {
    const apiKey = 'sk-retrieve-no-quota';
    const db = seedDb(apiKey);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env: baseEnv, keyring: makeKeyring() });
    const r = await app.inject({
      method: 'POST',
      url: '/auth',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ command: 'retrieve', engine: 'codex' }),
    });
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload);
    assertContract('auth-retrieve.schema.json', body);
    expect(body.host).toMatchObject({
      grok_last_refresh: null,
      grok_client_version: null,
      grok_client_version_override: null,
      grok_wrapper_version: null,
      grok_auth_digest: null,
      grok_model_override: null,
      grok_reasoning_effort_override: null,
    });
    expect(body.chatgpt).toMatchObject({
      status: 'unavailable',
      active_quota_lane: 'normal',
    });
    await app.close();
  });

  it('serves codex usage only as chatgpt, also to date-style shell wrappers', async () => {
    // The chatgpt_usage alias for date-versioned shell wrappers was retired
    // with the rest of that generation's compatibility bundle.
    const apiKey = 'sk-retrieve-legacy-usage-alias';
    const db = seedDb(apiKey);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env: baseEnv, keyring: makeKeyring() });
    try {
      const retrieve = (wrapperVersion: string) =>
        app.inject({
          method: 'POST',
          url: '/auth',
          headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
          payload: JSON.stringify({ command: 'retrieve', engine: 'codex', wrapper_version: wrapperVersion }),
        });
      const legacy = await retrieve('2026.01.13-03');
      expect(legacy.statusCode).toBe(200);
      const legacyBody = JSON.parse(legacy.payload);
      assertContract('auth-retrieve.schema.json', legacyBody);
      expect(legacyBody.data.chatgpt).toMatchObject({ status: 'unavailable', active_quota_lane: 'normal' });
      expect(legacyBody.data).not.toHaveProperty('chatgpt_usage');

      const modern = JSON.parse((await retrieve('0.9.82')).payload);
      expect(modern.chatgpt).toBeDefined();
      expect(modern).not.toHaveProperty('chatgpt_usage');
    } finally {
      await app.close();
    }
  });

  it('reports unavailable telemetry when the snapshot read fails', async () => {
    const apiKey = 'sk-retrieve-quota-read-fail';
    const db = seedDb(apiKey);
    const originalSelect = db.select.bind(db);
    db.select = ((fields?: unknown) => {
      const query = originalSelect(fields) as { from(table: unknown): unknown };
      return {
        from(table: unknown) {
          if (table === chatgptUsageSnapshots) throw new Error('snapshot read failed');
          return query.from(table);
        },
      };
    }) as typeof db.select;
    const app = await buildHostApiTestApp({ db: asDatabase(db), env: baseEnv, keyring: makeKeyring() });
    const r = await app.inject({
      method: 'POST',
      url: '/auth',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ command: 'retrieve', engine: 'codex' }),
    });
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.payload).chatgpt).toMatchObject({
      status: 'unavailable',
      active_quota_lane: 'normal',
    });
    await app.close();
  });

  it('reports a stale stored Spark preference as the normal quota lane (lane retired)', async () => {
    const apiKey = 'sk-retrieve-spark-lane';
    const db = seedDb(apiKey);
    db.tables.set(hostsTable, [hostRow(apiKey, { lanePreference: 'spark' })]);
    db.tables.set(chatgptUsageSnapshots, [
      {
        id: 1,
        hostId: null,
        status: 'ok',
        planType: 'pro',
        rateAllowed: 1,
        rateLimitReached: 0,
        primaryUsedPercent: 10,
        primaryLimitSeconds: 18_000,
        primaryResetAfterSeconds: 9_000,
        sparkRateAllowed: 1,
        sparkRateLimitReached: 0,
        sparkPrimaryUsedPercent: 20,
        sparkPrimaryLimitSeconds: 18_000,
        sparkPrimaryResetAfterSeconds: 8_000,
        fetchedAt: '2026-07-15T12:00:00Z',
        nextEligibleAt: '2026-07-15T12:05:00Z',
        createdAt: '2026-07-15T12:00:00Z',
      },
    ]);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env: baseEnv, keyring: makeKeyring() });

    const r = await app.inject({
      method: 'POST',
      url: '/auth',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ command: 'retrieve', engine: 'codex' }),
    });

    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.payload).chatgpt.active_quota_lane).toBe('normal');
    await app.close();
  });

  it('keeps the retrieve contract when the fallback reports failed-canonical credential identity', async () => {
    const apiKey = 'sk-retrieve-failed-canonical-identity';
    const db = seedDb(apiKey);
    const keyring = makeKeyring();
    const validation = createRunnerValidationService({ db: db as never, keyring });
    const stamp = '2026-07-10T09:00:00Z';
    const source = {
      last_refresh: stamp,
      claudeAiOauth: {
        accessToken: 'sk-ant-oat01-failed-head-access-token',
        refreshToken: 'failed-head-refresh-token',
      },
    };
    const withFallback = validation.ensureAuthsFallback(source, 'claude');
    const canonical = validation.canonicalizeAuthPayload(
      withFallback,
      validation.normalizeAuthEntries(withFallback, 'claude'),
      stamp,
'claude',
);
    const encoded = JSON.stringify(canonical);
    db.tables.set(authPayloads, [
      {
        id: 40,
        lastRefresh: stamp,
        sha256: validation.calculateDigest(encoded),
        sourceHostId: null,
        createdAt: stamp,
        body: encrypt(encoded, keyring),
        verificationState: 'failed',
        verificationCheckedAt: stamp,
        verificationReason: 'provider rejected token',
        engine: 'claude',
        accountId: null,
        generation: 4,
      },
    ]);
    db.tables.set(authCanonicalHeads, [
      { engine: 'claude', payloadId: 40, generation: 4, updatedAt: stamp },
    ]);
    const envWithRunner = {
      ...(baseEnv as Record<string, unknown>),
      AUTH_RUNNER_URL: 'https://runner.example/verify',
      AUTH_RUNNER_TIMEOUT: 2,
    } as typeof baseEnv;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('connect ECONNREFUSED');
      }),
    );
    const app = await buildHostApiTestApp({ db: asDatabase(db), env: envWithRunner, keyring });

    const r = await app.inject({
      method: 'POST',
      url: '/sync/bootstrap',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        engine: 'claude',
        include_auth: true,
        auth_candidate: {
          claudeAiOauth: {
            accessToken: 'sk-ant-oat01-distinct-local-access-token',
            refreshToken: 'distinct-local-refresh-token',
          },
        },
      }),
    });

    expect(r.statusCode).toBe(200);
    const auth = JSON.parse(r.payload).auth;
    expect(auth.candidate_matches_failed_canonical).toBe(false);
    // Bootstrap nests the /auth retrieve body under `auth`; re-apply the
    // envelope the standalone route adds so the same contract judges it.
    assertContract('auth-retrieve.schema.json', { status: auth.status, data: auth });
    await app.close();
  });
});


describe('Grok metadata-only probes', () => {
  // Grok follows the latest release, so a cold release cache may ask the npm registry; only provider calls are forbidden.
  const providerCalls = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.filter(([url]) => !String(url).includes('registry.npmjs.org'));

  it('reports missing account metadata without refreshing or returning credentials', async () => {
    const apiKey = 'sk-grok-metadata'; const db = seedDb(apiKey);
    db.tables.set(hostsTable, [hostRow(apiKey, { engines: 'grok' })]);
    const leasable = vi.spyOn(ProviderAccountsService.prototype, 'countLeasable').mockResolvedValue(0);
    const fetch = vi.fn(async () => { throw new Error('metadata probe must not call provider'); });
    vi.stubGlobal('fetch', fetch);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env: baseEnv, keyring: makeKeyring() });
    try {
      const response = await app.inject({ method: 'POST', url: '/auth', headers: { authorization: `Bearer ${apiKey}` }, payload: { engine: 'grok', command: 'retrieve', metadata_only: true } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ account_pool: true, metadata_only: true, status: 'missing', verification_state: 'unknown', pool_verified_accounts: 0, grok_usage: { status: 'unavailable' } });
      assertContract('auth-retrieve.schema.json', response.json());
      expect(response.json()).not.toHaveProperty('auth');
      expect(providerCalls(fetch)).toEqual([]);
      expect(db.updates.filter(entry => entry.table === authPayloads)).toEqual([]);
      expect(db.inserts.filter(entry => entry.table === hostAuthStates)).toEqual([]);
    } finally { leasable.mockRestore(); await app.close(); }
  });

  it('answers an account with a stored head as available, with the reading\'s period start, within the published contract', async () => {
    const apiKey = 'sk-grok-metadata-available'; const db = seedDb(apiKey);
    db.tables.set(hostsTable, [hostRow(apiKey, { engines: 'grok' })]);
    const keyring = makeKeyring(), lastRefresh = new Date(Date.now() - 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const validation = createRunnerValidationService({ db: asDatabase(db), keyring });
    const source = {
      last_refresh: lastRefresh,
      [GROK_AUTH_SCOPE]: { auth_mode: 'oidc', key: 'fixture-access-token-123456789012345', refresh_token: 'fixture-refresh-token', create_time: lastRefresh, expires_at: new Date(Date.now() + 3_600_000).toISOString(), user_id: 'fixture-user' },
    };
    const withFallback = validation.ensureAuthsFallback(source, 'grok');
    const encoded = JSON.stringify(validation.canonicalizeAuthPayload(withFallback, validation.normalizeAuthEntries(withFallback, 'grok'), lastRefresh, 'grok'));
    db.tables.set(authPayloads, [{
      id: 41, accountId: 4, engine: 'grok', lastRefresh, sha256: validation.calculateDigest(encoded), body: encrypt(encoded, keyring),
      verificationState: 'verified', verificationCheckedAt: lastRefresh, verificationReason: null, generation: 12, sourceKind: 'host', sourceHostId: null, createdAt: lastRefresh,
    }]);
    db.tables.set(providerAccounts, [{ id: 4, engine: 'grok', label: 'Grok', identityKey: 'grok:fixture-user', mergedIntoAccountId: null, state: 'enabled', payloadId: 41, generation: 12, lastSelectedAt: null, createdAt: lastRefresh, updatedAt: lastRefresh }]);
    const startsAt = '2026-12-01T00:00:00Z', resetsAt = new Date(Date.now() + 86_400_000).toISOString();
    db.tables.set(grokUsageSnapshots, [{ accountId: 4, usedPercent: 40, periodType: 'monthly', periodStartsAt: startsAt, periodResetsAt: resetsAt, fetchedAt: new Date().toISOString() }]);
    const leasable = vi.spyOn(ProviderAccountsService.prototype, 'countLeasable').mockResolvedValue(1);
    const fetch = vi.fn(async () => { throw new Error('metadata probe must not call provider'); });
    vi.stubGlobal('fetch', fetch);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env: baseEnv, keyring });
    try {
      const response = await app.inject({ method: 'POST', url: '/auth', headers: { authorization: `Bearer ${apiKey}` }, payload: { engine: 'grok', command: 'retrieve', metadata_only: true, account_id: 4 } });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ metadata_only: true, status: 'available', canonical_generation: 12, grok_usage: { status: 'ok', starts_at: startsAt } });
      expect(response.json()).not.toHaveProperty('auth');
      assertContract('auth-retrieve.schema.json', response.json());
      // `available` belongs to the probe only, and an ordinary retrieve still names its digest.
      const ordinary = response.json();
      delete ordinary.data.metadata_only;
      expect(compileContract('auth-retrieve.schema.json')(ordinary)).toBe(false);
      // Startup sync carries the same answer, period start included.
      const sync = async (url: string) => {
        const res = await app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${apiKey}` }, payload: { engine: 'grok', metadata_only: true, account_id: 4, include_content: false } });
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json().auth).toMatchObject({ grok_usage: { status: 'ok', starts_at: startsAt } });
        return res.json();
      };
      assertContract('sync-status.schema.json', await sync('/sync/status'));
      assertContract('sync-bootstrap.schema.json', await sync('/sync/bootstrap'));
      expect(providerCalls(fetch)).toEqual([]);
    } finally { leasable.mockRestore(); await app.close(); }
  });

  it('reports the leasable pool count beside a missing account-less head, without leasing', async () => {
    const apiKey = 'sk-grok-metadata-pool'; const db = seedDb(apiKey);
    db.tables.set(hostsTable, [hostRow(apiKey, { engines: 'grok' })]);
    // The enabled+verified filter is pinned on MySQL (provider-accounts/db.test.ts);
    // the fake has no joins, so this pins the route wiring and that it stays read-only.
    const leasable = vi.spyOn(ProviderAccountsService.prototype, 'countLeasable').mockResolvedValueOnce(2).mockResolvedValueOnce(0);
    const fetch = vi.fn(async () => { throw new Error('metadata probe must not call provider'); });
    vi.stubGlobal('fetch', fetch);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env: baseEnv, keyring: makeKeyring() });
    try {
      const probe = async () => (await app.inject({ method: 'POST', url: '/auth', headers: { authorization: `Bearer ${apiKey}` }, payload: { engine: 'grok', command: 'retrieve', metadata_only: true } })).json();
      const body = await probe();
      expect(body).toMatchObject({ metadata_only: true, status: 'missing', pool_verified_accounts: 2 });
      expect(body).not.toHaveProperty('auth');
      expect(await probe()).toMatchObject({ status: 'missing', pool_verified_accounts: 0 });
      expect(leasable).toHaveBeenCalledWith('grok');
      expect(providerCalls(fetch)).toEqual([]);
      expect(db.inserts.map(entry => entry.table)).not.toContain(providerAccountSessions);
      expect(db.updates.map(entry => entry.table)).not.toContain(providerAccounts);
    } finally { leasable.mockRestore(); await app.close(); }
  });
});

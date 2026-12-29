import { describe, expect, it, vi } from 'vitest';
import { buildHostApiTestApp } from '../../helpers/build-host-api-app.js';
import { createDbFake, asDatabase } from '../../helpers/db-fake.js';
import { changeRow } from '../../helpers/owner-rows.js';
import { createHash, createHmac } from 'node:crypto';
import { requireOwnerRuntime } from '../../../src/control-plane/state/runtime.js';
import {
  authCanonicalHeads,
  authEntries,
  authPayloads,
  chatgptUsageSnapshots,
  hosts as hostsTable,
  insecureAuthRequests,
  insecureDomainAllows,
  skills as skillsTable,
  versions as versionsTable,
  agentsDocuments,
  clientConfigDocuments,
  mcpSessionTokens,
} from '../../../src/db/schema.js';
import { Keyring } from '../../../src/security/keyring.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { hashApiKey } from '../../../src/util/api-key-helpers.js';
import { createRunnerValidationService } from '../../../src/services/runner-validation.js';
import { HostManagementService } from '../../../src/services/host-management.js';
import { makeAdminEventsWriter } from '../../../src/services/admin-events-writer.js';
import { assertContract } from '../../helpers/contract-schema.js';

const env = {
  INSTALLATION_ID: 'inst',
  ENCRYPTION_ACTIVE_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  INSECURE_GRACE_MINUTES: 60,
  STATIC_ROOT: '',
  PUBLIC_BASE_URL: 'https://o.example',
} as unknown as Parameters<typeof buildHostApiTestApp>[0]['env'];

describe('host update policy across startup surfaces', () => {
  it.each(['/auth', '/sync/status', '/sync/bootstrap'])(
    '%s serves the effective host override for both engines',
    async (url) => {
      for (const engine of ['codex', 'claude']) {
        for (const override of [0, 1]) {
          const db = createDbFake();
          const apiKey = 'sk-startup-update-policy';
          db.tables.set(hostsTable, [
            hostRow(apiKey, { engines: 'codex,claude', autoUpdateOverride: override }),
          ]);
          db.tables.set(versionsTable, [
            { name: 'auto_update_enabled', version: override === 1 ? '0' : '1' },
            { name: 'runner_state', version: 'ok' },
            { name: 'runner_state_claude', version: 'fail' },
          ]);
          const app = await buildHostApiTestApp({ db: db as never, env, keyring: makeKeyring() });
          try {
            const response = await app.inject({
              method: 'POST',
              url,
              headers: { authorization: `Bearer ${apiKey}` },
              payload: { engine, include_auth: false },
            });
            expect(response.statusCode).toBe(200);
            expect(response.json().versions).toMatchObject({
              engine,
              auto_update_enabled: override === 1,
              runner_state: engine === 'claude' ? 'fail' : 'ok',
            });
          } finally {
            await app.close();
          }
        }
      }
    },
  );
});

function makeKeyring(): Keyring {
  return Keyring.fromEnv({
    ENCRYPTION_ACTIVE_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  } as unknown as Parameters<typeof Keyring.fromEnv>[0]);
}

describe('rescue media admission', () => {
  it('serves versions with a closed owner window even if SQL still carries the previous deadline', async () => {
    const db = createDbFake();
    const keyring = makeKeyring();
    const key = 'fixture-media-owner';
    const host = hostRow(key, { fqdn: 'rescue-owl', secure: 0, apiKeyEnc: encrypt(key, keyring) });
    db.tables.set(hostsTable, [host]);
    expect(requireOwnerRuntime(db).state.snapshot().hosts.get(1)!.insecureEnabledUntil).toBeNull();
    db.tables.set(hostsTable, [{ ...host, insecureEnabledUntil: new Date(Date.now() + 60000) }]);
    const app = await buildHostApiTestApp({ db: db as never, env, keyring });
    try {
      const token = 'rescue1.1.' + createHmac('sha256', key).update('rescue1.1').digest('hex');
      const post = (action: string) => app.inject({ method: 'POST', url: '/rescue/v1/session',
        headers: { authorization: 'Bearer ' + token }, payload: { action, engine: 'codex' } });
      expect((await post('version')).json().host).toBe('rescue-owl');
      expect((await post('start')).statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('accepts the identity the console issues until the host key is renewed', async () => {
    const db = createDbFake();
    const keyring = makeKeyring();
    const hosts = new HostManagementService({ db: asDatabase(db), env, keyring, events: makeAdminEventsWriter(asDatabase(db)) });
    const { host } = await hosts.register({ fqdn: 'rescue-owl', secure: false });
    const app = await buildHostApiTestApp({ db: db as never, env, keyring });
    try {
      const version = (token: string) => app.inject({ method: 'POST', url: '/rescue/v1/session',
        headers: { authorization: 'Bearer ' + token }, payload: { action: 'version', engine: 'codex' } });
      const issued = await hosts.issueRescueIdentity(host.id);
      expect((await version(issued.token)).json().host).toBe('rescue-owl');
      await hosts.rotateKey(host.id, 'rescue-owl');
      expect((await version(issued.token)).statusCode).toBe(401);
      expect((await version((await hosts.issueRescueIdentity(host.id)).token)).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('separates the media key from general host auth and requires a host-specific window', async () => {
    const db = createDbFake();
    const keyring = makeKeyring();
    const key = 'fixture-host-key';
    const media = 'rescue1.1.' + createHmac('sha256', key).update('rescue1.1').digest('hex');
    db.tables.set(hostsTable, [hostRow(key, { fqdn: 'rescue-owl', secure: 0, apiKeyEnc: encrypt(key, keyring) })]);
    const app = await buildHostApiTestApp({ db: db as never, env, keyring });
    try {
      const post = (url: string, token: string, action: string) => app.inject({ method: 'POST', url,
        headers: { authorization: 'Bearer ' + token }, payload: { action, engine: 'codex' } });
      expect((await post('/rescue/v1/session', media, 'version')).json().host).toBe('rescue-owl');
      expect((await post('/rescue/v1/session', media, 'start')).statusCode).toBe(403);
      expect((await post('/rescue/v1/session', media.slice(0, -1) + 'X', 'version')).statusCode).toBe(401);
      expect((await post('/rescue/v1/session', key, 'version')).statusCode).toBe(401);
      expect((await post('/auth', media, 'retrieve')).statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});

describe('first-sync wrapper capabilities', () => {
  it.each(['codex', 'claude', 'grok', 'kimi'] as const)('%s renders MCP for the running wrapper before its first version report', async engine => {
    const db = createDbFake();
    const apiKey = 'sk-first-sync';
    const host = hostRow(apiKey, { engines: 'codex,claude,grok,kimi', wrapperVersion: null, claudeWrapperVersion: null, grokWrapperVersion: null });
    db.tables.set(hostsTable, [host]);
    db.tables.set(clientConfigDocuments, [{ id: 1, engine, body: '', sha256: 'first-sync',
      settings: { orchestrator_mcp_enabled: true, mcp_servers: [] },
      createdAt: '2026-10-13T00:00:00Z', updatedAt: '2026-10-13T00:00:00Z' }]);
    const app = await buildHostApiTestApp({ db: db as never, env, keyring: makeKeyring() });
    try {
      for (const version of ['0.9.79', '0.9.70', 'dev', undefined]) {
        const response = await app.inject({ method: 'POST', url: '/sync/bootstrap',
          headers: { authorization: `Bearer ${apiKey}`, ...(version ? { 'x-wrapper-version': version } : {}) },
          payload: { engine, include_auth: false } });
        expect(response.statusCode).toBe(200);
        const body = response.json();
        const rendered = engine === 'claude' ? JSON.stringify(body.claude_settings.partial) : body.config.content;
        if (version === '0.9.79') {
          expect(rendered).toContain('communicator');
          expect(rendered).not.toContain('https://o.example/mcp');
        } else {
          expect(rendered).toContain('https://o.example/mcp');
          expect(rendered).not.toContain('communicator');
        }
        // Request capability is not a host-version report or another engine's upgrade.
        expect(db.tables.get(hostsTable)![0]).toMatchObject({ wrapperVersion: null, claudeWrapperVersion: null, grokWrapperVersion: null });
      }
      // A stale newer report must also not upgrade an older caller's capability.
      await changeRow(db, 'hosts', 1, { wrapperVersion: '0.9.79', claudeWrapperVersion: '0.9.79', grokWrapperVersion: '0.9.79' });
      const oldCaller = await app.inject({ method: 'POST', url: '/sync/bootstrap',
        headers: { authorization: `Bearer ${apiKey}`, 'x-wrapper-version': '0.9.70' },
        payload: { engine, include_auth: false } });
      expect(oldCaller.statusCode).toBe(200);
      const oldBody = oldCaller.json();
      expect(engine === 'claude' ? JSON.stringify(oldBody.claude_settings.partial) : oldBody.config.content).not.toContain('communicator');
    } finally { await app.close(); }
  });
});

describe('Claude Skill delivery transport', () => {
  it.each([true, false, null])('uses the same effective MCP gate without an agents document (MCP=%s)', async enabled => {
    const db = createDbFake();
    const apiKey = 'sk-claude-skill-transport';
    db.tables.set(hostsTable, [hostRow(apiKey, { engines: 'codex,claude,grok,kimi' })]);
    if (enabled !== null) db.tables.set(clientConfigDocuments, [{
      id: 1, engine: 'claude', body: '', sha256: 'skill-transport',
      settings: { orchestrator_mcp_enabled: enabled, mcp_servers: [] },
      createdAt: '2026-10-16T00:00:00Z', updatedAt: '2026-10-16T00:00:00Z',
    }]);
    const app = await buildHostApiTestApp({ db: db as never, env, keyring: makeKeyring() });
    try {
      for (const engine of ['claude', 'grok', 'codex']) {
        const response = await app.inject({ method: 'POST', url: '/sync/bootstrap',
          headers: { authorization: `Bearer ${apiKey}` }, payload: { engine, include_auth: false } });
        expect(response.statusCode).toBe(200);
        const body = response.json();
        if (engine === 'claude') {
          // Claude settings defaults can provision MCP even without a stored row.
          expect(body.memory_routing.enabled).toBe(enabled !== false);
          if (enabled !== false) expect(body.claude_skills).toEqual([]);
          else expect(body.claude_skills.length).toBeGreaterThan(0);
          expect(body.grok_skills).toBeUndefined();
        } else if (engine === 'grok') {
          expect(body.grok_skills.length).toBeGreaterThan(0);
          expect(body.claude_skills).toBeUndefined();
        } else {
          expect(body.claude_skills).toBeUndefined();
          expect(body.grok_skills).toBeUndefined();
        }
      }
    } finally { await app.close(); }
  });
});

describe('native memory routing bootstrap', () => {
  it.each(['codex', 'claude', 'grok', 'kimi'])('%s follows the effective MCP gate even without an agents document', async (engine) => {
    for (const enabled of [true, false]) {
      const db = createDbFake();
      const apiKey = 'sk-memory-routing-test';
      db.tables.set(hostsTable, [hostRow(apiKey, { engines: 'codex,claude,grok,kimi' })]);
      db.tables.set(clientConfigDocuments, [{
        id: 1, engine, body: '', sha256: 'memory-test',
        settings: { orchestrator_mcp_enabled: enabled, mcp_servers: [] },
        createdAt: '2026-10-08T00:00:00Z', updatedAt: '2026-10-08T00:00:00Z',
      }]);
      const app = await buildHostApiTestApp({ db: db as never, env, keyring: makeKeyring() });
      try {
        const response = await app.inject({ method: 'POST', url: '/sync/bootstrap',
          headers: { authorization: `Bearer ${apiKey}` }, payload: { engine, include_auth: false } });
        expect(response.statusCode).toBe(200);
        const body = response.json();
        expect(body.memory_routing.enabled).toBe(enabled);
        expect(body.memory_routing.content).toEqual(enabled ? expect.stringContaining('shared_memory_read') : '');
        expect(body.memory_routing).toEqual(body.agents.memory_routing);
        expect(body.auth).toBeUndefined();
      } finally { await app.close(); }
    }
  });
});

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
    engines: 'codex',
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

function seedVerifiedCodexCanonical(
  db: ReturnType<typeof createDbFake>,
  keyring: Keyring,
  stamp = '2026-06-08T15:26:33Z',
): void {
  const validation = createRunnerValidationService({ db: db as never, keyring });
  const auths = { 'api.openai.com': { token: 'verified-token', token_type: 'bearer' } };
  const canonical = validation.canonicalizeAuthPayload(
    { auths },
    validation.normalizeAuthEntries({ auths }, 'codex'),
    stamp,
'codex',
);
  const encoded = JSON.stringify(canonical);
  db.tables.set(authPayloads, [
    {
      id: 71,
      lastRefresh: stamp,
      sha256: createHash('sha256').update(encoded).digest('hex'),
      sourceHostId: null,
      createdAt: stamp,
      body: encrypt(encoded, keyring),
      verificationState: 'verified',
      verificationCheckedAt: stamp,
      verificationReason: null,
      engine: 'codex',
      accountId: null,
      generation: 1,
    },
  ]);
  db.tables.set(authCanonicalHeads, [{ engine: 'codex', payloadId: 71, generation: 1, updatedAt: stamp }]);
}

function seedClaudeCanonical(
  db: ReturnType<typeof createDbFake>,
  keyring: Keyring,
  verificationState: 'pending' | 'verified' | 'failed',
): {
  auth: Record<string, unknown>;
  digest: string;
  stamp: string;
} {
  const validation = createRunnerValidationService({ db: db as never, keyring });
  const stamp = '2026-07-10T09:00:00Z';
  const source = {
    last_refresh: stamp,
    claudeAiOauth: {
      accessToken: 'sk-ant-oat01-canonical-access-token',
      refreshToken: 'canonical-refresh-token',
    },
  };
  const withFallback = validation.ensureAuthsFallback(source, 'claude');
  const auth = validation.canonicalizeAuthPayload(
    withFallback,
    validation.normalizeAuthEntries(withFallback, 'claude'),
    stamp,
'claude',
);
  const encoded = JSON.stringify(auth);
  const digest = createHash('sha256').update(encoded).digest('hex');
  db.tables.set(authPayloads, [
    {
      id: 30,
      lastRefresh: stamp,
      sha256: digest,
      sourceHostId: null,
      createdAt: stamp,
      body: encrypt(encoded, keyring),
      verificationState,
      verificationCheckedAt: verificationState === 'pending' ? null : stamp,
      verificationReason: verificationState === 'failed' ? 'provider rejected token' : null,
      engine: 'claude',
      accountId: null,
      generation: 3,
    },
  ]);
  db.tables.set(authCanonicalHeads, [{ engine: 'claude', payloadId: 30, generation: 3, updatedAt: stamp }]);
  return { auth, digest, stamp };
}

describe('POST /sync/bootstrap and the insecure window', () => {
  /**
   * The unattended cron tick is content-only. Gating it behind the approval
   * window produced one approval request per host per tick on a fleet nobody
   * was sitting at, and answered a request that asked for no credentials with
   * a credential refusal.
   */
  it('serves a content-only bundle to an insecure host with a closed window without opening an approval', async () => {
    const apiKey = 'sk-bootstrap-content-only';
    const db = createDbFake();
    db.tables.set(hostsTable, [
      hostRow(apiKey, {
        secure: 0,
        insecureEnabledUntil: new Date(Date.now() - 120_000),
        insecureGraceUntil: new Date(Date.now() - 60_000),
      }),
    ]);
    db.tables.set(versionsTable, []);
    db.tables.set(agentsDocuments, []);
    db.tables.set(clientConfigDocuments, []);
    db.tables.set(insecureAuthRequests, []);
    db.tables.set(insecureDomainAllows, []);
    const app = await buildHostApiTestApp({ db: db as never, env, keyring: makeKeyring() });

    const r = await app.inject({
      method: 'POST',
      url: '/sync/bootstrap',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ engine: 'codex', include_auth: false }),
    });

    expect(r.statusCode).toBe(200);
    expect(r.json().auth).toBeUndefined();
    expect(db.tables.get(insecureAuthRequests)).toEqual([]);
    await app.close();
  });

  it('still gates the same closed-window host when the bundle asks for credentials', async () => {
    const apiKey = 'sk-bootstrap-gated';
    const db = createDbFake();
    db.tables.set(hostsTable, [
      hostRow(apiKey, {
        secure: 0,
        insecureEnabledUntil: new Date(Date.now() - 120_000),
        insecureGraceUntil: new Date(Date.now() - 60_000),
      }),
    ]);
    db.tables.set(versionsTable, []);
    db.tables.set(agentsDocuments, []);
    db.tables.set(clientConfigDocuments, []);
    db.tables.set(insecureAuthRequests, []);
    db.tables.set(insecureDomainAllows, []);
    const app = await buildHostApiTestApp({ db: db as never, env, keyring: makeKeyring() });

    const r = await app.inject({
      method: 'POST',
      url: '/sync/bootstrap',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ engine: 'codex', include_auth: true }),
    });

    expect(r.statusCode).toBe(423);
    expect(db.tables.get(insecureAuthRequests)).toHaveLength(1);
    await app.close();
  });
});

describe('POST /sync/bootstrap from an unattended communicator resync', () => {
  it('refuses a closed-window credential bundle without opening an approval', async () => {
    const apiKey = 'sk-bootstrap-unattended';
    const db = createDbFake();
    db.tables.set(hostsTable, [
      hostRow(apiKey, {
        secure: 0,
        insecureEnabledUntil: new Date(Date.now() - 120_000),
        insecureGraceUntil: new Date(Date.now() - 60_000),
      }),
    ]);
    db.tables.set(versionsTable, []);
    db.tables.set(agentsDocuments, []);
    db.tables.set(clientConfigDocuments, []);
    db.tables.set(insecureAuthRequests, []);
    db.tables.set(insecureDomainAllows, []);
    const app = await buildHostApiTestApp({ db: db as never, env, keyring: makeKeyring() });

    const r = await app.inject({
      method: 'POST',
      url: '/sync/bootstrap',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        'x-cxx-unattended': '1',
      },
      payload: JSON.stringify({ engine: 'codex', include_auth: true }),
    });

    expect(r.statusCode).toBe(423);
    expect(db.tables.get(insecureAuthRequests)).toEqual([]);
    await app.close();
  });
});

describe('POST /sync/bootstrap inlines agents + config', () => {
  it('defaults an inherited host to the normal active quota lane in bundled auth', async () => {
    const apiKey = 'sk-bootstrap-normal-lane';
    const db = createDbFake();
    db.tables.set(hostsTable, [hostRow(apiKey, { lanePreference: null })]);
    db.tables.set(versionsTable, []);
    db.tables.set(agentsDocuments, []);
    db.tables.set(clientConfigDocuments, []);
    db.tables.set(authPayloads, []);
    db.tables.set(authEntries, []);
    db.tables.set(chatgptUsageSnapshots, [
      {
        id: 1,
        hostId: null,
        status: 'ok',
        planType: 'pro',
        rateAllowed: 1,
        rateLimitReached: 0,
        primaryUsedPercent: 5,
        primaryLimitSeconds: 604_800,
        primaryResetAfterSeconds: 400_000,
        fetchedAt: '2026-07-15T12:00:00Z',
        nextEligibleAt: '2026-07-15T12:05:00Z',
        createdAt: '2026-07-15T12:00:00Z',
      },
    ]);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });

    const r = await app.inject({
      method: 'POST',
      url: '/sync/bootstrap',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ engine: 'codex', include_auth: true }),
    });

    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.payload).auth.chatgpt.active_quota_lane).toBe('normal');
    await app.close();
  });

  it('serves effective Codex feature guidance and hashes the delivered bytes', async () => {
    const apiKey = 'sk-bootstrap-test';
    const agentsBody = '# AGENTS.md\n';
    const configBody = 'orchestrator_mcp_enabled = true\n';
    const skillManifest = '# Fleet helper\n';
    const agentsSha = createHash('sha256').update(agentsBody).digest('hex');
    const configSha = createHash('sha256').update(configBody).digest('hex');

    const db = createDbFake();
    db.tables.set(hostsTable, [hostRow(apiKey, { engines: 'codex,claude', browserAccess: 1 })]);
    db.tables.set(versionsTable, [
      { name: 'client_version_codex', version: '0.130.0' },
      { name: 'wrapper_version_codex', version: '0.6.5' },
      { name: 'projects_module_enabled', version: '1', updatedAt: '2026-05-01T00:00:00Z' },
      { name: 'browser_enabled', version: '1', updatedAt: '2026-05-01T00:00:00Z' },
    ]);
    db.tables.set(skillsTable, [
      {
        id: 11,
        slug: 'fleet-helper',
        sha256: createHash('sha256').update(skillManifest).digest('hex'),
        displayName: 'Fleet helper',
        description: 'Helps with fleet work',
        manifest: skillManifest,
        sourceHostId: null,
        sourceType: null,
        sourceRepository: null,
        sourcePath: null,
        sourceRevision: null,
        sourceLicense: null,
        bundleSha256: null,
        createdAt: '2026-05-01T00:00:00Z',
        updatedAt: '2026-05-01T00:00:00Z',
        deletedAt: null,
        engine: null,
      },
    ]);
    db.tables.set(agentsDocuments, [
      {
        id: 7,
        engine: 'codex',
        slug: 'main',
        body: agentsBody,
        sha256: agentsSha,
        size: agentsBody.length,
        createdAt: '2026-05-01T00:00:00Z',
        updatedAt: '2026-05-01T00:00:00Z',
      },
    ]);
    db.tables.set(clientConfigDocuments, [
      {
        id: 9,
        engine: 'codex',
        slug: 'main',
        body: configBody,
        sha256: configSha,
        size: configBody.length,
        settings: { orchestrator_mcp_enabled: true, mcp_servers: [] },
        createdAt: '2026-05-01T00:00:00Z',
        updatedAt: '2026-05-01T00:00:00Z',
      },
    ]);

    const app = await buildHostApiTestApp({ db: db as never, env, keyring: makeKeyring() });
    const r = await app.inject({
      method: 'POST',
      url: '/sync/bootstrap',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        engine: 'codex',
        include_auth: false,
        agents: 'stale-digest',
        config: 'stale-digest',
      }),
    });
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload);
    const servedAgents = String(body.agents.content);
    expect(body.agents).toMatchObject({
      status: 'updated',
      sha256: createHash('sha256').update(servedAgents).digest('hex'),
      base_sha256: agentsSha,
      sections: {
        skills: { present: true },
        memories: { present: true },
        memory_routing: { present: true },
        projects: { present: true },
        browser: { present: true },
      },
    });
    expect(body.agents.managed_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(body.agents.sections.skills.count).toBeGreaterThan(0);
    expect(servedAgents).toContain(agentsBody.trim());
    expect(servedAgents.match(/<!-- cxx:managed-features:start -->/g)).toHaveLength(1);
    expect(servedAgents.match(/<!-- cxx:managed-features:end -->/g)).toHaveLength(1);
    expect(servedAgents).toContain('skill_list');
    expect(servedAgents).toContain('skill_retrieve');
    expect(servedAgents).toContain('resource_read');
    expect(servedAgents).toContain('skill://{slug}');
    expect(servedAgents).toContain('shared_memory_list');
    expect(servedAgents).toContain('project_memory_*');
    expect(servedAgents).toContain('memory_*');
    expect(servedAgents).toContain('#coco');
    expect(servedAgents).toContain('project_*');
    expect(servedAgents).toContain('## Browser');
    expect(servedAgents).not.toContain('fleet-helper');
    expect(body.config.status).toBe('updated');
    expect(body.config.base_sha256).toBe(configSha);
    expect(body.config.sha256).toBe(createHash('sha256').update(String(body.config.content)).digest('hex'));
    await app.close();
  });

  it('serves Claude-native Skill wording and names no browser while it is off', async () => {
    const apiKey = 'sk-bootstrap-claude-features';
    const agentsBody = '# CLAUDE.md\n';
    const configBody = '{}\n';
    const skillManifest = '# Fleet helper\n';
    const agentsSha = createHash('sha256').update(agentsBody).digest('hex');

    const db = createDbFake();
    db.tables.set(hostsTable, [hostRow(apiKey, { engines: 'codex,claude', browserAccess: 1 })]);
    db.tables.set(versionsTable, [
      { name: 'projects_module_enabled', version: '1', updatedAt: '2026-05-01T00:00:00Z' },
    ]);
    db.tables.set(skillsTable, [
      {
        id: 12,
        slug: 'fleet-helper',
        sha256: createHash('sha256').update(skillManifest).digest('hex'),
        displayName: 'Fleet helper',
        description: 'Helps with fleet work',
        manifest: skillManifest,
        sourceHostId: null,
        sourceType: null,
        sourceRepository: null,
        sourcePath: null,
        sourceRevision: null,
        sourceLicense: null,
        bundleSha256: null,
        createdAt: '2026-05-01T00:00:00Z',
        updatedAt: '2026-05-01T00:00:00Z',
        deletedAt: null,
        engine: null,
      },
    ]);
    db.tables.set(agentsDocuments, [
      {
        id: 8,
        engine: 'claude',
        slug: 'main',
        body: agentsBody,
        sha256: agentsSha,
        size: agentsBody.length,
        createdAt: '2026-05-01T00:00:00Z',
        updatedAt: '2026-05-01T00:00:00Z',
      },
    ]);
    db.tables.set(clientConfigDocuments, [
      {
        id: 10,
        engine: 'claude',
        slug: 'main',
        body: configBody,
        sha256: createHash('sha256').update(configBody).digest('hex'),
        size: configBody.length,
        settings: { orchestrator_mcp_enabled: true, mcp_servers: [] },
        createdAt: '2026-05-01T00:00:00Z',
        updatedAt: '2026-05-01T00:00:00Z',
      },
    ]);

    const app = await buildHostApiTestApp({ db: db as never, env, keyring: makeKeyring() });
    const r = await app.inject({
      method: 'POST',
      url: '/sync/bootstrap',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ engine: 'claude', include_auth: false, agents: 'stale-digest' }),
    });

    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload);
    const servedAgents = String(body.agents.content);
    expect(body.agents).toMatchObject({
      status: 'updated',
      sha256: createHash('sha256').update(servedAgents).digest('hex'),
      base_sha256: agentsSha,
      sections: {
        skills: { present: true },
        memories: { present: true },
        memory_routing: { present: true },
        projects: { present: true },
        browser: { present: false, reason: 'browser_disabled' },
      },
    });
    expect(servedAgents).toContain('skill_list');
    expect(body.agents.sections.skills.transport).toBe('mcp');
    expect(body.claude_skills).toEqual([]);
    expect(servedAgents).toContain('shared_memory_list');
    expect(servedAgents).toContain('~/.claude/projects/');
    expect(servedAgents).toContain('#coco');
    expect(servedAgents).not.toContain('## Browser');
    expect(servedAgents).not.toContain('fleet-helper');
    await app.close();
  });

  it('does not advertise MCP-backed features when orchestrator MCP is disabled', async () => {
    const apiKey = 'sk-bootstrap-mcp-disabled';
    const agentsBody = '# AGENTS.md\n';
    const configBody = 'orchestrator_mcp_enabled = false\n';
    const agentsSha = createHash('sha256').update(agentsBody).digest('hex');

    const db = createDbFake();
    db.tables.set(hostsTable, [hostRow(apiKey, { browserAccess: 1 })]);
    db.tables.set(versionsTable, [
      { name: 'browser_enabled', version: '1', updatedAt: '2026-05-01T00:00:00Z' },
      { name: 'projects_module_enabled', version: '1', updatedAt: '2026-05-01T00:00:00Z' },
    ]);
    db.tables.set(agentsDocuments, [
      {
        id: 9,
        engine: 'codex',
        slug: 'main',
        body: agentsBody,
        sha256: agentsSha,
        size: agentsBody.length,
        createdAt: '2026-05-01T00:00:00Z',
        updatedAt: '2026-05-01T00:00:00Z',
      },
    ]);
    db.tables.set(clientConfigDocuments, [
      {
        id: 11,
        engine: 'codex',
        slug: 'main',
        body: configBody,
        sha256: createHash('sha256').update(configBody).digest('hex'),
        size: configBody.length,
        settings: { orchestrator_mcp_enabled: false, mcp_servers: [] },
        createdAt: '2026-05-01T00:00:00Z',
        updatedAt: '2026-05-01T00:00:00Z',
      },
    ]);

    const app = await buildHostApiTestApp({ db: db as never, env, keyring: makeKeyring() });
    const r = await app.inject({
      method: 'POST',
      url: '/sync/bootstrap',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ engine: 'codex', include_auth: false, agents: 'stale-digest' }),
    });

    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload);
    const servedAgents = String(body.agents.content);
    expect(servedAgents).toContain(agentsBody);
    expect(servedAgents).toContain('## Fleet Management');
    expect(servedAgents).toContain('## Hard Stop Lines');
    expect(body.agents).toMatchObject({
      status: 'updated',
      base_sha256: agentsSha,
      sections: {
        fleet_identity: { present: true, reason: 'mandatory' },
        safety_floor: { present: true, reason: 'mandatory' },
        hard_stops: { present: true, reason: 'mandatory' },
        skills: { present: false, reason: 'mcp_disabled' },
        memories: { present: false, reason: 'mcp_disabled' },
        memory_routing: { present: false, reason: 'mcp_disabled' },
        projects: { present: false, reason: 'mcp_disabled' },
        browser: { present: false, reason: 'mcp_disabled' },
        git_commit_messages: { present: true, reason: 'mandatory' },
      },
    });
    expect(body.agents.sha256).not.toBe(agentsSha);
    expect(body.agents.managed_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(servedAgents).toContain('## Git commit messages');
    expect(servedAgents).not.toContain('## Skills');
    expect(servedAgents).not.toContain('## Projects / CoCo');
    await app.close();
  });

  it('stores a Claude auth_candidate inline when canonical auth is missing', async () => {
    const apiKey = 'sk-bootstrap-auth-store';
    const db = createDbFake();
    db.tables.set(hostsTable, [hostRow(apiKey, { engines: 'codex,claude' })]);
    db.tables.set(versionsTable, []);
    db.tables.set(agentsDocuments, []);
    db.tables.set(clientConfigDocuments, []);
    db.tables.set(authPayloads, []);
    db.tables.set(authEntries, []);

    const envWithRunner = {
      ...(env as Record<string, unknown>),
      AUTH_RUNNER_URL: 'https://runner.example/verify',
      AUTH_RUNNER_TIMEOUT: 2,
    } as typeof env;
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
      url: '/sync/bootstrap',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        engine: 'claude',
        include_auth: true,
        auth_candidate: { claudeAiOauth: { accessToken: 'sk-ant-oat01-bootstrap', refreshToken: 'r' } },
      }),
    });

    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload);
    expect(body.auth.status).toBe('updated');
    expect(body.reasons).toContain('auth_stored');
    expect(body.auth.auth.claudeAiOauth.accessToken).toBe('sk-ant-oat01-bootstrap');
    expect(db.tables.get(authPayloads)!).toHaveLength(1);
    expect(db.tables.get(authEntries)!).toHaveLength(0);
    await app.close();
    vi.unstubAllGlobals();
  });

  it('treats stripped Claude credentials as valid when they canonicalize to server auth', async () => {
    const apiKey = 'sk-bootstrap-auth-valid';
    const db = createDbFake();
    const keyring = makeKeyring();
    db.tables.set(hostsTable, [hostRow(apiKey, { engines: 'codex,claude' })]);
    db.tables.set(versionsTable, []);
    db.tables.set(agentsDocuments, []);
    db.tables.set(clientConfigDocuments, []);
    db.tables.set(authEntries, []);

    const runnerValidation = createRunnerValidationService({ db: db as never, keyring });
    const canonical = runnerValidation.canonicalizeAuthPayload(
      {
        claudeAiOauth: { accessToken: 'sk-ant-oat01-same', refreshToken: 'r' },
        auths: { 'api.anthropic.com': { token: 'sk-ant-oat01-same', token_type: 'bearer' } },
      },
      runnerValidation.normalizeAuthEntries(
        { auths: { 'api.anthropic.com': { token: 'sk-ant-oat01-same', token_type: 'bearer' } } },
        'claude',
      ),
      '2026-05-20T09:00:00Z',
      'claude',
    );
    const encoded = JSON.stringify(canonical);
    const digest = createHash('sha256').update(encoded).digest('hex');
    db.tables.set(authPayloads, [
      {
        id: 3,
        lastRefresh: '2026-05-20T09:00:00Z',
        sha256: digest,
        sourceHostId: null,
        createdAt: '2026-05-20T09:00:00Z',
        body: encrypt(encoded, keyring),
        verificationState: 'verified',
        verificationCheckedAt: '2026-05-20T09:00:00Z',
        verificationReason: null,
        engine: 'claude',
        accountId: null,
        generation: 1,
      },
    ]);
    db.tables.set(authCanonicalHeads, [{ engine: 'claude', payloadId: 3, generation: 1, updatedAt: '2026-07-10T09:00:00Z' }]);

    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring });
    const r = await app.inject({
      method: 'POST',
      url: '/sync/bootstrap',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        engine: 'claude',
        include_auth: true,
        auth_digest: '0'.repeat(64),
        auth_candidate: { claudeAiOauth: { accessToken: 'sk-ant-oat01-same', refreshToken: 'r' } },
      }),
    });

    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload);
    expect(body.auth.status).toBe('valid');
    expect(body.auth.auth).toBeUndefined();
    expect(db.tables.get(authPayloads)!).toHaveLength(1);
    await app.close();
  });

  it('never returns credential bytes for a pending canonical head', async () => {
    const apiKey = 'sk-auth-pending-no-bytes';
    const db = createDbFake();
    const keyring = makeKeyring();
    db.tables.set(hostsTable, [hostRow(apiKey, { engines: 'codex,claude' })]);
    db.tables.set(versionsTable, []);
    db.tables.set(agentsDocuments, []);
    db.tables.set(clientConfigDocuments, []);
    db.tables.set(authEntries, []);
    seedClaudeCanonical(db, keyring, 'pending');

    const app = await buildHostApiTestApp({ db: db as never, env, keyring });
    const response = await app.inject({
      method: 'POST',
      url: '/auth',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ command: 'retrieve', engine: 'claude' }),
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.payload);
    expect(body.status).toBe('outdated');
    expect(body.verification_state).toBe('unknown');
    expect(body.auth).toBeUndefined();
    await app.close();
  });

  it('live-verifies an exact pending bootstrap candidate instead of using the warm-valid path', async () => {
    const apiKey = 'sk-bootstrap-pending-live-verify';
    const db = createDbFake();
    const keyring = makeKeyring();
    db.tables.set(hostsTable, [hostRow(apiKey, { engines: 'codex,claude' })]);
    db.tables.set(versionsTable, []);
    db.tables.set(agentsDocuments, []);
    db.tables.set(clientConfigDocuments, []);
    db.tables.set(authEntries, []);
    const seeded = seedClaudeCanonical(db, keyring, 'pending');

    const envWithRunner = {
      ...(env as Record<string, unknown>),
      AUTH_RUNNER_URL: 'https://runner.example/verify',
      AUTH_RUNNER_TIMEOUT: 2,
    } as typeof env;
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ status: 'ok', reachable: true }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const app = await buildHostApiTestApp({
      db: db as never,
      env: envWithRunner,
      keyring,
    });
    const response = await app.inject({
      method: 'POST',
      url: '/sync/bootstrap',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        engine: 'claude',
        include_auth: true,
        auth_candidate: seeded.auth,
      }),
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.payload);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(body.auth.status).toBe('updated');
    expect(body.auth.verification_state).toBe('verified');
    expect(body.auth.auth.claudeAiOauth.accessToken).toBe('sk-ant-oat01-canonical-access-token');
    expect(requireOwnerRuntime(db).state.snapshot().table('authCanonicalHeads').all()).toEqual([
      expect.objectContaining({ engine: 'claude', payloadId: 2 }),
    ]);
    await app.close();
    vi.unstubAllGlobals();
  });

  it('never serves a stale canonical to a host presenting fresher credentials when the store is gated', async () => {
    // Regression for the login-clobber chain: `codex login` → /sync/bootstrap
    // with a FRESHER auth_candidate → runner outage gates storeCandidate →
    // the catch-fallback used to retrieve WITHOUT the candidate's freshness,
    // answer `outdated`, and hand back the OLDER canonical blob — which the
    // wrapper then wrote over the fresh local login.
    const apiKey = 'sk-bootstrap-anti-clobber';
    const db = createDbFake();
    const keyring = makeKeyring();
    db.tables.set(hostsTable, [hostRow(apiKey)]);
    db.tables.set(versionsTable, []);
    db.tables.set(agentsDocuments, []);
    db.tables.set(clientConfigDocuments, []);
    db.tables.set(authEntries, []);

    const runnerValidation = createRunnerValidationService({ db: db as never, keyring });
    const staleStamp = '2026-06-08T15:26:33Z';
    const staleAuths = { 'api.openai.com': { token: 'stale-token', token_type: 'bearer' } };
    const canonical = runnerValidation.canonicalizeAuthPayload(
      { auths: staleAuths },
      runnerValidation.normalizeAuthEntries({ auths: staleAuths }, 'codex'),
      staleStamp,
'codex',
);
    const encoded = JSON.stringify(canonical);
    db.tables.set(authPayloads, [
      {
        id: 7,
        lastRefresh: staleStamp,
        sha256: createHash('sha256').update(encoded).digest('hex'),
        sourceHostId: null,
        createdAt: staleStamp,
        body: encrypt(encoded, keyring),
        verificationState: 'verified',
        verificationCheckedAt: staleStamp,
        verificationReason: null,
        engine: 'codex',
        accountId: null,
        generation: 1,
      },
    ]);
    db.tables.set(authCanonicalHeads, [{ engine: 'codex', payloadId: 7, generation: 1, updatedAt: '2026-07-10T09:00:00Z' }]);

    // Runner configured but down: the fresher candidate cannot be stored.
    const envWithRunner = {
      ...(env as Record<string, unknown>),
      AUTH_RUNNER_URL: 'https://runner.example/verify',
      AUTH_RUNNER_TIMEOUT: 2,
    } as typeof env;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('connect ECONNREFUSED');
      }),
    );

    const freshStamp = new Date(Date.now() - 60_000).toISOString();
    const app = await buildHostApiTestApp({ db: db as never, env: envWithRunner, keyring });
    const r = await app.inject({
      method: 'POST',
      url: '/sync/bootstrap',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        engine: 'codex',
        include_auth: true,
        auth_digest: '1'.repeat(64),
        auth_candidate: {
          last_refresh: freshStamp,
          tokens: { access_token: 'fresh-token', refresh_token: 'r' },
          auths: { 'api.openai.com': { token: 'fresh-token', token_type: 'bearer' } },
        },
      }),
    });

    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload);
    expect(body.auth.status).toBe('upload_required');
    expect(body.auth.candidate_rejected_definitive).toBeUndefined();
    // The stale blob must NOT ride along — that is the clobber payload.
    expect(body.auth.auth).toBeUndefined();
    // Nothing was stored either (runner gated).
    expect(db.tables.get(authPayloads)!).toHaveLength(1);
    await app.close();
    vi.unstubAllGlobals();
  });

  it.each([
    {
      name: 'exact known-bad pair',
      candidate: {
        claudeAiOauth: {
          accessToken: 'sk-ant-oat01-failed-head-access-token',
          refreshToken: 'failed-head-refresh-token',
        },
      },
      matches: true,
    },
    {
      name: 'distinct local pair',
      candidate: {
        claudeAiOauth: {
          accessToken: 'sk-ant-oat01-distinct-local-access-token',
          refreshToken: 'distinct-local-refresh-token',
        },
      },
      matches: false,
    },
  ])(
    'reports failed-canonical credential identity for a $name during runner outage',
    async ({ candidate, matches }) => {
      const apiKey = `sk-bootstrap-failed-match-${matches}`;
      const db = createDbFake();
      const keyring = makeKeyring();
      db.tables.set(hostsTable, [hostRow(apiKey, { engines: 'codex,claude' })]);
      db.tables.set(versionsTable, []);
      db.tables.set(agentsDocuments, []);
      db.tables.set(clientConfigDocuments, []);
      db.tables.set(authEntries, []);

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
          sha256: createHash('sha256').update(encoded).digest('hex'),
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
        ...(env as Record<string, unknown>),
        AUTH_RUNNER_URL: 'https://runner.example/verify',
        AUTH_RUNNER_TIMEOUT: 2,
      } as typeof env;
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          throw new Error('connect ECONNREFUSED');
        }),
      );
      const app = await buildHostApiTestApp({
        db: db as never,
        env: envWithRunner,
        keyring,
      });
      const response = await app.inject({
        method: 'POST',
        url: '/sync/bootstrap',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        payload: JSON.stringify({
          engine: 'claude',
          include_auth: true,
          auth_candidate: candidate,
        }),
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.payload);
      expect(body.auth.status).toBe('outdated');
      expect(body.auth.verification_state).toBe('failed');
      expect(body.auth.candidate_matches_failed_canonical).toBe(matches);
      expect(body.auth.candidate_credential_rejected).toBeUndefined();
      expect(body.auth.auth).toBeUndefined();
      await app.close();
      vi.unstubAllGlobals();
    },
  );

  it('serves the verified canonical when the runner definitively rejects the candidate', async () => {
    // Regression for the dead-credentials loop: a host whose local
    // .credentials.json is CLI-native (claudeAiOauth only, no last_refresh)
    // and whose token lineage was rotated away presents that dead candidate
    // on bootstrap. The runner probe definitively rejects it (401). The
    // catch-fallback used to stamp the dead candidate "fresh as now", answer
    // `upload_required`, and send the wrapper into a doomed re-upload → 422 →
    // interactive re-login prompt — while a verified canonical sat on the
    // server. The definitive rejection must instead serve the canonical blob
    // so the host overwrites its dead credentials and heals unattended.
    const apiKey = 'sk-bootstrap-dead-candidate';
    const db = createDbFake();
    const keyring = makeKeyring();
    db.tables.set(hostsTable, [hostRow(apiKey, { engines: 'codex,claude' })]);
    db.tables.set(versionsTable, []);
    db.tables.set(agentsDocuments, []);
    db.tables.set(clientConfigDocuments, []);
    db.tables.set(authEntries, []);

    const runnerValidation = createRunnerValidationService({ db: db as never, keyring });
    const canonicalStamp = '2026-07-10T09:00:00Z';
    const canonicalOauth = { accessToken: 'sk-ant-oat01-live', refreshToken: 'live-refresh' };
    const withFallback = runnerValidation.ensureAuthsFallback({ claudeAiOauth: canonicalOauth }, 'claude');
    const canonical = runnerValidation.canonicalizeAuthPayload(
      withFallback,
      runnerValidation.normalizeAuthEntries(withFallback, 'claude'),
      canonicalStamp,
'claude',
);
    const encoded = JSON.stringify(canonical);
    db.tables.set(authPayloads, [
      {
        id: 11,
        lastRefresh: canonicalStamp,
        sha256: createHash('sha256').update(encoded).digest('hex'),
        sourceHostId: null,
        createdAt: canonicalStamp,
        body: encrypt(encoded, keyring),
        verificationState: 'verified',
        verificationCheckedAt: canonicalStamp,
        verificationReason: null,
        engine: 'claude',
        accountId: null,
        generation: 1,
      },
    ]);
    db.tables.set(authCanonicalHeads, [{ engine: 'claude', payloadId: 11, generation: 1, updatedAt: '2026-07-10T09:00:00Z' }]);

    // Runner reachable and definitive: HTTP 200 {status:'fail'} — the probe
    // genuinely ran against the provider and the candidate did not work.
    const envWithRunner = {
      ...(env as Record<string, unknown>),
      AUTH_RUNNER_URL: 'https://runner.example/verify',
      AUTH_RUNNER_TIMEOUT: 2,
    } as typeof env;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            status: 'fail',
            reachable: true,
            definitive: true,
            reason: 'Failed to authenticate: OAuth session expired and could not be refreshed',
            auth_readback: 'updated',
            updated_auth: {},
          }),
      })),
    );

    const app = await buildHostApiTestApp({ db: asDatabase(db), env: envWithRunner, keyring });
    const r = await app.inject({
      method: 'POST',
      url: '/sync/bootstrap',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        engine: 'claude',
        include_auth: true,
        auth_digest: '2'.repeat(64),
        auth_candidate: {
          claudeAiOauth: { accessToken: 'sk-ant-oat01-dead', refreshToken: 'dead-refresh' },
        },
      }),
    });

    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload);
    assertContract('sync-bootstrap.schema.json', body);
    expect(body.auth.status).toBe('outdated');
    expect(body.auth.candidate_credential_rejected).toBe(true);
    expect(body.auth.candidate_rejected_definitive).toBe(true);
    // The verified canonical blob rides along so the host can heal.
    expect(body.auth.auth).toBeDefined();
    expect(body.auth.auth.claudeAiOauth.accessToken).toBe('sk-ant-oat01-live');
    // The dead candidate was not stored.
    expect(db.tables.get(authPayloads)!).toHaveLength(1);
    await app.close();
    vi.unstubAllGlobals();
  });

  it.each([
    {
      name: 'has no usable auth token',
      candidate: () => ({ last_refresh: new Date(Date.now() - 60_000).toISOString(), note: 'not auth' }),
    },
    {
      name: 'has an invalid last_refresh',
      candidate: () => ({
        last_refresh: 'not-an-rfc3339-timestamp',
        tokens: { access_token: 'syntactically-present' },
      }),
    },
  ])('marks a deterministic candidate rejection when it $name', async ({ candidate }) => {
    const apiKey = 'sk-bootstrap-malformed-candidate';
    const db = createDbFake();
    const keyring = makeKeyring();
    db.tables.set(hostsTable, [hostRow(apiKey)]);
    db.tables.set(versionsTable, []);
    db.tables.set(agentsDocuments, []);
    db.tables.set(clientConfigDocuments, []);
    db.tables.set(authEntries, []);
    seedVerifiedCodexCanonical(db, keyring);

    // No network request is needed for a syntactically invalid candidate, but
    // a configured runner lets retrieve preserve the stored verified verdict.
    const envWithRunner = {
      ...(env as Record<string, unknown>),
      AUTH_RUNNER_URL: 'https://runner.example/verify',
      AUTH_RUNNER_TIMEOUT: 2,
    } as typeof env;
    const app = await buildHostApiTestApp({ db: db as never, env: envWithRunner, keyring });
    const r = await app.inject({
      method: 'POST',
      url: '/sync/bootstrap',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        engine: 'codex',
        include_auth: true,
        auth_digest: '3'.repeat(64),
        auth_candidate: candidate(),
      }),
    });

    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload);
    expect(body.auth).toMatchObject({
      status: 'outdated',
      verification_state: 'verified',
      candidate_credential_rejected: true,
      candidate_rejected_definitive: true,
    });
    expect(body.auth.auth.auths['api.openai.com'].token).toBe('verified-token');
    expect(db.tables.get(authPayloads)!).toHaveLength(1);
    await app.close();
  });

  it('signals deterministic rejection without authorizing overwrite when no canonical is served', async () => {
    const apiKey = 'sk-bootstrap-malformed-no-canonical';
    const db = createDbFake();
    db.tables.set(hostsTable, [hostRow(apiKey)]);
    db.tables.set(versionsTable, []);
    db.tables.set(agentsDocuments, []);
    db.tables.set(clientConfigDocuments, []);
    db.tables.set(authPayloads, []);
    db.tables.set(authEntries, []);

    const app = await buildHostApiTestApp({ db: db as never, env, keyring: makeKeyring() });
    const r = await app.inject({
      method: 'POST',
      url: '/sync/bootstrap',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        engine: 'codex',
        include_auth: true,
        auth_candidate: { last_refresh: 'not-an-rfc3339-timestamp', note: 'not auth' },
      }),
    });

    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload);
    expect(body.auth.status).toBe('missing');
    expect(body.auth.auth).toBeUndefined();
    expect(body.auth.candidate_credential_rejected).toBe(true);
    expect(body.auth.candidate_rejected_definitive).toBeUndefined();
    await app.close();
  });

  it('lets an older valid client repair the selected failed canonical', async () => {
    const apiKey = 'sk-bootstrap-repair-failed';
    const db = createDbFake();
    const keyring = makeKeyring();
    db.tables.set(hostsTable, [hostRow(apiKey)]);
    db.tables.set(versionsTable, []);
    db.tables.set(agentsDocuments, []);
    db.tables.set(clientConfigDocuments, []);
    db.tables.set(authEntries, []);

    const validation = createRunnerValidationService({ db: db as never, keyring });
    const failedStamp = '2026-07-17T09:00:00Z';
    const failedSource = {
      last_refresh: failedStamp,
      tokens: { access_token: 'failed-token', refresh_token: 'failed-r' },
    };
    const failedWithAuths = validation.ensureAuthsFallback(failedSource, 'codex');
    const failedCanonical = validation.canonicalizeAuthPayload(
      failedWithAuths,
      validation.normalizeAuthEntries(failedWithAuths, 'codex'),
      failedStamp,
'codex',
);
    const failedBody = JSON.stringify(failedCanonical);
    db.tables.set(authPayloads, [
      {
        id: 1,
        lastRefresh: failedStamp,
        sha256: createHash('sha256').update(failedBody).digest('hex'),
        sourceHostId: null,
        createdAt: failedStamp,
        body: encrypt(failedBody, keyring),
        verificationState: 'failed',
        verificationCheckedAt: failedStamp,
        verificationReason: 'expired',
        engine: 'codex',
        accountId: null,
        generation: 1,
      },
    ]);
    db.tables.set(authCanonicalHeads, [
      { engine: 'codex', payloadId: 1, generation: 1, updatedAt: failedStamp },
    ]);
    const envWithRunner = {
      ...(env as Record<string, unknown>),
      AUTH_RUNNER_URL: 'https://runner.example/verify',
      AUTH_RUNNER_TIMEOUT: 2,
    } as typeof env;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ status: 'ok', reachable: true }), { status: 200 })),
    );
    const app = await buildHostApiTestApp({ db: asDatabase(db), env: envWithRunner, keyring });

    const r = await app.inject({
      method: 'POST',
      url: '/sync/bootstrap',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        engine: 'codex',
        account_id: 1,
        include_auth: true,
        auth_candidate: {
          last_refresh: '2026-07-17T08:00:00Z',
          tokens: { access_token: 'working-token', refresh_token: 'working-r' },
        },
      }),
    });

    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload);
    expect(body.auth.status).toBe('updated');
    expect(body.auth.verification_state).toBe('verified');
    expect(body.auth.auth.tokens.access_token).toBe('working-token');
    expect(Date.parse(body.auth.canonical_last_refresh)).toBeGreaterThan(Date.parse(failedStamp));
    expect((await validation.resolveCanonicalPayload('codex'))?.id).toBe(2);
    await app.close();
    vi.unstubAllGlobals();
  });

  it('omits content when digests match', async () => {
    const apiKey = 'sk-bootstrap-unchanged';
    const agentsBody = '# AGENTS.md\n';
    const configBody = 'model = "gpt-6-sol"\n';
    const agentsSha = createHash('sha256').update(agentsBody).digest('hex');
    const configSha = createHash('sha256').update(configBody).digest('hex');

    const db = createDbFake();
    db.tables.set(hostsTable, [hostRow(apiKey)]);
    db.tables.set(versionsTable, []);
    db.tables.set(agentsDocuments, [
      {
        id: 7,
        engine: 'codex',
        slug: 'main',
        body: agentsBody,
        sha256: agentsSha,
        size: agentsBody.length,
        createdAt: '2026-05-01T00:00:00Z',
        updatedAt: '2026-05-01T00:00:00Z',
      },
    ]);
    db.tables.set(clientConfigDocuments, [
      {
        id: 9,
        engine: 'codex',
        slug: 'main',
        body: configBody,
        sha256: configSha,
        size: configBody.length,
        settings: { orchestrator_mcp_enabled: true, mcp_servers: [] },
        createdAt: '2026-05-01T00:00:00Z',
        updatedAt: '2026-05-01T00:00:00Z',
      },
    ]);

    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });
    const first = await app.inject({
      method: 'POST',
      url: '/sync/bootstrap',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        engine: 'codex',
        include_auth: false,
        agents: 'stale-digest',
        config: configSha,
      }),
    });
    expect(first.statusCode).toBe(200);
    const firstBody = JSON.parse(first.payload);
    expect(firstBody.agents.status).toBe('updated');
    expect(firstBody.agents.sha256).toBe(
      createHash('sha256').update(String(firstBody.agents.content)).digest('hex'),
    );

    const r = await app.inject({
      method: 'POST',
      url: '/sync/bootstrap',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        engine: 'codex',
        include_auth: false,
        // The digest of the effective base + feature block is the comparison
        // key; the immutable canonical digest is intentionally not enough.
        agents: firstBody.agents.sha256,
        config: firstBody.config.sha256,
      }),
    });
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload);
    expect(body.agents.status).toBe('unchanged');
    expect(body.agents.content).toBeUndefined();
    expect(body.config.status).toBe('unchanged');
    expect(body.config.content).toBeUndefined();
    await app.close();
  });

  it('includes the compatible sessions block with sync-activity counts', async () => {
    const apiKey = 'sk-bootstrap-sessions';
    const db = createDbFake();
    db.tables.set(hostsTable, [hostRow(apiKey)]);
    db.tables.set(versionsTable, []);
    db.tables.set(agentsDocuments, []);
    db.tables.set(clientConfigDocuments, []);

    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });
    const r = await app.inject({
      method: 'POST',
      url: '/sync/bootstrap',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ engine: 'codex', include_auth: false }),
    });
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload);
    expect(body.sessions).toBeDefined();
    expect(typeof body.sessions.now).toBe('number');
    expect(typeof body.sessions.today).toBe('number');
    expect(typeof body.sessions.month).toBe('number');
    expect(body.sessions.now).toBeGreaterThanOrEqual(0);
    await app.close();
  });
});

describe('POST /sync/bootstrap include_content:false (communicator warm cache)', () => {
  it.each(['codex', 'claude', 'grok', 'kimi'] as const)('%s returns only the pre-exec blocks and renders no content', async (engine) => {
    const apiKey = 'sk-bootstrap-no-content';
    const db = createDbFake();
    db.tables.set(hostsTable, [hostRow(apiKey, { engines: 'codex,claude,grok,kimi' })]);
    db.tables.set(versionsTable, []);
    db.tables.set(mcpSessionTokens, []);
    db.tables.set(clientConfigDocuments, [{ id: 1, engine, body: '', sha256: 'no-content',
      settings: { orchestrator_mcp_enabled: true, mcp_servers: [] },
      createdAt: '2026-10-14T00:00:00Z', updatedAt: '2026-10-14T00:00:00Z' }]);
    const app = await buildHostApiTestApp({ db: db as never, env, keyring: makeKeyring() });
    try {
      const response = await app.inject({ method: 'POST', url: '/sync/bootstrap',
        headers: { authorization: `Bearer ${apiKey}`, 'x-wrapper-version': '0.9.81' },
        payload: { engine, include_auth: false, include_content: false } });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.content).toBe('omitted');
      expect(body.versions).toMatchObject({ engine });
      for (const key of ['agents', 'config', 'memory_routing', 'claude_artifacts', 'claude_settings',
        'claude_skills', 'grok_skills', 'sessions']) {
        expect(body).not.toHaveProperty(key);
      }
      // The renderers mint the MCP bearer; skipping them must mint nothing.
      expect(db.tables.get(mcpSessionTokens) ?? []).toHaveLength(0);

      const full = await app.inject({ method: 'POST', url: '/sync/bootstrap',
        headers: { authorization: `Bearer ${apiKey}`, 'x-wrapper-version': '0.9.81' },
        payload: { engine, include_auth: false } });
      expect(full.statusCode).toBe(200);
      expect(full.json().content).toBeUndefined();
      expect(full.json().agents).toBeDefined();
    } finally {
      await app.close();
    }
  });
});

describe('POST /sync/status periodic check-in', () => {
  it('reports an in-sync host against the published check-in contract', async () => {
    const apiKey = 'sk-status-in-sync';
    const db = createDbFake();
    const keyring = makeKeyring();
    const stamp = '2026-06-08T15:26:33Z';
    db.tables.set(hostsTable, [hostRow(apiKey, { lastRefresh: stamp })]);
    db.tables.set(versionsTable, []);
    db.tables.set(agentsDocuments, []);
    db.tables.set(clientConfigDocuments, []);
    db.tables.set(authEntries, []);
    seedVerifiedCodexCanonical(db, keyring, stamp);
    const canonicalDigest = db.tables.get(authPayloads)![0]!.sha256 as string;

    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring });
    const r = await app.inject({
      method: 'POST',
      url: '/sync/status',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        engine: 'codex',
        include_auth: true,
        last_refresh: stamp,
        auth_digest: canonicalDigest,
      }),
    });

    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload);
    assertContract('sync-status.schema.json', body);
    expect(body).toMatchObject({ status: 'ok', reasons: [], engine: 'codex', bootstrap: false });
    expect(body.auth.status).toBe('valid');
    expect(body.host_users).toEqual([]);
    await app.close();
  });
});

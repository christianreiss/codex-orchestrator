import * as installModule from '../../../src/services/install-token.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildHostApiTestApp } from '../../helpers/build-host-api-app.js';
import { createDbFake, asDatabase } from '../../helpers/db-fake.js';
import {
  hosts as hostsTable,
  installTokens,
  authSeedTokens,
  authPayloads,
  authEntries,
} from '../../../src/db/schema.js';
import { Keyring } from '../../../src/security/keyring.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { sha256Hex } from '../../../src/security/hash.js';

const env = {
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

const futureExpiry = new Date(Date.now() + 600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const pastExpiry = '2020-01-01T00:00:00Z';
const installToken = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
// Seed tokens are minted as randomBytes(32).toString('hex') → 64 hex chars.
// (A UUID here would pass the install-token regex and mask the seed-token
// matcher, which is exactly how the 64-hex-rejection bug slipped through.)
const seedToken = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('GET + POST /install/:token', () => {
  it.each(['codex', 'claude', 'grok', 'kimi'])('keeps a %s token retryable after script generation fails', async engine => {
    const db = createDbFake();
    db.tables.set(hostsTable, [{ id: 9, fqdn: 'retry.test', engines: engine, status: 'active' }]);
    db.tables.set(installTokens, [{ id: 1, token: installToken, hostId: 9, apiKey: 'sk-test', baseUrl: 'https://o.example', engine, expiresAt: futureExpiry, usedAt: null }]);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });
    const build = vi.spyOn(installModule, 'buildInstallerScript').mockImplementationOnce(() => { throw new Error('builder unavailable'); });
    try {
      const failed = await app.inject({ url: `/install/${installToken}` });
      expect(failed.headers['x-installer-error']).toBe('installer_build_failed');
      expect(db.tables.get(installTokens)![0]!.usedAt).toBeNull();
      build.mockRestore();
      expect((await app.inject({ url: `/install/${installToken}` })).headers['x-installer-error']).toBeUndefined();
      expect(db.tables.get(installTokens)![0]!.usedAt).toBeNull();
      expect((await app.inject({ method: 'POST', url: `/install/${installToken}` })).headers['x-installer-error']).toBeUndefined();
      expect(db.tables.get(installTokens)![0]!.usedAt).toBeTruthy();
      expect((await app.inject({ method: 'POST', url: `/install/${installToken}` })).headers['x-installer-error']).toBe('installer_used');
      expect((await app.inject({ url: `/install/${installToken}` })).headers['x-installer-error']).toBe('installer_used');
    } finally { await app.close(); }
  });
  it.each(['codex', 'claude', 'grok', 'kimi'])('refuses a stale %s token after host assignment changes', async engine => {
    const db = createDbFake();
    db.tables.set(hostsTable, [{ id: 9, fqdn: 'removed.test', engines: engine === 'codex' ? 'claude' : 'codex' }]);
    db.tables.set(installTokens, [{ id: 1, token: installToken, hostId: 9, apiKey: 'sk-test', baseUrl: 'https://o.example', engine, expiresAt: futureExpiry, usedAt: null }]);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });
    try {
      expect((await app.inject({ url: `/install/${installToken}` })).headers['x-installer-error']).toBe('engine_disabled');
      expect((await app.inject({ method: 'POST', url: `/install/${installToken}` })).headers['x-installer-error']).toBe('engine_disabled');
      expect(db.tables.get(installTokens)![0]!.usedAt).toBeNull();
    } finally { await app.close(); }
  });

  it('serves a credential-free launcher on GET and the claimed installer on POST', async () => {
    const db = createDbFake();
    db.tables.set(hostsTable, [
      {
        id: 9,
        fqdn: 'install.example',
        apiKey: 'sk-x',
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
        curlInsecure: 1,
        browserosMcpEnabled: 0, browserAccess: 1,
        configVersion: 0,
        wrapperCanary: 0, internalRole: null,
        apiKeyHash: null,
        lastRefresh: null,
        authDigest: null,
        ip4: null,
        ip6: null,
        clientVersion: null,
        clientVersionOverride: null,
        wrapperVersion: null,
        agentsDocumentIdOverride: null,
        insecureEnabledUntil: null,
        insecureGraceUntil: null,
        insecureWindowMinutes: null,
        expiresAt: null,
        lanePreference: null,
        modelOverride: null,
        reasoningEffortOverride: null,
        autoUpdateOverride: null,
        lastCronCheck: null,
        claudeClientVersion: null,
        claudeClientVersionOverride: null,
        claudeWrapperVersion: null,
        claudeAuthDigest: null,
        claudeModelOverride: null,
        claudeReasoningEffortOverride: null,
        claudeLastRefresh: null,
      },
    ]);
    db.tables.set(installTokens, [
      {
        id: 1,
        token: installToken,
        tokenEnc: null,
        hostId: 9,
        fqdn: 'install.example',
        apiKey: 'sk-install-foo',
        apiKeyEnc: null,
        baseUrl: 'https://o.example',
        expiresAt: futureExpiry,
        usedAt: null,
        createdAt: '2026-05-01T00:00:00Z',
        engine: 'codex',
      },
    ]);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });
    const events: Array<{ type: string; payload: unknown }> = [];
    const unsubscribe = wsPublisher.subscribe((e) => events.push({ type: e.type, payload: e.payload }));
    // GET is side-effect free: any number of fetches leave the token usable.
    for (const path of ['/install/', '/install/v2/']) {
      const launcher = await app.inject({ method: 'GET', url: `${path}${installToken}` });
      expect(launcher.statusCode).toBe(200);
      expect(launcher.headers['x-installer-error']).toBeUndefined();
      expect(launcher.headers['content-type']).toContain('text/x-shellscript');
      expect(launcher.payload).toContain('#!/bin/sh');
      expect(launcher.payload).toContain(`INSTALL_URL='https://o.example${path}${installToken}'`);
      expect(launcher.payload).toContain('-X POST "$INSTALL_URL"');
      expect(launcher.payload).toContain('preflight_checks');
      expect(launcher.payload).toContain('detect_truenas');
      expect(launcher.payload).toContain('TrueNAS CORE is not supported');
      expect(launcher.payload).toContain('CODEX_INSTALL_CURL_INSECURE=${CODEX_INSTALL_CURL_INSECURE:-1}');
      expect(launcher.payload).not.toContain('sk-install-foo');
    }
    expect(db.tables.get(installTokens)![0]!.usedAt).toBeNull();
    expect(events).toEqual([]);

    const r = await app.inject({ method: 'POST', url: `/install/${installToken}` });
    unsubscribe();
    expect(r.statusCode).toBe(200);
    expect(r.headers['x-installer-error']).toBeUndefined();
    // Consuming the token changes the host list's installer state.
    expect(events).toContainEqual({
      type: 'host.updated',
      payload: { id: 9, fqdn: 'install.example', engine: 'codex' },
    });
    expect(r.headers['content-type']).toContain('text/x-shellscript');
    expect(r.payload).toContain('#!/bin/sh');
    expect(r.payload).toContain('install.example');
    expect(r.payload).toContain('sk-install-foo');
    expect(r.payload).toContain('CODEX_INSTALL_CURL_INSECURE=${CODEX_INSTALL_CURL_INSECURE:-1}');
    // Token marked used
    const updated = db.tables.get(installTokens)![0]!;
    expect(updated.usedAt).toBeTruthy();
    await app.close();
  });

  it('serves the installer to exactly one of two concurrent claims', async () => {
    const db = createDbFake();
    db.tables.set(hostsTable, [{ id: 9, fqdn: 'race.test', engines: 'codex', status: 'active' }]);
    db.tables.set(installTokens, [{ id: 1, token: installToken, hostId: 9, apiKey: 'sk-race', baseUrl: 'https://o.example', engine: 'codex', expiresAt: futureExpiry, usedAt: null }]);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });
    try {
      const claim = () => app.inject({ method: 'POST', url: `/install/${installToken}` });
      const responses = await Promise.all([claim(), claim()]);
      const served = responses.filter((r) => r.payload.includes('sk-race'));
      expect(served).toHaveLength(1);
      expect(responses.map((r) => r.headers['x-installer-error'] ?? null).sort()).toEqual(['installer_used', null]);
    } finally { await app.close(); }
  });

  it('warns in the installer when the host IP binding refuses the claiming address, naming only that address', async () => {
    const seed = (hostOverrides: Record<string, unknown>) => {
      const db = createDbFake();
      db.tables.set(hostsTable, [{ id: 9, fqdn: 'bound.test', engines: 'claude', status: 'active', secure: 1, allowRoamingIps: 0, ip4: '10.1.2.33', ip6: '2001:db8::33', ...hostOverrides }]);
      db.tables.set(installTokens, [{ id: 1, token: installToken, hostId: 9, apiKey: 'sk-bound', baseUrl: 'https://o.example', engine: 'claude', expiresAt: futureExpiry, usedAt: null }]);
      return db;
    };
    const claim = async (db: ReturnType<typeof createDbFake>, ip: string) => {
      const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });
      try {
        const launcher = await app.inject({ url: `/install/${installToken}`, headers: { 'x-test-ip': ip } });
        const installer = await app.inject({ method: 'POST', url: `/install/${installToken}`, headers: { 'x-test-ip': ip } });
        return { launcher: launcher.payload, installer: installer.payload, error: installer.headers['x-installer-error'] };
      } finally { await app.close(); }
    };

    const refused = await claim(seed({}), '84.246.124.60');
    expect(refused.error).toBeUndefined();
    expect(refused.installer).toContain('sk-bound');
    expect(refused.installer).toContain("IP_BINDING_SEEN_IP='84.246.124.60'");
    expect(refused.installer).toContain('IP_BINDING_SEEN_FAMILY=IPv4');
    expect(refused.installer).toContain('Release IP binding');
    expect(refused.installer).toContain('allow roaming IPs');
    expect(refused.installer).toMatch(/^ui_header\nip_binding_notice\n/m);
    // The caller learns its own address, never the bound ones.
    expect(refused.installer).not.toContain('10.1.2.33');
    expect(refused.installer).not.toContain('2001:db8::33');
    // The credential-free launcher is unchanged.
    expect(refused.launcher).not.toContain('IP_BINDING');

    for (const [label, overrides, ip] of [
      ['the bound address', {}, '10.1.2.33'],
      ['a roaming host', { allowRoamingIps: 1 }, '84.246.124.60'],
      ['an unbound host', { ip4: null, ip6: null }, '84.246.124.60'],
    ] as const) {
      const ok = await claim(seed(overrides), ip);
      expect(ok.installer, label).toContain('sk-bound');
      expect(ok.installer, label).not.toContain('ip_binding_notice');
      expect(ok.installer, label).not.toContain('IP_BINDING_SEEN_IP');
    }
  });

  it('emits the complete fail-closed bootstrap for a dual-engine host', async () => {
    const db = createDbFake();
    db.tables.set(hostsTable, [
      {
        id: 10,
        fqdn: 'both.example',
        engines: 'codex,claude',
        status: 'active',
        curlInsecure: 0,
        apiKeyEnc: null,
      },
    ]);
    db.tables.set(installTokens, [
      {
        id: 2,
        token: installToken,
        tokenEnc: null,
        hostId: 10,
        fqdn: 'both.example',
        apiKey: 'sk-both-foo',
        apiKeyEnc: null,
        baseUrl: 'https://o.example',
        expiresAt: futureExpiry,
        usedAt: null,
        createdAt: '2026-07-19T00:00:00Z',
        engine: 'codex',
      },
    ]);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });
    const r = await app.inject({ method: 'POST', url: `/install/${installToken}` });
    expect(r.statusCode).toBe(200);
    expect(r.payload).toContain("INSTALL_LABEL='Codex + Claude'");
    expect(r.payload).toContain('NEEDS_CLAUDE=1');
    expect(r.payload).toContain('/wrapper/v2/config?engine=claude');
    expect(r.payload).toContain('target = os.path.join(bin_root, "cxx")');
    expect(r.payload).toContain('ln -s cxx "$ALIAS_TMP"');
    expect(r.payload).toContain('ui_result_ok "READY"');
    expect(r.payload).toContain('ui_result_fail "INCOMPLETE"');
    expect(r.payload).not.toContain('Done. Try:');
    await app.close();
  });

  it('resolves hashed installer tokens and decrypts the embedded api key', async () => {
    const db = createDbFake();
    const keyring = makeKeyring();
    const token = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const apiKey = 'sk-install-encrypted';
    db.tables.set(hostsTable, [
      {
        id: 9,
        fqdn: 'install.example',
        apiKey: sha256Hex(apiKey),
        apiKeyEnc: encrypt(apiKey, keyring),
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
        apiKeyHash: sha256Hex(apiKey),
        lastRefresh: null,
        authDigest: null,
        ip4: null,
        ip6: null,
        clientVersion: null,
        clientVersionOverride: null,
        wrapperVersion: null,
        agentsDocumentIdOverride: null,
        insecureEnabledUntil: null,
        insecureGraceUntil: null,
        insecureWindowMinutes: null,
        expiresAt: null,
        lanePreference: null,
        modelOverride: null,
        reasoningEffortOverride: null,
        autoUpdateOverride: null,
        lastCronCheck: null,
        claudeClientVersion: null,
        claudeClientVersionOverride: null,
        claudeWrapperVersion: null,
        claudeAuthDigest: null,
        claudeModelOverride: null,
        claudeReasoningEffortOverride: null,
        claudeLastRefresh: null,
      },
    ]);
    db.tables.set(installTokens, [
      {
        id: 1,
        token: sha256Hex(token),
        tokenEnc: encrypt(token, keyring),
        hostId: 9,
        fqdn: 'install.example',
        apiKey: sha256Hex(apiKey),
        apiKeyEnc: encrypt(apiKey, keyring),
        baseUrl: 'https://o.example',
        expiresAt: futureExpiry,
        usedAt: null,
        createdAt: '2026-05-01T00:00:00Z',
        engine: 'codex',
      },
    ]);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring });
    const launcher = await app.inject({ method: 'GET', url: `/install/${token}` });
    expect(launcher.payload).not.toContain(apiKey);
    expect(db.tables.get(installTokens)![0]!.usedAt).toBeNull();
    const r = await app.inject({ method: 'POST', url: `/install/${token}` });
    expect(r.statusCode).toBe(200);
    expect(r.payload).toContain(apiKey);
    expect(db.tables.get(installTokens)![0]!.usedAt).toBeTruthy();
    await app.close();
  });

  it('serves an unknown token as a 200 error script that curl -f still pipes to sh', async () => {
    const db = createDbFake();
    db.tables.set(installTokens, []);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });
    const r = await app.inject({
      method: 'GET',
      url: '/install/00000000-0000-0000-0000-000000000000',
    });
    expect(r.statusCode).toBe(200);
    expect(r.headers['x-installer-error']).toBe('installer_not_found');
    expect(r.headers['content-type']).toContain('text/x-shellscript');
    expect(r.payload).toContain('Installer not found');
    expect(r.payload).toContain('>&2');
    expect(r.payload).toContain('exit 1');
    await app.close();
  });

  it('serves an expired token as a 200 error script with its reason header', async () => {
    const db = createDbFake();
    db.tables.set(hostsTable, [
      {
        id: 9,
        fqdn: 'install.example',
        apiKey: 'k',
        status: 'active',
        secure: 1,
        allowRoamingIps: 0,
        apiCalls: 0,
        createdAt: 'x',
        updatedAt: 'x',
        engines: 'codex',
        vip: 0,
        curlInsecure: 0,
        browserosMcpEnabled: 0, browserAccess: 1,
        configVersion: 0,
        wrapperCanary: 0, internalRole: null,
        apiKeyHash: null,
        apiKeyEnc: null,
      },
    ]);
    db.tables.set(installTokens, [
      {
        id: 1,
        token: installToken,
        hostId: 9,
        fqdn: 'install.example',
        apiKey: 'sk',
        apiKeyEnc: null,
        baseUrl: 'https://o.example',
        expiresAt: pastExpiry,
        usedAt: null,
        createdAt: '2026-05-01T00:00:00Z',
        engine: 'codex',
      },
    ]);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });
    const r = await app.inject({ method: 'GET', url: `/install/${installToken}` });
    expect(r.statusCode).toBe(200);
    expect(r.headers['x-installer-error']).toBe('installer_expired');
    expect(r.payload).toContain('Installer expired');
    expect(r.payload).toContain('exit 1');
    // An expired token is not consumed, so nothing changed for the console.
    expect(db.tables.get(installTokens)![0]!.usedAt).toBeNull();
    await app.close();
  });
});

describe('installer routes over a real socket', () => {
  // `inject` never reaches node's ServerResponse, so it cannot see the second
  // send that used to throw an uncaught ERR_HTTP_HEADERS_SENT and kill the API.
  it.each([`/install/${installToken}`, `/install/v2/${installToken}`, `/seed/auth/${seedToken}`])('answers GET %s once and keeps the process alive', async url => {
    const uncaught: unknown[] = [];
    const record = (err: unknown) => void uncaught.push(err);
    process.on('uncaughtException', record);
    process.on('unhandledRejection', record);
    // The production owner-response boundary awaits in onSend, so the handler's
    // promise settles while the first send is still in flight.
    const slowOnSend = (a: { addHook: (name: 'onSend', fn: (...args: any[]) => Promise<unknown>) => void }) =>
      a.addHook('onSend', async (_req, _reply, payload) => (await new Promise(resolve => setTimeout(resolve, 20)), payload));
    const app = await buildHostApiTestApp({ db: asDatabase(createDbFake()), env, keyring: makeKeyring(), configure: slowOnSend });
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const { port } = app.server.address() as { port: number };
      const res = await fetch(`http://127.0.0.1:${port}${url}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('x-installer-error') ?? res.headers.get('x-seed-error')).toBeTruthy();
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', record);
      process.off('unhandledRejection', record);
      await app.close();
    }
  });
});

describe('GET /seed/auth/:token errors', () => {
  it('serves an unknown seed token as a 200 error script with its reason header', async () => {
    const db = createDbFake();
    db.tables.set(authSeedTokens, []);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });
    const r = await app.inject({ method: 'GET', url: `/seed/auth/${seedToken}` });
    expect(r.statusCode).toBe(200);
    expect(r.headers['x-installer-error']).toBe('seed_not_found');
    expect(r.headers['content-type']).toContain('text/x-shellscript');
    expect(r.payload).toContain('Seed token not found');
    expect(r.payload).toContain('exit 1');
    await app.close();
  });
});

describe('POST /seed/auth/:token', () => {
  it('persists a canonical auth payload and marks the seed token used', async () => {
    const db = createDbFake();
    db.tables.set(authSeedTokens, [
      {
        id: 5,
        token: seedToken,
        tokenEnc: null,
        baseUrl: 'https://o.example',
        engine: 'codex',
        expiresAt: futureExpiry,
        usedAt: null,
        createdAt: '2026-05-01T00:00:00Z',
      },
    ]);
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
      url: `/seed/auth/${seedToken}`,
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({
        last_refresh: '2026-05-17T00:00:00Z',
        auths: { 'api.openai.com': { token: 'sk-valid-seed-token', token_type: 'bearer' } },
      }),
    });
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload);
    // The standard envelope spreads our object atop {status:'ok'}; since our
    // body already carries status:'updated', that wins. Both are valid.
    expect(['ok', 'updated']).toContain(body.status);
    expect(body.canonical_digest).toMatch(/^[a-f0-9]{64}$/);
    expect(db.tables.get(authPayloads)!.length).toBe(1);
    expect(db.tables.get(authEntries)!.length).toBe(0);
    expect(db.tables.get(authSeedTokens)![0]!.usedAt).toBeTruthy();
    await app.close();
  });

  it('accepts exactly one of two concurrent requests for the same seed token', async () => {
    const db = createDbFake();
    db.tables.set(authSeedTokens, [
      {
        id: 5,
        token: seedToken,
        tokenEnc: null,
        baseUrl: null,
        engine: 'codex',
        expiresAt: futureExpiry,
        usedAt: null,
        createdAt: '2026-05-01T00:00:00Z',
      },
    ]);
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
    const request = () =>
      app.inject({
        method: 'POST',
        url: `/seed/auth/${seedToken}`,
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({
          last_refresh: '2026-05-17T00:00:00Z',
          auths: {
            'api.openai.com': { token: 'sk-valid-concurrent-seed-token', token_type: 'bearer' },
          },
        }),
      });

    const responses = await Promise.all([request(), request()]);
    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 410]);
    expect(db.tables.get(authPayloads)).toHaveLength(1);
    expect(db.tables.get(authSeedTokens)![0]!.usedAt).not.toBeNull();
    await app.close();
  });

  it('rejects a non-object body', async () => {
    const db = createDbFake();
    db.tables.set(authSeedTokens, [
      {
        id: 5,
        token: seedToken,
        baseUrl: null,
        engine: 'codex',
        expiresAt: futureExpiry,
        usedAt: null,
        createdAt: '2026-05-01T00:00:00Z',
      },
    ]);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });
    const r = await app.inject({
      method: 'POST',
      url: `/seed/auth/${seedToken}`,
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify(null),
    });
    expect(r.statusCode).toBe(422);
    expect(db.tables.get(authSeedTokens)![0]!.usedAt).toBeNull();
    await app.close();
  });

  it('releases the seed token when canonical validation/store fails', async () => {
    const db = createDbFake();
    db.tables.set(authSeedTokens, [
      {
        id: 5,
        token: seedToken,
        tokenEnc: null,
        baseUrl: null,
        engine: 'codex',
        expiresAt: futureExpiry,
        usedAt: null,
        createdAt: '2026-05-01T00:00:00Z',
      },
    ]);
    db.tables.set(authPayloads, []);
    db.tables.set(authEntries, []);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });
    const r = await app.inject({
      method: 'POST',
      url: `/seed/auth/${seedToken}`,
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ poem: 'not credentials' }),
    });
    expect(r.statusCode).toBe(422);
    expect(db.tables.get(authSeedTokens)![0]!.usedAt).toBeNull();
    expect(db.tables.get(authPayloads)).toHaveLength(0);
    await app.close();
  });

  it('releases the seed token when a valid candidate hits a transient runner outage', async () => {
    const db = createDbFake();
    db.tables.set(authSeedTokens, [
      {
        id: 5,
        token: seedToken,
        tokenEnc: null,
        baseUrl: null,
        engine: 'codex',
        expiresAt: futureExpiry,
        usedAt: null,
        createdAt: '2026-05-01T00:00:00Z',
      },
    ]);
    db.tables.set(authPayloads, []);
    db.tables.set(authEntries, []);
    const envWithRunner = {
      ...(env as Record<string, unknown>),
      AUTH_RUNNER_URL: 'https://runner.example/verify',
      AUTH_RUNNER_TIMEOUT: 2,
    } as typeof env;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('runner unavailable');
      }),
    );
    const app = await buildHostApiTestApp({ db: asDatabase(db), env: envWithRunner, keyring: makeKeyring() });

    const r = await app.inject({
      method: 'POST',
      url: `/seed/auth/${seedToken}`,
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({
        last_refresh: '2026-05-17T00:00:00Z',
        auths: { 'api.openai.com': { token: 'sk-valid-candidate', token_type: 'bearer' } },
      }),
    });

    expect(r.statusCode).toBe(503);
    expect(db.tables.get(authSeedTokens)![0]!.usedAt).toBeNull();
    expect(db.tables.get(authPayloads)).toHaveLength(0);
    await app.close();
  });

  it('keeps the seed token consumed when runner rotation was retained pending', async () => {
    const db = createDbFake();
    db.tables.set(authSeedTokens, [
      {
        id: 5,
        token: seedToken,
        tokenEnc: null,
        baseUrl: null,
        engine: 'codex',
        expiresAt: futureExpiry,
        usedAt: null,
        createdAt: '2026-05-01T00:00:00Z',
      },
    ]);
    db.tables.set(authPayloads, []);
    db.tables.set(authEntries, []);
    const envWithRunner = {
      ...(env as Record<string, unknown>),
      AUTH_RUNNER_URL: 'https://runner.example/verify',
      AUTH_RUNNER_TIMEOUT: 2,
    } as typeof env;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              status: 'fail',
              reachable: false,
              definitive: false,
              reason: 'CLI timed out after refresh',
              auth_readback: 'updated',
              updated_auth: {
                last_refresh: '2026-05-17T00:00:00Z',
                tokens: { access_token: 'sk-retained-pending-seed-token' },
              },
            }),
            { status: 200 },
          ),
      ),
    );
    const app = await buildHostApiTestApp({ db: asDatabase(db), env: envWithRunner, keyring: makeKeyring() });

    const r = await app.inject({
      method: 'POST',
      url: `/seed/auth/${seedToken}`,
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({
        last_refresh: '2026-05-17T00:00:00Z',
        tokens: { access_token: 'sk-original-valid-seed-token' },
      }),
    });

    expect(r.statusCode).toBe(503);
    expect(r.json().code).toBe('runner_updated_auth_invalid');
    expect(db.tables.get(authSeedTokens)![0]!.usedAt).not.toBeNull();
    expect(db.tables.get(authPayloads)).toHaveLength(1);
    expect(db.tables.get(authPayloads)![0]!.verificationState).toBe('pending');
    await app.close();
  });
});

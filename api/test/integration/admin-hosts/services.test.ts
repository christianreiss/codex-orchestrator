/**
 * Service-level integration tests for the admin-hosts services: they run on a
 * control-plane owner over in-memory tables and judge the rows it stored.
 */
import { createHash } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import {
  adminEvents,
  hosts,
  insecureAuthRequests,
  insecureDomainAllows,
  installTokens,
  logs,
} from '../../../src/db/schema.js';
import { createDbFake, type DbFake } from '../../helpers/db-fake.js';
import { addRow, changeRow, storedRow } from '../../helpers/owner-rows.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { HostManagementService } from '../../../src/services/host-management.js';
import { rescueToken } from '../../../src/services/rescue-identity.js';
import { InsecureWindowAdminService } from '../../../src/services/insecure-window-admin.js';
import { makeAdminEventsWriter } from '../../../src/services/admin-events-writer.js';
import { decrypt as sboxDecrypt } from '../../../src/security/secret-box.js';
import { ENGINE_CLAUDE, ENGINE_CODEX } from '../../../src/util/engine.js';
import type { Database } from '../../../src/db/client.js';
import type { Env } from '../../../src/env.js';

function buildEnv(): Env {
  return {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    LISTEN_HOST: '0.0.0.0',
    LISTEN_PORT: 8080,
    LOG_LEVEL: 'silent',
    LOG_PRETTY: false,
    STATIC_ROOT: '/tmp',
    DB_HOST: 'mysql',
    DB_PORT: 3306,
    DB_DATABASE: 'test',
    DB_USERNAME: 'test',
    DB_PASSWORD: 'test',
    DB_CHARSET: 'utf8mb4',
    DB_POOL_SIZE: 10,
    ADMIN_SESSION_COOKIE: 'codex_admin_session',
    ADMIN_SESSION_TTL_MINUTES: 720,
    ADMIN_WS_ENABLED: false,
    ADMIN_WS_HEARTBEAT_SECONDS: 30,
    ADMIN_WS_BACKLOG_LIMIT: 200,
    ADMIN_WEBAUTHN_RP_NAME: 'test',
    PUBLIC_BASE_URL: 'https://orch.example.com',
    PUBLIC_BASE_URL_REQUIRED: true,
    TRUST_X_FORWARDED: false,
    TRUSTED_PROXY_CIDRS: '',
    MCP_ALLOW_REQUEST_HOST_ORIGIN: false,
    INSECURE_GRACE_MINUTES: 60,
    RUN_MIGRATIONS_ON_BOOT: false,
    DEFAULT_HOST_ENGINES: 'codex',
    CHATGPT_USAGE_CRON_INTERVAL: 3600,
    AUTH_RUNNER_IP_BYPASS: false,
    AUTH_RUNNER_BYPASS_SUBNETS: '',
    AUTH_SEED_TOKEN_TTL_SECONDS: 900,
    AUTH_RUNNER_TIMEOUT: 8,
    SMTP_SECURE: false,
  } as Env;
}

const keyring = testKeyring();

function hostManagement(env: Env = buildEnv()) {
  const fake = createDbFake();
  const db = fake as unknown as Database;
  return { fake, svc: new HostManagementService({ db, env, keyring, events: makeAdminEventsWriter(db) }) };
}

/** Rows as stored, in insertion order. */
const rows = (fake: DbFake, table: unknown) => fake.tables.get(table) ?? [];

function seedHost(fake: DbFake, values: Partial<typeof hosts.$inferInsert>) {
  const list = rows(fake, hosts);
  const id = list.length + 1;
  fake.tables.set(hosts, [
    ...list,
    storedRow(hosts, {
      id,
      fqdn: 'host.example.com',
      apiKey: `key-${id}`,
      apiKeyHash: `key-${id}`,
      status: 'active',
      createdAt: '2024-01-01',
      updatedAt: '2024-01-01',
      ...values,
    }),
  ]);
}

function seedRequest(fake: DbFake, values: Partial<typeof insecureAuthRequests.$inferInsert> = {}) {
  const list = rows(fake, insecureAuthRequests);
  const at = new Date().toISOString();
  fake.tables.set(insecureAuthRequests, [
    ...list,
    storedRow(insecureAuthRequests, {
      id: list.length + 1,
      hostId: 1,
      status: 'pending',
      requestedAt: at,
      updatedAt: at,
      engine: 'codex',
      ...values,
    }),
  ]);
}

describe('HostManagementService.register', () => {
  it.each(['codex', 'claude', 'grok', 'kimi'] as const)('retains prior tokens when a disabled %s installer mint is rejected', async engine => {
    const { fake, svc } = hostManagement();
    const registered = await svc.register({ fqdn: `mint-${engine}.test`, engines: ['codex', 'claude', 'grok', 'kimi'] });
    const previous = structuredClone(rows(fake, installTokens));
    await addRow(fake, 'versions', { name: `${engine}_engine_disabled`, version: '1', updatedAt: '2024-01-01' });
    await expect(svc.mintInstaller(registered.host.id, [engine])).rejects.toMatchObject({ code: 'engine_disabled' });
    expect(rows(fake, installTokens)).toEqual(previous);
  });
  it.each(['codex', 'claude', 'grok', 'kimi'] as const)('revokes tokens after %s assignment removal and final host deletion', async engine => {
    const { fake, svc } = hostManagement();
    const registered = await svc.register({ fqdn: `remove-${engine}.test`, engines: ['codex', 'claude', 'grok', 'kimi'] });
    await svc.setEngines(registered.host.id, engine === 'codex' ? ['claude'] : ['codex']);
    expect(rows(fake, installTokens)).toEqual([]);
    await svc.mintInstaller(registered.host.id);
    expect(rows(fake, installTokens)).toHaveLength(1);
    await svc.delete(registered.host.id);
    expect(rows(fake, installTokens)).toEqual([]);
  });

  it('creates a new host with hashed + encrypted api_key on first call', async () => {
    const { fake, svc } = hostManagement();

    const out = await svc.register({ fqdn: 'a.example.com', secure: true });
    expect(out.host.id).toBeGreaterThan(0);
    expect(out.apiKeyPlain).toMatch(/^sk-codex-[0-9a-f]{64}$/);
    expect(out.installer.token).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

    const stored = rows(fake, hosts);
    expect(stored).toHaveLength(1);
    const h = stored[0]!;
    // Hash matches sha256(apiKeyPlain)
    const expectedHash = createHash('sha256').update(out.apiKeyPlain).digest('hex');
    expect(h.apiKeyHash).toBe(expectedHash);
    expect(h.apiKey).toBe(expectedHash); // legacy column also stores hash
    // Encrypted envelope decrypts back to the plaintext
    expect(typeof h.apiKeyEnc).toBe('string');
    const decoded = sboxDecrypt(h.apiKeyEnc as string, keyring);
    expect(decoded).toBe(out.apiKeyPlain);
  });

  it('rotates the api_key on re-register and keeps a single install token', async () => {
    const { fake, svc } = hostManagement();

    const first = await svc.register({ fqdn: 'rotate.example.com', secure: true });
    const second = await svc.register({ fqdn: 'rotate.example.com', secure: true });

    expect(first.apiKeyPlain).not.toBe(second.apiKeyPlain);
    expect(rows(fake, hosts)).toHaveLength(1);
    // Token table contains only the latest token
    expect(rows(fake, installTokens)).toHaveLength(1);
  });

  it('mints an installer for an existing host without rotating the api key', async () => {
    const { fake, svc } = hostManagement();

    const first = await svc.register({
      fqdn: 'mint.example.com',
      secure: true,
      engines: [ENGINE_CODEX, ENGINE_CLAUDE],
    });
    const originalHash = rows(fake, hosts)[0]!.apiKeyHash;
    const minted = await svc.mintInstaller(first.host.id);

    expect(minted.host.id).toBe(first.host.id);
    expect(minted.installer.mode).toBe('both');
    expect(minted.installer.command).toContain('/install/');
    expect(rows(fake, hosts)[0]!.apiKeyHash).toBe(originalHash);
    expect(rows(fake, installTokens)).toHaveLength(1);
    expect(rows(fake, adminEvents).some((e) => e.type === 'host.installer.minted')).toBe(true);
  });

  it('issues the media identity of a rescue host without its API key; renewing the key replaces it', async () => {
    const { fake, svc } = hostManagement({ ...buildEnv(), PUBLIC_BASE_URL: 'https://orch.example.com/' });
    const { host, apiKeyPlain } = await svc.register({ fqdn: 'rescue-owl', secure: false });

    const identity = await svc.issueRescueIdentity(host.id);
    expect(identity).toEqual({ host: 'rescue-owl', base_url: 'https://orch.example.com', token: rescueToken(host.id, apiKeyPlain) });
    expect(JSON.stringify(identity)).not.toContain(apiKeyPlain);
    expect(await svc.issueRescueIdentity(host.id)).toEqual(identity);
    const issued = rows(fake, adminEvents).filter((e) => e.type === 'host.rescue_identity.issued');
    expect(issued).toHaveLength(2);
    expect(issued[0]).toMatchObject({ hostId: host.id, payload: { host_id: host.id, fqdn: 'rescue-owl' } });
    // Neither the token nor the key it derives from is written down anywhere.
    const written = JSON.stringify([...fake.tables.values()]);
    expect(written).not.toContain(identity.token);
    expect(written).not.toContain(apiKeyPlain);

    const renewed = await svc.rotateKey(host.id, 'rescue-owl');
    const next = await svc.issueRescueIdentity(host.id);
    expect(next.token).toBe(rescueToken(host.id, renewed.apiKeyPlain));
    expect(next.token).not.toBe(identity.token);
  });

  it('refuses a media identity for every other host and for a key it cannot read', async () => {
    const { fake, svc } = hostManagement();
    const ordinary = await svc.register({ fqdn: 'ordinary.example.com', secure: false });
    const trusted = await svc.register({ fqdn: 'rescue-owl', secure: true });
    const vip = await svc.register({ fqdn: 'rescue-dalason', secure: false, vip: true });
    for (const { host } of [ordinary, trusted, vip])
      await expect(svc.issueRescueIdentity(host.id), host.fqdn).rejects.toMatchObject({ status: 409, code: 'rescue_media_host_required' });
    await expect(svc.issueRescueIdentity(999)).rejects.toMatchObject({ status: 404 });

    const unreadable = await svc.register({ fqdn: 'rescue-glacier', secure: false });
    fake.tables.set(hosts, rows(fake, hosts).map((row) => (row.id === unreadable.host.id ? { ...row, apiKeyEnc: null } : row)));
    await expect(svc.issueRescueIdentity(unreadable.host.id)).rejects.toMatchObject({ status: 409, code: 'host_api_key_unavailable' });
    expect(rows(fake, adminEvents).some((e) => e.type === 'host.rescue_identity.issued')).toBe(false);
  });

  it('unions caller-supplied engines with the host row and persists the result', async () => {
    const { fake, svc } = hostManagement();

    // Host starts as codex-only.
    const first = await svc.register({
      fqdn: 'engines.example.com',
      secure: true,
      engines: [ENGINE_CODEX],
    });
    expect(rows(fake, hosts)[0]!.engines).toBe('codex');

    // Operator requests adding Claude → union is codex,claude.
    const minted = await svc.mintInstaller(first.host.id, [ENGINE_CLAUDE]);
    expect(minted.installer.mode).toBe('both');
    expect(rows(fake, hosts)[0]!.engines).toBe('codex,claude');
    // engines_changed audit log appears alongside install_token.create.
    const logKinds = rows(fake, logs).map((l) => l.action);
    expect(logKinds).toContain('admin.host.engines_added');
  });

  it('is a no-op on the engines column when the requested engines are already present', async () => {
    const { fake, svc } = hostManagement();

    const first = await svc.register({
      fqdn: 'noop.example.com',
      secure: true,
      engines: [ENGINE_CODEX, ENGINE_CLAUDE],
    });
    await svc.mintInstaller(first.host.id, [ENGINE_CODEX]);
    expect(rows(fake, hosts)[0]!.engines).toBe('codex,claude');
    const logKinds = rows(fake, logs).map((l) => l.action);
    expect(logKinds).not.toContain('admin.host.engines_added');
  });

  it('sets the complete host engine switch list and rejects empty lists', async () => {
    const { fake, svc } = hostManagement();

    const first = await svc.register({
      fqdn: 'switch.example.com',
      secure: true,
      engines: [ENGINE_CODEX, ENGINE_CLAUDE],
    });
    await svc.setEngines(first.host.id, [ENGINE_CLAUDE]);
    expect(rows(fake, hosts)[0]!.engines).toBe('claude');
    expect(rows(fake, logs).map((l) => l.action)).toContain('admin.host.engines');

    await expect(svc.setEngines(first.host.id, [])).rejects.toThrow(/engines must contain/);
  });

  it('targets the explicitly-requested engine for the installer script (dual-engine install fix)', async () => {
    const { fake, svc } = hostManagement();

    // Existing codex host. The host-detail "Claude" button sends [claude].
    const first = await svc.register({ fqdn: 'dual.example.com', secure: true, engines: [ENGINE_CODEX] });

    // Pre-fix the token engine was forced to codex (codex-wins) even when the
    // operator asked for claude — so the script installed cdx and there was no
    // supported way to install clx on a codex host.
    await svc.mintInstaller(first.host.id, [ENGINE_CLAUDE]);
    expect(rows(fake, installTokens).at(-1)!.engine).toBe('claude');

    // Requesting codex on the now-dual host yields a codex installer.
    await svc.mintInstaller(first.host.id, [ENGINE_CODEX]);
    expect(rows(fake, installTokens).at(-1)!.engine).toBe('codex');

    // No explicit request → codex-when-present default (unchanged behaviour).
    await svc.mintInstaller(first.host.id);
    expect(rows(fake, installTokens).at(-1)!.engine).toBe('codex');
  });

  it('opens a provisioning window when secure=false', async () => {
    const { fake, svc } = hostManagement();

    const out = await svc.register({ fqdn: 'open.example.com', secure: false });
    const h = rows(fake, hosts).find((r) => r.id === out.host.id)!;
    expect(h.secure).toBe(0);
    expect(h.insecureEnabledUntil).toBeInstanceOf(Date);
    expect(h.insecureWindowMinutes).toBeGreaterThan(0);
  });

  it('returns a curl -k installer command for curl-insecure hosts', async () => {
    const { svc } = hostManagement();

    const out = await svc.register({ fqdn: 'curl-insecure.example.com', curl_insecure: true });

    expect(out.host.curlInsecure).toBe(1);
    expect(out.installer.command).toContain('curl -k -fsSL https://orch.example.com/install/');
    expect(out.installer.command).toContain('| CODEX_INSTALL_CURL_INSECURE=1 sh');
  });

  it('applies curl-insecure overrides before minting an existing-host installer', async () => {
    const { fake, svc } = hostManagement();

    const registered = await svc.register({ fqdn: 'mint-curl-insecure.example.com' });

    const minted = await svc.mintInstaller(registered.host.id, undefined, { curlInsecure: true });

    expect(minted.host.curlInsecure).toBe(1);
    expect(rows(fake, hosts)[0]!.curlInsecure).toBe(1);
    expect(minted.installer.command).toContain('curl -k -fsSL https://orch.example.com/install/');
    expect(minted.installer.command).toContain('| CODEX_INSTALL_CURL_INSECURE=1 sh');
  });

  it('publishes a host.created event with the correct payload', async () => {
    const { fake, svc } = hostManagement();

    await svc.register({ fqdn: 'pub.example.com', secure: true });
    const evt = rows(fake, adminEvents);
    expect(evt.some((e) => e.type === 'host.created')).toBe(true);
  });

  it('deletes a host and writes a non-FK admin event', async () => {
    const { fake, svc } = hostManagement();

    const out = await svc.register({ fqdn: 'delete.example.com', secure: true });
    await svc.delete(out.host.id);

    expect(rows(fake, hosts)).toHaveLength(0);
    const event = rows(fake, adminEvents).find((e) => e.type === 'host.deleted');
    expect(event?.hostId).toBeNull();
    expect(event?.payload).toMatchObject({ host_id: out.host.id, fqdn: 'delete.example.com' });
  });
});

describe('HostManagementService.setSecure', () => {
  it('clears insecureEnabledUntil and writes a grace window when re-securing', async () => {
    const { fake, svc } = hostManagement({ ...buildEnv(), INSECURE_GRACE_MINUTES: 30 });

    // Seed an insecure host with a live insecure window
    const future = new Date(Date.now() + 30 * 60_000);
    seedHost(fake, { fqdn: 'x.example.com', secure: 0, insecureEnabledUntil: future, insecureWindowMinutes: 30 });

    const host = await svc.setSecure(1, true);
    expect(host.secure).toBe(1);
    expect(host.insecureEnabledUntil).toBeNull();
    // Grace was set
    expect(host.insecureGraceUntil).toBeInstanceOf(Date);
    const graceDelta = (host.insecureGraceUntil as Date).getTime() - Date.now();
    expect(graceDelta).toBeGreaterThan(25 * 60_000);
    expect(graceDelta).toBeLessThan(35 * 60_000);
  });

  it('never grants a grace window longer than the insecure window maximum', async () => {
    const { fake, svc } = hostManagement({ ...buildEnv(), INSECURE_GRACE_MINUTES: 100_000 });
    seedHost(fake, { fqdn: 'z.example.com', secure: 0, insecureEnabledUntil: new Date(Date.now() + 60_000), insecureWindowMinutes: 30 });

    const host = await svc.setSecure(1, true);
    const minutes = ((host.insecureGraceUntil as Date).getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(479);
    expect(minutes).toBeLessThanOrEqual(480);
  });

  it('clears both windows when re-securing a host with no open window', async () => {
    const { fake, svc } = hostManagement();

    seedHost(fake, { fqdn: 'y.example.com', secure: 0, insecureEnabledUntil: null, insecureGraceUntil: null });

    const host = await svc.setSecure(1, true);
    expect(host.insecureEnabledUntil).toBeNull();
    expect(host.insecureGraceUntil).toBeNull();
  });
});

describe('HostManagementService.releaseIpBinding', () => {
  it('clears both address families, preserves host policy, and records the released addresses', async () => {
    const { fake, svc } = hostManagement();
    seedHost(fake, { fqdn: 'move.example.com', secure: 1, allowRoamingIps: 0, ip4: '198.51.100.10', ip6: '2001:db8::10' });

    const host = await svc.releaseIpBinding(1);

    expect(host.ip4).toBeNull();
    expect(host.ip6).toBeNull();
    expect(host.secure).toBe(1);
    expect(host.allowRoamingIps).toBe(0);
    expect(rows(fake, logs).find((row) => row.action === 'admin.host.ip_binding_released')?.details).toContain(
      '198.51.100.10',
    );
    expect(rows(fake, adminEvents).find((row) => row.type === 'host.updated')?.payload).toMatchObject({
      host_id: 1,
      previous_ip4: '198.51.100.10',
      previous_ip6: '2001:db8::10',
    });
  });
});

describe('HostManagementService.keepTemporaryHost', () => {
  it('clears the expiry of a temporary host and records who kept it', async () => {
    const { fake, svc } = hostManagement();
    seedHost(fake, { fqdn: 'vm.example.org', expiresAt: new Date(Date.now() + 3_600_000).toISOString() });

    const host = await svc.keepTemporaryHost(1);

    expect(host.expiresAt).toBeNull();
    expect(rows(fake, hosts)[0]?.expiresAt).toBeNull();
    expect(rows(fake, logs).find((row) => row.action === 'admin.host.temporary')?.details).toContain('"temporary":false');
    expect(rows(fake, adminEvents).find((row) => row.type === 'host.updated')?.payload).toMatchObject({ host_id: 1, temporary: false });
  });

  it('leaves a host that is not temporary alone', async () => {
    const { fake, svc } = hostManagement();
    seedHost(fake, { expiresAt: null });
    expect((await svc.keepTemporaryHost(1)).expiresAt).toBeNull();
    expect(rows(fake, logs).find((row) => row.action === 'admin.host.temporary')).toBeUndefined();
  });

  it('refuses a host already past its expiry', async () => {
    const { fake, svc } = hostManagement();
    const expiresAt = new Date(Date.now() - 1_000).toISOString();
    seedHost(fake, { expiresAt });
    await expect(svc.keepTemporaryHost(1)).rejects.toMatchObject({ code: 'host_expired' });
    expect(rows(fake, hosts)[0]?.expiresAt).toBe(expiresAt);
  });
});

describe('HostManagementService version overrides', () => {
  it('rejects non-semver codex selections', async () => {
    const { fake, svc } = hostManagement();
    seedHost(fake, { fqdn: 'z.example.com', secure: 1 });
    await expect(svc.setVersionOverride(1, 'codex', 'latest')).rejects.toThrow(/semantic version/);
    await expect(svc.setVersionOverride(1, 'claude', 'latest')).rejects.toThrow(/semantic version/);
  });

  it('accepts a normalized v-prefixed semver', async () => {
    const { fake, svc } = hostManagement();
    seedHost(fake, { fqdn: 'z.example.com', secure: 1 });
    const host = await svc.setVersionOverride(1, 'codex', 'v0.125.0');
    expect(host.clientVersionOverride).toBe('0.125.0');
  });
});

describe('InsecureWindowAdminService', () => {
  function setup() {
    const fake = createDbFake();
    const db = fake as unknown as Database;
    return { fake, svc: new InsecureWindowAdminService({ db, env: buildEnv(), events: makeAdminEventsWriter(db) }) };
  }

  it('enable opens a window and writes insecure.requested', async () => {
    const { fake, svc } = setup();
    seedHost(fake, { fqdn: 'enable.example.com', secure: 0 });
    const host = await svc.enable(1, 45);
    expect(host.insecureEnabledUntil).toBeInstanceOf(Date);
    expect(host.insecureWindowMinutes).toBe(45);
    const events = rows(fake, adminEvents);
    expect(events.some((e) => e.type === 'insecure.requested')).toBe(true);
  });

  it('disable clears windows', async () => {
    const { fake, svc } = setup();
    seedHost(fake, { fqdn: 'd.example.com', secure: 0, insecureEnabledUntil: new Date(Date.now() + 60_000), insecureGraceUntil: new Date(Date.now() + 90_000) });
    const host = await svc.disable(1);
    expect(host.insecureEnabledUntil).toBeNull();
    expect(host.insecureGraceUntil).toBeNull();
  });

  it('enable refuses to open a window on a secure host', async () => {
    const { fake, svc } = setup();
    seedHost(fake, { fqdn: 'sec.example.com', secure: 1 });
    await expect(svc.enable(1, 30)).rejects.toThrow(/secure/);
  });

  it('enable extends an existing window from its enabledUntil baseline', async () => {
    const { fake, svc } = setup();
    const enabled = new Date(Date.now() + 30 * 60_000);
    seedHost(fake, { fqdn: 'ext.example.com', secure: 0, insecureEnabledUntil: enabled, insecureWindowMinutes: 30 });
    const host = await svc.enable(1, 30);
    const newUntil = host.insecureEnabledUntil as Date;
    expect(newUntil.getTime() - enabled.getTime()).toBe(30 * 60_000);
  });

  it('approve flow approves the request, opens a window, publishes events', async () => {
    const { fake, svc } = setup();
    seedHost(fake, { fqdn: 'app.example.com', secure: 0 });
    seedRequest(fake);

    const result = await svc.approve(1, 30);
    expect(result.requestId).toBe(1);
    expect(result.host.insecureEnabledUntil).toBeInstanceOf(Date);
    expect(result.host.insecureWindowMinutes).toBe(30);
    expect(rows(fake, insecureAuthRequests)[0]!.status).toBe('approved');
    expect(rows(fake, adminEvents).some((e) => e.type === 'insecure.approved')).toBe(true);
  });

  it('listPending auto-denies requests older than five minutes', async () => {
    const { fake, svc } = setup();
    seedHost(fake, { fqdn: 'old.example.com', secure: 0 });
    seedRequest(fake, { requestedAt: new Date(Date.now() - 6 * 60_000).toISOString(), updatedAt: '2024-01-01' });

    expect(await svc.listPending()).toHaveLength(0);
    const request = rows(fake, insecureAuthRequests)[0]!;
    expect(request.status).toBe('denied');
    expect(request.resolvedAt).toBeTruthy();
    expect(rows(fake, logs).map((e) => e.action)).toContain('admin.insecure.auto_denied');
    expect(rows(fake, adminEvents).some((e) => e.type === 'insecure.denied')).toBe(true);
  });

  it('approve rejects an already-resolved request', async () => {
    const { fake, svc } = setup();
    seedHost(fake, { fqdn: 'app2.example.com', secure: 0 });
    seedRequest(fake, { status: 'denied', requestedAt: '2024-01-01', updatedAt: '2024-01-01' });
    await expect(svc.approve(1, null)).rejects.toThrow(/resolved/);
  });

  it('deny flow marks the request denied + publishes', async () => {
    const { fake, svc } = setup();
    seedHost(fake, { fqdn: 'deny.example.com', secure: 0 });
    seedRequest(fake);
    await svc.deny(1);
    expect(rows(fake, insecureAuthRequests)[0]!.status).toBe('denied');
    expect(rows(fake, adminEvents).some((e) => e.type === 'insecure.denied')).toBe(true);
  });

  it('allowDomain upserts a domain row, opens a window, approves the request', async () => {
    const { fake, svc } = setup();
    seedHost(fake, { fqdn: 'cluster1.example.com', secure: 0 });
    seedRequest(fake);
    const out = await svc.allowDomain(1, 'example.com', 45);
    expect(out.domain.domain).toBe('example.com');
    expect(out.domain.window_minutes).toBe(45);
    expect(out.host.insecureEnabledUntil).toBeInstanceOf(Date);
    expect(rows(fake, insecureDomainAllows)).toHaveLength(1);
    expect(rows(fake, insecureAuthRequests)[0]!.status).toBe('approved');
    expect(rows(fake, adminEvents).some((e) => e.type === 'insecure.domain.allowed')).toBe(true);
  });

  it('allowDomain clears every pending request the domain now covers', async () => {
    const { fake, svc } = setup();
    for (const fqdn of [
      'cluster1.example.com',
      'cluster2.example.com',
      'deep.nested.example.com',
      'other.elsewhere.org',
    ]) {
      seedHost(fake, { fqdn, secure: 0 });
    }
    for (const hostId of [1, 2, 3, 4]) {
      seedRequest(fake, { hostId });
    }

    const out = await svc.allowDomain(1, 'example.com', null);

    // The trigger plus both siblings under example.com; never the other domain.
    expect(out.clearedRequestIds).toEqual([1, 2, 3]);
    const requests = rows(fake, insecureAuthRequests);
    expect(requests.map((r) => r.status)).toEqual([
      'approved',
      'approved',
      'approved',
      'pending',
    ]);
    // Every swept host gets a window, the untouched one does not.
    const hostRows = rows(fake, hosts);
    expect(hostRows.slice(0, 3).every((h) => h.insecureEnabledUntil)).toBe(true);
    expect(hostRows[3]!.insecureEnabledUntil).toBeFalsy();
    const evt = rows(fake, adminEvents)
      .find((e) => e.type === 'insecure.domain.allowed');
    const payload =
      typeof evt!.payload === 'string' ? JSON.parse(evt!.payload) : (evt!.payload as Record<string, unknown>);
    expect(payload.cleared_request_ids).toEqual([1, 2, 3]);
  });

  it('allowDomain defaults to the 8h approval window', async () => {
    const { fake, svc } = setup();
    seedHost(fake, { fqdn: 'cluster1.example.com', secure: 0 });
    seedRequest(fake);
    const out = await svc.allowDomain(1, 'example.com', null);
    expect(out.windowMinutes).toBe(480);
    expect(rows(fake, hosts)[0]!.insecureWindowMinutes).toBe(480);
  });

  it('allowDomain with permanent writes a never-expiring allow', async () => {
    const { fake, svc } = setup();
    seedHost(fake, { fqdn: 'cluster1.example.com', secure: 0 });
    seedRequest(fake);
    const out = await svc.allowDomain(1, 'example.com', null, true);
    expect(out.domain.enabled_until).toBeNull();
    expect(rows(fake, insecureDomainAllows)[0]!.enabledUntil).toBeNull();
    // window_minutes still governs how long a matched host stays open.
    expect(out.domain.window_minutes).toBe(480);
  });

  it('allowDomain rejects when the domain is not a parent of the host FQDN', async () => {
    const { fake, svc } = setup();
    seedHost(fake, { fqdn: 'somewhere.else.org', secure: 0 });
    seedRequest(fake);
    await expect(svc.allowDomain(1, 'unrelated.com', 30)).rejects.toThrow(/parent/);
  });

  it('revokeDomain sets revoked_at and publishes', async () => {
    const { fake, svc } = setup();
    fake.tables.set(insecureDomainAllows, [storedRow(insecureDomainAllows, { id: 1, domain: 'one.example.com', windowMinutes: 30, enabledUntil: '2024-01-01T01:00:00Z', revokedAt: null, createdAt: '2024-01-01', updatedAt: '2024-01-01' })]);
    const allow = await svc.revokeDomain(1);
    expect(allow.revoked_at).toBeTruthy();
    expect(rows(fake, insecureDomainAllows)[0]!.revokedAt).toBeTruthy();
    expect(rows(fake, adminEvents).some((e) => e.type === 'insecure.domain.revoked')).toBe(true);
  });
});


describe('Terra host override installed-version boundary', () => {
 it.each([null, '0.158.9', '0.159.0'])('checks observed %s without blocking clearing or reporting', async version => {
   const { fake, svc } = hostManagement();
   const registered=await svc.register({fqdn:'terra-version.test',engines:['codex']});
   await changeRow(fake, 'hosts', registered.host.id, { clientVersion: version });
   if(version==='0.159.0') await expect(svc.setModelOverrides(registered.host.id,{model_override:'gpt-6.1-terra'})).resolves.toMatchObject({modelOverride:'gpt-6.1-terra'});
   else await expect(svc.setModelOverrides(registered.host.id,{model_override:'gpt-6.1-terra'})).rejects.toThrow(/0.159.0.*cdx update/);
   await expect(svc.setModelOverrides(registered.host.id,{model_override:null})).resolves.toMatchObject({modelOverride:null});
 });
});

describe('Claude effort pin left behind on a host', () => {
  it('is removed by the clear-only option and leaves the other overrides alone', async () => {
    const { fake, svc } = hostManagement();
    const registered = await svc.register({ fqdn: 'claude-effort-pin.test', engines: ['claude'] });
    await changeRow(fake, 'hosts', registered.host.id, { claudeReasoningEffortOverride: 'high', claudeModelOverride: 'claude-fable-5' });
    await svc.setModelOverrides(registered.host.id, { clear_claude_reasoning_effort_override: true });
    expect(rows(fake, hosts)[0]).toMatchObject({ claudeReasoningEffortOverride: null, claudeModelOverride: 'claude-fable-5' });
  });
});

describe('Claude host override installed-version boundary', () => {
  it.each([null, '2.1.320', '2.1.321 (Claude Code)'])('gates Fable 5.2 on observed %s while preserving older Fable choices and clearing', async version => {
    const { fake, svc } = hostManagement();
    const registered = await svc.register({ fqdn: 'fable52-version.test', engines: ['claude'] });
    await changeRow(fake, 'hosts', registered.host.id, { claudeClientVersion: version, clientVersion: '9.0.0' });
    const set = (model: string | null) => svc.setModelOverrides(registered.host.id, { claude_model_override: model, includeClaudeOverride: true });
    if (version?.startsWith('2.1.321')) await expect(set('claude-fable-5-2[1m]')).resolves.toBeDefined();
    else await expect(set('claude-fable-5-2[1m]')).rejects.toThrow(/2\.1\.321.*clx update/);
    if (version) await expect(set('claude-fable-5-1')).resolves.toBeDefined();
    await expect(set('claude-fable-5')).resolves.toBeDefined();
    await expect(set(null)).resolves.toBeDefined();
    expect(rows(fake, hosts)[0]!.claudeModelOverride).toBeNull();
  });

  it.each([null, '2.1.283', '2.1.284 (Claude Code)'])('checks observed %s without blocking clearing or older models', async version => {
    const { fake, svc } = hostManagement();
    const registered = await svc.register({ fqdn: 'claude-version.test', engines: ['claude'] });
    // The Codex version is never evidence for Claude.
    await changeRow(fake, 'hosts', registered.host.id, { claudeClientVersion: version, clientVersion: '0.165.0' });
    const set = (model: string | null) => svc.setModelOverrides(registered.host.id, { claude_model_override: model, includeClaudeOverride: true });
    if (version?.startsWith('2.1.284')) await expect(set('claude-sonnet-5-5')).resolves.toBeDefined();
    else await expect(set('claude-sonnet-5-5')).rejects.toThrow(/2\.1\.284.*clx update/);
    // A retired id resolves to Sonnet 5.5 and therefore needs the same version.
    if (!version?.startsWith('2.1.284')) await expect(set('claude-sonnet-4-20250514')).rejects.toThrow(/claude-sonnet-5-5/);
    await expect(set('claude-sonnet-5')).resolves.toBeDefined();
    await expect(set(null)).resolves.toBeDefined();
    expect(rows(fake, hosts)[0]!.claudeModelOverride).toBeNull();
  });
});

describe('Claude host override legacy migration', () => {
  it.each([
    ['claude-sonnet-4-20250514', 'claude-sonnet-5-5'],
    ['claude-3-5-sonnet-latest[1m]', 'claude-sonnet-5-5[1m]'],
    ['claude-sonnet-5', 'claude-sonnet-5'],
    ['vendor/custom-deployment', 'vendor/custom-deployment'],
  ])('stores %s as %s', async (input, stored) => {
    const { fake, svc } = hostManagement();
    const registered = await svc.register({ fqdn: 'claude-legacy.test', engines: ['claude'] });
    await changeRow(fake, 'hosts', registered.host.id, { claudeClientVersion: '2.1.312' });
    await svc.setModelOverrides(registered.host.id, { claude_model_override: input, includeClaudeOverride: true });
    expect(rows(fake, hosts)[0]!.claudeModelOverride).toBe(stored);
  });
});

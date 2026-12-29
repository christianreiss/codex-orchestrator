import { afterAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { requestIdPlugin } from '../../../src/http/plugins/request-id.js';
import { registerAdminOverviewRoutes } from '../../../src/routes/admin/overview/index.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { hosts, installTokens, versions } from '../../../src/db/schema.js';
import { createDbFake, type DbFake } from '../../helpers/db-fake.js';
import { storedRow } from '../../helpers/owner-rows.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const at = '2026-09-23T00:00:00Z';

function seed(db: DbFake, table: unknown, row: Record<string, unknown>) {
  db.tables.set(table, [...(db.tables.get(table) ?? []), row]);
}
// In contact just now: the route prunes idle hosts before it lists them.
const seedHost = (db: DbFake, values: Partial<typeof hosts.$inferInsert>) =>
  seed(db, hosts, storedRow(hosts, {
    fqdn: 'host.test', apiKey: `key-${values.id}`, status: 'active', apiCalls: 1, lastContactAt: new Date().toISOString(), createdAt: at, updatedAt: at, ...values,
  }));
const seedVersion = (db: DbFake, name: string, version: string, updatedAt = at) =>
  seed(db, versions, { name, version, updatedAt });
const seedToken = (db: DbFake, values: Partial<typeof installTokens.$inferInsert>) =>
  seed(db, installTokens, storedRow(installTokens, {
    token: `token-${values.id}`, fqdn: 'a.example.test', apiKey: '', baseUrl: 'https://fleet.test', createdAt: at, expiresAt: at, ...values,
  }));

describe('GET /admin/hosts', () => {
  let app: FastifyInstance;

  afterAll(async () => {
    await app?.close?.();
  });

  it('returns engine readiness using cached targets, fleet locks and host pins', async () => {
    const db = createDbFake();
    for (const [name, version] of [
      ['client_version_codex', 'latest'],
      ['github_release_codex-cli', JSON.stringify({ version: '1.2.3', fetched_at: '2026-10-09T10:00:00Z' })],
      ['client_version_claude', '9.0.0'], ['client_version_lock_claude', '1.0.0'],
      ['client_version_grok', 'auto'],
      ['github_release_grok-cli', JSON.stringify({ version: '1.2.3', fetched_at: '2026-10-09T10:00:00Z' })],
      ['wrapper_version', '0.9.40'],
    ]) seedVersion(db, name!, version!);
    for (const secure of [0, 1]) seedHost(db, {
      id: secure + 1, fqdn: `secure-${secure}.test`, engines: 'codex,claude,grok,kimi', secure,
      clientVersion: '1.2.3', claudeClientVersion: '1.0.0', grokClientVersion: '1.1.0',
      grokClientVersionOverride: '1.1.0', wrapperVersion: '0.9.40',
      claudeWrapperVersion: '0.9.40', grokWrapperVersion: '0.9.40',
      authDigest: 'older-auth', grokAuthDigest: 'older-auth', claudeAuthDigest: null,
    });
    const local = Fastify({ logger: false });
    await local.register(cookie); await local.register(requestIdPlugin); await local.register(envelopePlugin);
    local.decorate('requireAdmin', async () => undefined); local.decorate('resolveAdmin', async () => null);
    await registerAdminOverviewRoutes(local, { db: db as never, env: { ...loadTestEnv(), ADMIN_WS_ENABLED: false }, keyring: testKeyring() });
    try {
      const response = await local.inject({ method: 'GET', url: '/admin/hosts', headers: { accept: 'application/json' } });
      expect(response.statusCode).toBe(200);
      const rows = response.json().data.hosts;
      expect(rows[0].engine_readiness.claude).toMatchObject({ state: 'ready', cli_target: '1.0.0', wrapper_target: '0.9.40' });
      expect(rows[1].engine_readiness.claude).toMatchObject({ state: 'attention', reasons: ['auth_missing'] });
      for (const row of rows) {
        expect(row.engine_readiness.codex).toMatchObject({ state: 'ready', cli_target: '1.2.3' });
        expect(row.engine_readiness.grok).toMatchObject({ state: 'ready', cli_target: '1.1.0' });
      }
    } finally { await local.close(); }
  });

  it('returns the parsed engine list alongside the storage string', async () => {
    const db = createDbFake();
    seedHost(db, {
      id: 1,
      fqdn: 'both.example.test',
      status: 'active',
      engines: 'codex,claude',
      secure: 1,
    });

    app = Fastify({ logger: false });
    await app.register(cookie);
    await app.register(requestIdPlugin);
    await app.register(envelopePlugin);
    app.decorate('requireAdmin', async () => undefined);
    app.decorate('resolveAdmin', async () => null);
    const ctx: RouteContext = {
      db: db as never,
      env: { ...loadTestEnv(), ADMIN_WS_ENABLED: false },
      keyring: testKeyring(),
    };
    await registerAdminOverviewRoutes(app, ctx);
    await app.ready();

    const response = await app.inject({
      method: 'GET',
      url: '/admin/hosts',
      headers: { accept: 'application/json' },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      data: { hosts: Array<{ engines: string; engines_list: string[] }> };
    };
    expect(body.data.hosts[0]).toMatchObject({
      engines: 'codex,claude',
      engines_list: ['codex', 'claude'],
      installer_used_at: null,
      installer_expires_at: null,
    });
  });

  it('reports the latest installer token state per host from one read', async () => {
    const db = createDbFake();
    for (const [id, fqdn] of [[1, 'a.example.test'], [2, 'b.example.test']] as const) {
      seedHost(db, {
        id,
        fqdn,
        status: 'active',
        engines: 'codex',
        secure: 1,
      });
    }
    seedToken(db, {
      id: 1, hostId: 1, usedAt: null, expiresAt: '2026-09-23T00:30:00Z',
    });
    seedToken(db, {
      id: 2, hostId: 1, usedAt: '2026-09-23T01:05:00Z', expiresAt: '2026-09-23T01:30:00Z',
    });

    const local = Fastify({ logger: false });
    await local.register(cookie);
    await local.register(requestIdPlugin);
    await local.register(envelopePlugin);
    local.decorate('requireAdmin', async () => undefined);
    local.decorate('resolveAdmin', async () => null);
    await registerAdminOverviewRoutes(local, {
      db: db as never,
      env: { ...loadTestEnv(), ADMIN_WS_ENABLED: false },
      keyring: testKeyring(),
    });
    await local.ready();

    const response = await local.inject({
      method: 'GET',
      url: '/admin/hosts',
      headers: { accept: 'application/json' },
    });
    const list = (response.json() as { data: { hosts: Array<Record<string, unknown>> } }).data.hosts;
    expect(list.find((h) => h.id === 1)).toMatchObject({
      installer_used_at: '2026-09-23T01:05:00Z',
      installer_expires_at: '2026-09-23T01:30:00Z',
    });
    expect(list.find((h) => h.id === 2)).toMatchObject({
      installer_used_at: null,
      installer_expires_at: null,
    });
    await local.close();
  });
  it('sends the same engine readiness and Claude effort pin in the detail response as in the list', async () => {
    const db = createDbFake();
    for (const [name, version] of [
      ['client_version_codex', '1.2.3'], ['client_version_claude', '1.0.0'], ['wrapper_version', '0.9.40'],
    ]) seedVersion(db, name!, version!);
    seedHost(db, {
      id: 4, fqdn: 'detail.example.test', engines: 'codex,claude', secure: 1,
      clientVersion: '1.2.0', claudeClientVersion: '1.0.0', wrapperVersion: '0.9.40', claudeWrapperVersion: '0.9.40',
      authDigest: 'codex-auth', claudeAuthDigest: 'claude-auth', claudeReasoningEffortOverride: 'high',
    });
    const local = Fastify({ logger: false });
    await local.register(cookie); await local.register(requestIdPlugin); await local.register(envelopePlugin);
    local.decorate('requireAdmin', async () => undefined); local.decorate('resolveAdmin', async () => null);
    await registerAdminOverviewRoutes(local, { db: db as never, env: { ...loadTestEnv(), ADMIN_WS_ENABLED: false }, keyring: testKeyring() });
    try {
      const list = (await local.inject({ method: 'GET', url: '/admin/hosts', headers: { accept: 'application/json' } })).json().data.hosts[0];
      const response = await local.inject({ method: 'GET', url: '/admin/hosts/4/detail' });
      expect(response.statusCode).toBe(200);
      const host = response.json().data.host;
      expect(host.claude_reasoning_effort_override).toBe('high');
      expect(host.engine_readiness.codex).toMatchObject({ state: 'attention', reasons: ['cli_outdated'], cli_version: '1.2.0', cli_target: '1.2.3' });
      expect(host.engine_readiness.claude).toMatchObject({ state: 'ready' });
      expect(host.engine_readiness.grok).toMatchObject({ state: 'inactive', reasons: ['not_assigned'] });
      expect(host.engine_readiness).toEqual(list.engine_readiness);
    } finally { await local.close(); }
  });

  it('tells the detail page whether auto-update is the host\'s own choice or follows the fleet', async () => {
    const db = createDbFake();
    seedHost(db, { id: 5, fqdn: 'pinned.example.test', engines: 'codex', secure: 0, autoUpdateOverride: 0, insecureWindowMinutes: 45 });
    seedHost(db, { id: 6, fqdn: 'follows.example.test', engines: 'codex', secure: 1, autoUpdateOverride: null });
    const local = Fastify({ logger: false });
    await local.register(cookie); await local.register(requestIdPlugin); await local.register(envelopePlugin);
    local.decorate('requireAdmin', async () => undefined); local.decorate('resolveAdmin', async () => null);
    await registerAdminOverviewRoutes(local, { db: db as never, env: { ...loadTestEnv(), ADMIN_WS_ENABLED: false }, keyring: testKeyring() });
    try {
      const pinned = (await local.inject({ method: 'GET', url: '/admin/hosts/5/detail' })).json().data;
      expect(pinned.host).toMatchObject({ auto_update_override: false, effective_auto_update_enabled: false, insecure_window_minutes: 45 });
      const follows = (await local.inject({ method: 'GET', url: '/admin/hosts/6/detail' })).json().data;
      expect(follows.host.auto_update_override).toBeNull();
      expect(follows.host.effective_auto_update_enabled).toBe(follows.overview.auto_update_enabled);
    } finally { await local.close(); }
  });

  it('offers a rescue medium eight hours of access, whatever length is stored', async () => {
    const db = createDbFake();
    seedHost(db, { id: 5, fqdn: 'rescue-glacier', engines: 'claude', secure: 0, insecureWindowMinutes: 10 });
    const local = Fastify({ logger: false });
    await local.register(cookie); await local.register(requestIdPlugin); await local.register(envelopePlugin);
    local.decorate('requireAdmin', async () => undefined); local.decorate('resolveAdmin', async () => null);
    await registerAdminOverviewRoutes(local, { db: db as never, env: { ...loadTestEnv(), ADMIN_WS_ENABLED: false }, keyring: testKeyring() });
    try {
      expect((await local.inject({ method: 'GET', url: '/admin/hosts/5/detail' })).json().data.host.insecure_window_minutes).toBe(480);
    } finally { await local.close(); }
  });

  it('says when the pruner removes the host, from the pruner\'s own rules (D-7)', async () => {
    const db = createDbFake();
    const now = Date.now();
    const expiresAt = new Date(now + 90 * 60_000).toISOString();
    const lastContactAt = new Date(now - 25 * 86_400_000).toISOString();
    const createdAt = new Date(now - 10 * 60_000).toISOString();
    seedHost(db, { id: 7, fqdn: 'vm.example.org', engines: 'codex', expiresAt });
    seedHost(db, { id: 8, fqdn: 'idle.example.org', engines: 'codex', lastContactAt });
    seedHost(db, { id: 9, fqdn: 'new.example.org', engines: 'codex', apiCalls: 0, lastContactAt: null, createdAt });
    seed(db, versions, { name: 'inactivity_window_days', version: '30', updatedAt: at });
    const local = Fastify({ logger: false });
    await local.register(cookie); await local.register(requestIdPlugin); await local.register(envelopePlugin);
    local.decorate('requireAdmin', async () => undefined); local.decorate('resolveAdmin', async () => null);
    await registerAdminOverviewRoutes(local, { db: db as never, env: { ...loadTestEnv(), ADMIN_WS_ENABLED: false }, keyring: testKeyring() });
    try {
      const detail = async (id: number) => (await local.inject({ method: 'GET', url: `/admin/hosts/${id}/detail` })).json().data.host;
      expect(await detail(7)).toMatchObject({ temporary: true, removal_reason: 'temporary', removal_at: expiresAt });
      expect(await detail(8)).toMatchObject({
        temporary: false, removal_reason: 'inactive', removal_at: new Date(Date.parse(lastContactAt) + 30 * 86_400_000 + 1).toISOString(),
      });
      expect(await detail(9)).toMatchObject({
        temporary: false, removal_reason: 'not_installed', removal_at: new Date(Date.parse(createdAt) + 30 * 60_000 + 1).toISOString(),
      });
    } finally { await local.close(); }
  });

  it('marks a rescue media host, the only kind with a media identity', async () => {
    const db = createDbFake();
    seedHost(db, { id: 14, fqdn: 'rescue-owl', engines: 'codex', secure: 0 });
    seedHost(db, { id: 15, fqdn: 'rescue-glacier', engines: 'codex', secure: 1 });
    const local = Fastify({ logger: false });
    await local.register(cookie); await local.register(requestIdPlugin); await local.register(envelopePlugin);
    local.decorate('requireAdmin', async () => undefined); local.decorate('resolveAdmin', async () => null);
    await registerAdminOverviewRoutes(local, { db: db as never, env: { ...loadTestEnv(), ADMIN_WS_ENABLED: false }, keyring: testKeyring() });
    try {
      const marked = async (id: number) => (await local.inject({ method: 'GET', url: `/admin/hosts/${id}/detail` })).json().data.host.rescue_media;
      expect(await marked(14)).toBe(true);
      expect(await marked(15)).toBe(false);
    } finally { await local.close(); }
  });

  it('calls a host installed when it ran once, even without a contact time left', async () => {
    const db = createDbFake();
    // Older than the contact column: its logs were pruned before 0082 could backfill it.
    seedHost(db, { id: 11, fqdn: 'legacy.example.org', engines: 'claude', apiCalls: 3, wrapperVersion: '2026.01.28-01', lastContactAt: null });
    seedHost(db, { id: 12, fqdn: 'fresh.example.org', engines: 'claude', apiCalls: 0, lastContactAt: null, createdAt: new Date().toISOString() });
    seedHost(db, { id: 13, fqdn: 'seen.example.org', engines: 'claude' });
    seed(db, versions, { name: 'inactivity_window_days', version: '0', updatedAt: at });
    const local = Fastify({ logger: false });
    await local.register(cookie); await local.register(requestIdPlugin); await local.register(envelopePlugin);
    local.decorate('requireAdmin', async () => undefined); local.decorate('resolveAdmin', async () => null);
    await registerAdminOverviewRoutes(local, { db: db as never, env: { ...loadTestEnv(), ADMIN_WS_ENABLED: false }, keyring: testKeyring() });
    try {
      const list = (await local.inject({ method: 'GET', url: '/admin/hosts' })).json().data.hosts as Array<{ id: number; installed: boolean; last_contact_at: string | null }>;
      const byId = new Map(list.map((host) => [host.id, host]));
      expect(byId.get(11)).toMatchObject({ installed: true, last_contact_at: null });
      expect(byId.get(12)).toMatchObject({ installed: false, last_contact_at: null });
      expect(byId.get(13)?.installed).toBe(true);
      const detail = (await local.inject({ method: 'GET', url: '/admin/hosts/11/detail' })).json().data.host;
      expect(detail).toMatchObject({ installed: true });
    } finally { await local.close(); }
  });

  it('returns independent Grok host metadata and release freshness in the detail response', async () => {
    const db = createDbFake();
    const fetchedAt = new Date().toISOString();
    seedHost(db, { id: 3, fqdn: 'third.example.test', status: 'active', engines: 'grok', secure: 1, grokClientVersion: '1.0.46', grokClientVersionOverride: '1.0.46', grokWrapperVersion: '0.8.0', grokModelOverride: 'grok-4.6', grokReasoningEffortOverride: 'xhigh' });
    seedVersion(db, 'client_version_grok', '1.0.46', fetchedAt);
    for (const [name, version] of [['grok-cli', '1.0.47'], ['codex-cli', '0.137.0'], ['claude-cli', '2.1.170']]) seedVersion(db, `github_release_${name}`, JSON.stringify({ name, version, fetched_at: fetchedAt }), fetchedAt);
    const local = Fastify({ logger: false });
    await local.register(cookie);
    await local.register(requestIdPlugin);
    await local.register(envelopePlugin);
    local.decorate('requireAdmin', async () => undefined);
    local.decorate('resolveAdmin', async () => null);
    await registerAdminOverviewRoutes(local, { db: db as never, env: { ...loadTestEnv(), ADMIN_WS_ENABLED: false }, keyring: testKeyring() });
    const response = await local.inject({ method: 'GET', url: '/admin/hosts/3/detail' });
    expect(response.statusCode).toBe(200);
    expect(response.json().data.host).toMatchObject({ engines_list: ['grok'], grok_client_version: '1.0.46', grok_client_version_override: '1.0.46', grok_wrapper_version: '0.8.0', grok_model_override: 'grok-4.6', grok_reasoning_effort_override: 'xhigh' });
    expect(response.json().data.overview.versions).toMatchObject({ grok_version: '1.0.50', grok_version_available: '1.0.47', grok_version_checked_at: fetchedAt, grok_version_stale: false });
    await local.close();
  });
});

import type { ManagedHost } from '../../../src/control-plane/state/host-registration.js';
import { randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { clientConfigDocuments, hosts } from '../../../src/db/schema.js';
import { ClientConfigService } from '../../../src/services/client-config.js';
import { ModelDefaultsService } from '../../../src/services/model-defaults.js';
import { HostManagementService } from '../../../src/services/host-management.js';
import { HostAgentsService } from '../../../src/services/host-agents.js';
import { makeAdminEventsWriter } from '../../../src/services/admin-events-writer.js';
import { ENGINE_GROK } from '../../../src/util/engine.js';
import { getTestDb, type TestDb } from '../../helpers/test-db.js';
import { sqlOwner } from '../../helpers/test-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const handle = await getTestDb();
const owner = handle && await sqlOwner(handle.db);

describe.skipIf(!handle)('Grok fleet defaults during explicit provisioning against a real database', { timeout: 120_000 }, () => {
  let db: TestDb;
  let owned: TestDb;
  const hostIds = new Set<number>();
  let management: HostManagementService;
  let configs: ClientConfigService;
  let defaults: ModelDefaultsService;

  function tracked(host: ManagedHost): ManagedHost {
    hostIds.add(host.id);
    return host;
  }

  const cleanup = async () => {
    await db.delete(clientConfigDocuments).where(eq(clientConfigDocuments.engine, ENGINE_GROK));
    for (const id of hostIds) {
      for (const table of ['install_tokens', 'mcp_session_tokens', 'admin_events', 'logs']) {
        await db.execute(sql.raw(`DELETE FROM ${table} WHERE host_id = ${id}`));
      }
    }
    if (hostIds.size) await db.delete(hosts).where(inArray(hosts.id, [...hostIds]));
    hostIds.clear();
    await owner!.sync();
  };

  beforeAll(() => {
    db = handle!.db;
    owned = owner!.db as TestDb;
    const env = { ...loadTestEnv(), PUBLIC_BASE_URL: 'https://grok-defaults.test', DEFAULT_HOST_ENGINES: 'codex' };
    management = new HostManagementService({ db: owned, env, keyring: testKeyring(), events: makeAdminEventsWriter(owned) });
    configs = new ClientConfigService(owned);
    defaults = new ModelDefaultsService(owned);
  });
  beforeEach(cleanup);
  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanup();
  });
  afterAll(async () => {
    owner?.close();
    await handle?.pool.end();
  });

  it('keeps read-only defaults and config retrieval unpersisted', async () => {
    expect(await defaults.get(ENGINE_GROK)).toMatchObject({ model: 'grok-4.7', reasoning_effort: 'high' });
    expect(await configs.adminFetch(ENGINE_GROK)).toEqual({ status: 'missing', revision: null });
    const legacy = tracked((await management.register({ fqdn: `${randomUUID()}.grok-read.test`, secure: true, engines: ['codex'] })).host);
    const out = await new HostAgentsService(owned, { publicBaseUrl: 'https://grok-defaults.test', keyring: testKeyring() })
      .retrieveConfig(null, (await db.select().from(hosts).where(eq(hosts.id, legacy.id)))[0]!, ENGINE_GROK);
    expect(out).toEqual({ status: 'missing' });
    expect(await configs.adminFetch(ENGINE_GROK)).toEqual({ status: 'missing', revision: null });
  });

  it.each(['register', 'quick-register', 'engine-switch', 'installer-add', 'rotate-engine-add'] as const)('initializes Grok defaults and managed MCP through %s', async operation => {
      let host: ManagedHost;
      const fqdn = `${randomUUID()}.grok-provision.test`;
      if (operation === 'register') {
        host = tracked((await management.register({ fqdn, secure: true, engines: ['grok'] })).host);
      } else if (operation === 'quick-register') {
        host = tracked((await management.quickRegister({ engines: ['codex', 'claude', 'grok', 'kimi'] })).host);
      } else if (operation === 'engine-switch' || operation === 'installer-add') {
        const current = tracked((await management.register({ fqdn, secure: true, engines: ['codex'] })).host);
        expect(await configs.adminFetch(ENGINE_GROK)).toEqual({ status: 'missing', revision: null });
        host = operation === 'engine-switch'
          ? await management.setEngines(current.id, ['codex', 'grok'])
          : (await management.mintInstaller(current.id, ['grok'])).host;
      } else {
        tracked((await management.register({ fqdn, engines: ['codex'] })).host);
        expect(await configs.adminFetch(ENGINE_GROK)).toEqual({ status: 'missing', revision: null });
        host = tracked((await management.register({ fqdn, engines: ['codex', 'grok'] })).host);
      }
      expect(await defaults.get(ENGINE_GROK)).toMatchObject({ model: 'grok-4.7', reasoning_effort: 'high' });
      const rendered = await new HostAgentsService(owned, { publicBaseUrl: 'https://grok-defaults.test', keyring: testKeyring() })
        .retrieveConfig(null, (await db.select().from(hosts).where(eq(hosts.id, host.id)))[0]!, ENGINE_GROK);
      expect(rendered.status).toBe('updated');
      expect(rendered.content).toContain('[mcp_servers.cgx]');
      expect(rendered.content).toContain('https://grok-defaults.test/mcp');
      expect(rendered.owned_paths).toContain('mcp_servers.cgx');
      expect(await db.select().from(clientConfigDocuments).where(eq(clientConfigDocuments.engine, ENGINE_GROK))).toHaveLength(1);
    });

  it('preserves operator model, effort and MCP policy through every repeated provisioning path', async () => {
    const authored = await configs.store({ settings: {
      model: 'grok-4.5', reasoning_effort: 'low', orchestrator_mcp_enabled: false,
      mcp_servers: [{ name: 'operator', command: 'operator-mcp', args: ['--local'] }],
    } }, null, ENGINE_GROK);
    const fqdn = `${randomUUID()}.grok-preserve.test`;
    const host = tracked((await management.register({ fqdn, secure: true, engines: ['grok'] })).host);
    await management.setEngines(host.id, ['codex', 'grok']);
    await management.mintInstaller(host.id, ['grok']);
    tracked((await management.quickRegister({ engines: ['grok'] })).host);
    await management.register({ fqdn, engines: ['grok'] });
    expect(await defaults.ensureGrokDefaults()).toBe(false);
    expect(await configs.adminFetch(ENGINE_GROK)).toMatchObject({ sha256: authored.sha256, settings: {
      model: 'grok-4.5', reasoning_effort: 'low', orchestrator_mcp_enabled: false,
      mcp_servers: [expect.objectContaining({ name: 'operator', command: 'operator-mcp' })],
    } });
    expect(await db.select().from(clientConfigDocuments).where(eq(clientConfigDocuments.engine, ENGINE_GROK))).toHaveLength(1);
  });

  it('collapses concurrent empty-fleet initializers onto one config head', async () => {
    const outcomes = await Promise.all(Array.from({ length: 4 }, () => new ModelDefaultsService(owned).ensureGrokDefaults()));
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    expect(await db.select().from(clientConfigDocuments).where(eq(clientConfigDocuments.engine, ENGINE_GROK))).toHaveLength(1);
  });

  it.each(['initializer', 'operator'] as const)('keeps authored policy canonical when it races the initializer and the %s commits first', async first => {
    const originalStore = ClientConfigService.prototype.store;
    let release!: () => void;
    let signal!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { signal = resolve; });
    // The initializer has already seen an empty fleet when it gets here.
    vi.spyOn(ClientConfigService.prototype, 'store').mockImplementation(async function(this: ClientConfigService, payload, sourceHostId, engine) {
      if ((payload.settings as { model?: string }).model === 'grok-4.7') {
        signal();
        await gate;
      }
      return originalStore.call(this, payload, sourceHostId, engine);
    });
    const initialization = defaults.ensureGrokDefaults();
    await entered;
    const author = () => configs.store({ settings: {
      model: 'grok-4.5', reasoning_effort: 'low', orchestrator_mcp_enabled: false,
      mcp_servers: [{ name: 'operator-race', command: 'local-policy-mcp' }],
    } }, null, ENGINE_GROK);
    let authored: Awaited<ReturnType<typeof author>>;
    if (first === 'operator') {
      authored = await author();
      release();
      expect(await initialization).toBe(false);
    } else {
      release();
      expect(await initialization).toBe(true);
      authored = await author();
    }
    expect(await configs.adminFetch(ENGINE_GROK)).toMatchObject({ revision: authored.revision, sha256: authored.sha256, settings: {
      model: 'grok-4.5', reasoning_effort: 'low', orchestrator_mcp_enabled: false,
      mcp_servers: [expect.objectContaining({ name: 'operator-race', command: 'local-policy-mcp' })],
    } });
    const stored = await db.select().from(clientConfigDocuments).where(eq(clientConfigDocuments.engine, ENGINE_GROK));
    expect(stored.map(row => row.sha256).at(-1)).toBe(authored.sha256);
  });
});

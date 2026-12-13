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
import { ENGINE_KIMI } from '../../../src/util/engine.js';
import { getTestDb, type TestDb } from '../../helpers/test-db.js';
import { sqlOwner } from '../../helpers/test-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const handle = await getTestDb();
const owner = handle && await sqlOwner(handle.db);

describe.skipIf(!handle)(
  'Kimi fleet defaults during explicit provisioning against a real database',
  { timeout: 120_000 },
  () => {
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
      await db.delete(clientConfigDocuments).where(eq(clientConfigDocuments.engine, ENGINE_KIMI));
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
      const env = {
        ...loadTestEnv(),
        PUBLIC_BASE_URL: 'https://kimi-defaults.test',
        DEFAULT_HOST_ENGINES: 'codex',
      };
      management = new HostManagementService({
        db: owned,
        env,
        keyring: testKeyring(),
        events: makeAdminEventsWriter(owned),
      });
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
      expect(await defaults.get(ENGINE_KIMI)).toMatchObject({ model: 'k3.1-pro', reasoning_effort: 'max' });
      expect(await configs.adminFetch(ENGINE_KIMI)).toEqual({ status: 'missing', revision: null });
      const legacy = tracked(
        (
          await management.register({
            fqdn: `${randomUUID()}.kimi-read.test`,
            secure: true,
            engines: ['codex'],
          })
        ).host,
      );
      const out = await new HostAgentsService(owned, {
        publicBaseUrl: 'https://kimi-defaults.test',
        keyring: testKeyring(),
      }).retrieveConfig(
        null,
        (await db.select().from(hosts).where(eq(hosts.id, legacy.id)))[0]!,
        ENGINE_KIMI,
      );
      expect(out).toEqual({ status: 'missing' });
      expect(await configs.adminFetch(ENGINE_KIMI)).toEqual({ status: 'missing', revision: null });
    });

    it.each([
      'register',
      'quick-register',
      'engine-switch',
      'installer-add',
      'rotate-engine-add',
    ] as const)('initializes Kimi defaults and managed MCP through %s', async (operation) => {
      let host: ManagedHost;
      const fqdn = `${randomUUID()}.kimi-provision.test`;
      if (operation === 'register') {
        host = tracked((await management.register({ fqdn, secure: true, engines: ['kimi'] })).host);
      } else if (operation === 'quick-register') {
        host = tracked(
          (await management.quickRegister({ engines: ['codex', 'claude', 'grok', 'kimi'] })).host,
        );
      } else if (operation === 'engine-switch' || operation === 'installer-add') {
        const current = tracked((await management.register({ fqdn, secure: true, engines: ['codex'] })).host);
        expect(await configs.adminFetch(ENGINE_KIMI)).toEqual({ status: 'missing', revision: null });
        host =
          operation === 'engine-switch'
            ? await management.setEngines(current.id, ['codex', 'kimi'])
            : (await management.mintInstaller(current.id, ['kimi'])).host;
      } else {
        tracked((await management.register({ fqdn, engines: ['codex'] })).host);
        expect(await configs.adminFetch(ENGINE_KIMI)).toEqual({ status: 'missing', revision: null });
        host = tracked((await management.register({ fqdn, engines: ['codex', 'kimi'] })).host);
      }
      expect(await defaults.get(ENGINE_KIMI)).toMatchObject({ model: 'k3.1-pro', reasoning_effort: 'max' });
      const rendered = await new HostAgentsService(owned, {
        publicBaseUrl: 'https://kimi-defaults.test',
        keyring: testKeyring(),
      }).retrieveConfig(null, (await db.select().from(hosts).where(eq(hosts.id, host.id)))[0]!, ENGINE_KIMI);
      expect(rendered.status).toBe('updated');
      expect(rendered.content).toContain('[mcp_servers.ckx]');
      expect(rendered.content).toContain('https://kimi-defaults.test/mcp');
      expect(rendered.owned_paths).toContain('default_model');
      expect(
        await db.select().from(clientConfigDocuments).where(eq(clientConfigDocuments.engine, ENGINE_KIMI)),
      ).toHaveLength(1);
    });

    it('preserves operator model, effort and MCP policy through every repeated provisioning path', async () => {
      const authored = await configs.store(
        {
          settings: {
            model: 'kimi-for-coding',
            reasoning_effort: 'low',
            orchestrator_mcp_enabled: false,
            mcp_servers: [{ name: 'operator', command: 'operator-mcp', args: ['--local'] }],
          },
        },
        null,
        ENGINE_KIMI,
      );
      const fqdn = `${randomUUID()}.kimi-preserve.test`;
      const host = tracked((await management.register({ fqdn, secure: true, engines: ['kimi'] })).host);
      await management.setEngines(host.id, ['codex', 'kimi']);
      await management.mintInstaller(host.id, ['kimi']);
      tracked((await management.quickRegister({ engines: ['kimi'] })).host);
      await management.register({ fqdn, engines: ['kimi'] });
      expect(await defaults.ensureKimiDefaults()).toBe(false);
      expect(await configs.adminFetch(ENGINE_KIMI)).toMatchObject({
        sha256: authored.sha256,
        settings: {
          model: 'kimi-for-coding',
          reasoning_effort: 'low',
          orchestrator_mcp_enabled: false,
          mcp_servers: [expect.objectContaining({ name: 'operator', command: 'operator-mcp' })],
        },
      });
      expect(
        await db.select().from(clientConfigDocuments).where(eq(clientConfigDocuments.engine, ENGINE_KIMI)),
      ).toHaveLength(1);
    });

    it('collapses concurrent empty-fleet initializers onto one config head', async () => {
      const outcomes = await Promise.all(
        Array.from({ length: 4 }, () => new ModelDefaultsService(owned).ensureKimiDefaults()),
      );
      expect(outcomes.filter(Boolean)).toHaveLength(1);
      expect(
        await db.select().from(clientConfigDocuments).where(eq(clientConfigDocuments.engine, ENGINE_KIMI)),
      ).toHaveLength(1);
    });

    it.each(['initializer', 'operator'] as const)('keeps authored policy canonical when it races the initializer and the %s commits first', async first => {
      const originalStore = ClientConfigService.prototype.store;
      let release!: () => void;
      let signal!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const entered = new Promise<void>(resolve => { signal = resolve; });
      // The initializer has already seen an empty fleet when it gets here.
      vi.spyOn(ClientConfigService.prototype, 'store').mockImplementation(async function(this: ClientConfigService, payload, sourceHostId, engine) {
        if ((payload.settings as { model?: string }).model === 'k3.1-pro') {
          signal();
          await gate;
        }
        return originalStore.call(this, payload, sourceHostId, engine);
      });
      const initialization = defaults.ensureKimiDefaults();
      await entered;
      const author = () => configs.store({ settings: {
        model: 'kimi-for-coding', reasoning_effort: 'low', orchestrator_mcp_enabled: false,
        mcp_servers: [{ name: 'operator-race', command: 'local-policy-mcp' }],
      } }, null, ENGINE_KIMI);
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
      expect(await configs.adminFetch(ENGINE_KIMI)).toMatchObject({ revision: authored.revision, sha256: authored.sha256, settings: {
        model: 'kimi-for-coding', reasoning_effort: 'low', orchestrator_mcp_enabled: false,
        mcp_servers: [expect.objectContaining({ name: 'operator-race', command: 'local-policy-mcp' })],
      } });
      const stored = await db.select().from(clientConfigDocuments).where(eq(clientConfigDocuments.engine, ENGINE_KIMI));
      expect(stored.map(row => row.sha256).at(-1)).toBe(authored.sha256);
    });
  },
);

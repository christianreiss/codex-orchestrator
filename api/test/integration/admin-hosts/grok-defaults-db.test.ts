import type { ManagedHost } from '../../../src/control-plane/state/host-registration.js';
import { randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { clientConfigDocuments, hosts, type Host } from '../../../src/db/schema.js';
import * as schema from '../../../src/db/schema.js';
import { ClientConfigService } from '../../../src/services/client-config.js';
import { ModelDefaultsService } from '../../../src/services/model-defaults.js';
import { HostManagementService } from '../../../src/services/host-management.js';
import { HostAgentsService } from '../../../src/services/host-agents.js';
import { makeAdminEventsWriter } from '../../../src/services/admin-events-writer.js';
import { ENGINE_GROK } from '../../../src/util/engine.js';
import { getTestDb, readDbConfig, type TestDb } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const handle = await getTestDb();

describe.skipIf(!handle)('Grok fleet defaults during explicit provisioning against a real database', { timeout: 120_000 }, () => {
  let db: TestDb;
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
  };

  beforeAll(() => {
    db = handle!.db;
    const env = { ...loadTestEnv(), PUBLIC_BASE_URL: 'https://grok-defaults.test', DEFAULT_HOST_ENGINES: 'codex' };
    management = new HostManagementService({ db, env, keyring: testKeyring(), events: makeAdminEventsWriter(db) });
    configs = new ClientConfigService(db);
    defaults = new ModelDefaultsService(db);
  });
  beforeEach(cleanup);
  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanup();
  });
  afterAll(async () => { await handle?.pool.end(); });

  it('keeps read-only defaults and config retrieval unpersisted', async () => {
    expect(await defaults.get(ENGINE_GROK)).toMatchObject({ model: 'grok-4.7', reasoning_effort: 'high' });
    expect(await configs.adminFetch(ENGINE_GROK)).toEqual({ status: 'missing', revision: null });
    const legacy = tracked((await management.register({ fqdn: `${randomUUID()}.grok-read.test`, secure: true, engines: ['codex'] })).host);
    const out = await new HostAgentsService(db, { publicBaseUrl: 'https://grok-defaults.test', keyring: testKeyring() })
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
      const rendered = await new HostAgentsService(db, { publicBaseUrl: 'https://grok-defaults.test', keyring: testKeyring() })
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
    const outcomes = await Promise.all(Array.from({ length: 4 }, () => new ModelDefaultsService(db).ensureGrokDefaults()));
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    expect(await db.select().from(clientConfigDocuments).where(eq(clientConfigDocuments.engine, ENGINE_GROK))).toHaveLength(1);
  });

  it.each([
    'missing head',
    'deleted head visible to a reader',
  ] as const)('keeps authored policy canonical when its write races a locked initializer (%s)', async history => {
    if (history === 'deleted head visible to a reader') {
      await configs.store({ settings: { model: 'grok-4.7' } }, null, ENGINE_GROK);
      const reader = await handle!.pool.getConnection();
      onTestFinished(async () => {
        try { await reader.rollback(); } finally { reader.release(); }
      });
      await reader.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await reader.query('START TRANSACTION WITH CONSISTENT SNAPSHOT');
      await db.delete(clientConfigDocuments).where(eq(clientConfigDocuments.engine, ENGINE_GROK));
      const [oldHead] = await reader.execute('SELECT id FROM client_config_documents WHERE engine = ?', [ENGINE_GROK]);
      expect(oldHead).toHaveLength(1);
    }

    async function singleConnectionWriter() {
      const pool = mysql.createPool({ ...readDbConfig()!, connectionLimit: 1 });
      onTestFinished(() => pool.end());
      const connection = await pool.getConnection();
      const threadId = connection.threadId;
      connection.release();
      return { db: drizzle(pool, { schema, mode: 'default' }), threadId };
    }
    const initializerConnection = await singleConnectionWriter();
    const authorConnection = await singleConnectionWriter();
    const initializer = new ModelDefaultsService(initializerConnection.db);
    const author = new ClientConfigService(authorConnection.db);
    let releaseDefault!: () => void;
    let signalDefault!: () => void;
    const defaultGate = new Promise<void>(resolve => { releaseDefault = resolve; });
    const defaultEntered = new Promise<void>(resolve => { signalDefault = resolve; });
    let paused = false;
    const originalSet = ModelDefaultsService.prototype.set;
    vi.spyOn(ModelDefaultsService.prototype, 'set').mockImplementation(async function(this: ModelDefaultsService, engine, input) {
      if (!paused && engine === ENGINE_GROK && (input as { model: string }).model === 'grok-4.7') {
        paused = true;
        signalDefault();
        await defaultGate;
      }
      return originalSet.call(this, engine, input);
    });
    const initialization = initializer.ensureGrokDefaults();
    await Promise.race([
      defaultEntered,
      initialization.then(() => { throw new Error('initializer skipped its write'); }),
    ]);
    const authored = author.store({ settings: {
      model: 'grok-4.5', reasoning_effort: 'low', orchestrator_mcp_enabled: false,
      mcp_servers: [{ name: 'operator-race', command: 'local-policy-mcp' }],
    } }, null, ENGINE_GROK);
    // Both an insert into an empty range and a locking read of a delete-marked
    // record can wait here. Observe the actual lock between these two writers.
    const contention = vi.waitFor(async () => {
      const [rows] = await db.execute(sql`
        SELECT 1 FROM performance_schema.data_lock_waits w
        JOIN performance_schema.data_locks l
          ON l.ENGINE = w.ENGINE AND l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
        WHERE w.REQUESTING_THREAD_ID = PS_THREAD_ID(${authorConnection.threadId})
          AND w.BLOCKING_THREAD_ID = PS_THREAD_ID(${initializerConnection.threadId})
          AND l.OBJECT_SCHEMA = DATABASE() AND l.OBJECT_NAME = 'client_config_documents'
        LIMIT 1`);
      expect(rows).toHaveLength(1);
    }, { timeout: 3_000 }).finally(releaseDefault);
    try {
      await Promise.all([contention, initialization, authored]);
    } finally {
      // Drain both transactions before cleanup even if the contention check fails.
      releaseDefault();
      await Promise.allSettled([initialization, authored]);
    }
    const { revision, sha256 } = await authored;
    expect(await configs.adminFetch(ENGINE_GROK)).toMatchObject({ revision, sha256, settings: {
      model: 'grok-4.5', reasoning_effort: 'low', orchestrator_mcp_enabled: false,
      mcp_servers: [expect.objectContaining({ name: 'operator-race', command: 'local-policy-mcp' })],
    } });
  });
});

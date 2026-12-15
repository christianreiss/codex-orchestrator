import { HostSpawnService } from '../../../src/services/host-spawn.js';
import { HostManagementService } from '../../../src/services/host-management.js';
import { makeAdminEventsWriter } from '../../../src/services/admin-events-writer.js';
import { SettingsService } from '../../../src/services/settings.js';
import { ClientConfigService } from '../../../src/services/client-config.js';
import { withOwnerActionIdentity } from '../../../src/control-plane/state/runtime.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import { loadBaseline } from '../../../src/db/migrator.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  getTestDb,
  isolatedDbSetupTimeoutMs,
  isolatedDbTeardownTimeoutMs,
  readDbConfig,
} from '../../helpers/test-db.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { resetEnvCache } from '../../../src/env.js';
import { buildServer } from '../../../src/server.js';
import { McpSessionService } from '../../../src/services/mcp-session.js';
import { ClaudeUsageService } from '../../../src/services/claude-usage.js';
import { AuthorizationModeService } from '../../../src/services/authorization-mode.js';
import { installSqlBudget } from '../../helpers/sql-budget.js';
import { ControlPlaneOwnership } from '../../../src/control-plane/owner.js';
import { ChatAttachments } from '../../../src/services/agent-chat/attachments.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { agentBusGroups, versions } from '../../../src/db/schema.js';
import { loadWrapperRollout } from '../../../src/services/wrapper-rollout.js';
import { publishWrapper } from '../../helpers/wrapper-store.js';
import { eq } from 'drizzle-orm';
import { OpenAiKeyService } from '../../../src/services/openai-keys.js';
import { flushGatewayKeyUsage } from '../../../src/services/gateway-key-usage.js';
import { acquireOfflineDatabase } from '../../../src/ops/offline-database.js';

const handle = await getTestDb();
describe.skipIf(!handle)('complete owner server composition', () => {
  const config = readDbConfig()!;
  const database = 'owner_server_' + randomUUID().replaceAll('-', '');
  let root: string;
  let databaseCreated = false;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'orchestrator-owner-test-'));
    await publishWrapper(root, '2.0.0');
    await handle!.pool.query('CREATE DATABASE ??', [database]);
    databaseCreated = true;
    const bootstrap = await mysql.createConnection({
      ...config,
      database,
    });
    try {
      // Start with an empty ledger so the timed server boot applies every migration.
      for (const statement of await loadBaseline()) await bootstrap.query(statement);
    } finally {
      await bootstrap.end();
    }
  }, isolatedDbSetupTimeoutMs);

  afterAll(async () => {
    try {
      if (databaseCreated) await handle!.pool.query('DROP DATABASE ??', [database]);
    } finally {
      try {
        if (root) await rm(root, { recursive: true, force: true });
      } finally {
        await handle?.pool.end();
      }
    }
  }, isolatedDbTeardownTimeoutMs);

  it('boots the actual HTTP server under one owner, serves metadata without SQL, and releases ownership on close', async () => {
    testKeyring();
    for (const [name, value] of Object.entries({
      DB_HOST: String(config.host),
      DB_PORT: String(config.port || 3306),
      DB_USERNAME: String(config.user),
      DB_PASSWORD: String(config.password || ''),
      DB_DATABASE: database,
      DATA_ROOT: root,
      AUTH_RUNNER_URL: '',
      AUTH_RUNNER_SHARED_SECRET: '',
      PUBLIC_BASE_URL: 'https://owner.fixture.test',
      RUN_MIGRATIONS_ON_BOOT: '1',
      CXX_COMMUNICATOR_ENABLED: '1',
      CXX_COMMUNICATOR_SYNC_ENABLED: '1',
      MIGRATIONS_DIR: join(process.cwd(), 'src/db/migrations'),
    }))
      vi.stubEnv(name, value);
    resetEnvCache();
    let app: Awaited<ReturnType<typeof buildServer>> | undefined;
    try {
      const pools = vi.spyOn(mysql, 'createPool');
      app = await buildServer();
      await app.ready();
      const pool = pools.mock.results.at(-1)!.value as mysql.Pool;
      pools.mockRestore();
      expect(app.controlPlane.ownership.status()).toBe('ready');
      expect((await app.inject('/healthz')).statusCode).toBe(200);
      // API traffic off pauses the fleet, not the probes: the container healthcheck and
      // `compose up --wait` read them, and the state route turns traffic back on.
      const readyBefore = await app.inject('/readyz');
      await new SettingsService(app.db).set('api_disabled', '1');
      expect((await app.inject('/versions')).json()).toMatchObject({ code: 'api_disabled' });
      expect((await app.inject('/healthz')).statusCode).toBe(200);
      const readyOff = await app.inject('/readyz');
      expect(readyOff.statusCode).toBe(readyBefore.statusCode);
      expect(readyOff.body).not.toContain('api_disabled');
      const state = await app.inject('/admin/api/state');
      expect(state.statusCode).not.toBe(503);
      expect(state.body).not.toContain('api_disabled');
      await new SettingsService(app.db).set('api_disabled', '0');
      expect((await app.inject('/versions')).statusCode).toBe(200);
      const runtime = app.controlPlane.runtime;
      await expect(acquireOfflineDatabase(handle!.pool, database)).rejects.toThrow(
        'Another control-plane owner',
      );
      const host = runtime.state
        .snapshot()
        .hosts.all()
        .find((row) => row.internalRole === 'advisor')!;
      expect(host).toBeDefined();
      // What a first start provides, read back from RAM and from SQL.
      const daemon = () => app!.controlPlane.runtime.state.snapshot().table('hostDaemons').get(host.id)!;
      expect(daemon().settings).toMatchObject({ enabled: true, username: 'advisor', default_cwd: '/work', max_parallel: 8 });
      const policies = runtime.state.snapshot().table('agentsDocuments').by('engine', 'codex');
      expect(policies).toHaveLength(1);
      expect(runtime.state.snapshot().setting('wrapper_version_codex')).toBe('2.0.0');
      expect((await app.db.select().from(versions).where(eq(versions.name, 'wrapper_version_kimi')))[0]?.version).toBe('2.0.0');
      const tokens = new McpSessionService(app.db),
        issued = await tokens.issue(host.id);
      const keys = new OpenAiKeyService({ db: app.db });
      const issuedKeys = await Promise.all(
        (['codex', 'claude', 'grok', 'kimi'] as const).map(async (engine) => ({
          engine,
          ...(await keys.issue({ engine, name: engine + ' fixture' })),
        })),
      );
      const budget = installSqlBudget(pool);
      budget.track(app.controlPlane.ownership.heldConnection());
      try {
        const usage = new ClaudeUsageService(app.db),
          authorization = new AuthorizationModeService(app.db);
        budget.reset();
        for (let i = 0; i < 100; i++) {
          expect((await tokens.verify(issued.token))?.id).toBe(host.id);
          await authorization.getMode();
          await usage.latest();
        }
        for (let i = 0; i < 5; i++) expect((await app.inject('/readyz')).statusCode).toBe(503);
        for (const key of issuedKeys)
          for (let i = 0; i < 20; i++) {
            expect((await keys.findActiveByBearer(key.key, key.engine))?.id).toBe(key.record.id);
            await keys.touch(key.record.id);
          }
        expect(budget.snapshot()).toEqual([]);
      } finally {
        budget.restore();
      }
      await flushGatewayKeyUsage(runtime);
      for (const key of issuedKeys) {
        expect((await keys.listByEngine(key.engine)).find((row) => row.id === key.record.id)?.useCount).toBe(20);
        await keys.setActive(key.record.id, false, key.engine);
        expect(await keys.findActiveByBearer(key.key, key.engine)).toBeNull();
      }
      const registration = new HostManagementService({
        db: app.db, keyring: app.keyring,
        env: { ...app.env, DEFAULT_HOST_ENGINES: 'codex,claude,grok,kimi' },
        events: makeAdminEventsWriter(app.db),
      });
      const principal = { principal: 'system:test', revalidate() {} };
      // A prepared action permits exactly one domain command, including Grok
      // first-use defaults, credentials and the insecure window.
      const registered = await withOwnerActionIdentity(
        { id: randomUUID(), principal, revalidateTarget() {} },
        () => registration.register({ fqdn: 'registered-owner.fixture.test', secure: false }),
      );
      expect(runtime.state.snapshot().hosts.get(registered.host.id)?.engines).toBe('codex,claude,grok,kimi');
      expect(
        new Date(runtime.state.snapshot().hosts.get(registered.host.id)!.insecureEnabledUntil!).getTime(),
      ).toBeGreaterThan(Date.now());
      expect(runtime.state.snapshot().table('clientConfigDocuments').by('engine', 'grok')).toHaveLength(1);
      const hosts = new HostManagementService({
        db: app.db,
        keyring: app.keyring,
        env: app.env,
        events: makeAdminEventsWriter(app.db),
      });
      const source = await hosts.register({
        fqdn: 'spawn-source.fixture.test',
        engines: ['codex'],
        vip: true,
        secure: true,
        reverse_dns_mode: 'disabled',
      });
      await new ClientConfigService(app.db).store({ settings: { orchestrator_mcp_enabled: true, mcp_servers: [] } });
      const syncHeaders = { 'x-api-key': source.apiKeyPlain, 'x-engine': 'codex' };
      for (const request of [
        { method: 'GET' as const, path: '/skills', body: {} },
        { method: 'POST' as const, path: '/sync/bootstrap', body: { engine: 'codex', include_auth: false } },
      ]) {
        const direct = await app.inject({ method: request.method, url: request.path, headers: syncHeaders, ...(request.method === 'POST' ? { payload: request.body } : {}) });
        expect(direct.statusCode, direct.body).toBe(200);
        const cached = await app.inject({ method: 'POST', url: '/sync/cache', headers: syncHeaders, payload: { protocol: 2, request_id: randomUUID(), ...request, known: {} } });
        expect(cached.statusCode, cached.body).toBe(200);
        expect(cached.json().data.status).toBe(200);
      }
      await new SettingsService(app.db).set('host_spawn_enabled', '1');
      await new SettingsService(app.db).set('agent_messaging_enabled', '1');
      const spawn = new HostSpawnService({ db: app.db, keyring: app.keyring, env: app.env } as RouteContext);
      const spawnInput = {
        fqdn: 'spawn-target.fixture.test',
        engines: ['codex', 'claude', 'grok', 'kimi'],
        secure: true,
        client_message_id: randomUUID(),
        daemon: { mode: 'permanent', username: 'root', default_cwd: '/tmp' },
      };
      const prepared = await withOwnerActionIdentity(
        { id: randomUUID(), principal, revalidateTarget() {} },
        () => spawn.prepare(spawnInput, source.host.id),
      );
      expect((await spawn.prepare(spawnInput, source.host.id)).operation_id).toBe(prepared.operation_id);
      await expect(
        spawn.prepare({ ...spawnInput, fqdn: 'different.fixture.test' }, source.host.id),
      ).rejects.toThrow('different input');
      expect(await spawn.status({ operation_id: prepared.operation_id }, source.host.id)).toMatchObject({
        state: 'registered',
        daemon_connected: false,
      });
      await spawn.complete(prepared.host_id);
      expect(await spawn.status({ operation_id: prepared.operation_id }, source.host.id)).toMatchObject({
        state: 'installed',
        daemon_connected: false,
      });
      const groupId = randomUUID(),
        now = new Date().toISOString();
      await mutateOwnerState(runtime, {
        kind: 'fixture.group',
        payload: { id: groupId },
        prepare(ctx) {
          const row = {
            id: groupId,
            slug: groupId,
            title: 'Upload fixture',
            description: null,
            createdByAddressId: randomUUID(),
            createdAt: now,
            updatedAt: now,
          };
          ctx.draft.upsert('agentBusGroups', row);
          ctx.write((tx) => tx.insert(agentBusGroups).values(row));
          return null;
        },
      });
      const files = new ChatAttachments(app.db, app.keyring, root),
        id = randomUUID(),
        bytes = Buffer.from('durable upload fixture'),
        digest = createHash('sha256').update(bytes).digest('hex');
      await files.create(groupId, 'room:admin:1', {
        id,
        name: 'fixture.txt',
        mime_type: 'text/plain',
        size_bytes: bytes.length,
        sha256: digest,
      });
      await files.put(groupId, 'room:admin:1', id, 0, bytes.subarray(0, 8).toString('base64'));
      // Lost metadata ACK after a partial file write: retry compares the prefix.
      const { appendFile } = await import('node:fs/promises');
      await appendFile(files.path(id), bytes.subarray(8, 12));
      await files.put(groupId, 'room:admin:1', id, 8, bytes.subarray(8).toString('base64'));
      await files.put(groupId, 'room:admin:1', id, 8, bytes.subarray(8).toString('base64'));
      await expect(
        files.put(groupId, 'room:admin:1', id, 8, Buffer.from('wrong').toString('base64')),
      ).rejects.toThrow('retry bytes differ');
      expect(await files.seal(groupId, 'room:admin:1', id)).toMatchObject({
        status: 'ready',
        sha256: digest,
        uploaded_bytes: bytes.length,
      });
      expect(runtime.state.snapshot().table('agentChatAttachments').get(id)).not.toHaveProperty(
        'metadataEnc',
      );
      await files.discard(groupId, 'room:admin:1', id);
      await expect(files.info(groupId, id)).rejects.toThrow('Attachment not found');
      await app.close();
      app = undefined;
      const replacement = new ControlPlaneOwnership(handle!.pool, database);
      try {
        await replacement.acquire();
      } finally {
        await replacement.close();
      }

      // The next start after a deploy: a newer cxx, rollouts on, another advisor limit.
      await publishWrapper(root, '2.1.0');
      vi.stubEnv('CXX_WRAPPER_ROLLOUT_ENABLED', '1');
      vi.stubEnv('ADVISOR_MAX_PARALLEL', '3');
      resetEnvCache();
      app = await buildServer();
      await app.ready();
      expect(daemon().settings).toMatchObject({ enabled: true, max_parallel: 3 });
      const next = app.controlPlane.runtime.state.snapshot();
      expect(next.hosts.all().filter((row) => row.internalRole === 'advisor').map((row) => row.id)).toEqual([host.id]);
      expect(next.table('agentsDocuments').by('engine', 'codex')).toHaveLength(1);
      expect(next.setting('wrapper_version_codex')).toBe('2.1.0');
      expect(await loadWrapperRollout(app.db)).toMatchObject({ from_version: '2.0.0', target_version: '2.1.0', status: 'active' });
      await app.close();
      app = undefined;
    } finally {
      await app?.close();
      vi.unstubAllEnvs();
      resetEnvCache();
    }
  }, 120000);
});

import Fastify from 'fastify';
import { randomBytes, randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  agentBusAddresses,
  agentEvents,
  agentNameLeases,
  agentNamePool,
  agentSessions,
  hosts,
} from '../../../src/db/schema.js';
import { loadMigrations, runMigrations } from '../../../src/db/migrator.js';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { registerAgentMessagingRoutes } from '../../../src/routes/agent-messaging/index.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { AgentMessagingService } from '../../../src/services/agent-messaging.js';
import type { AgentDiscoveryFilters } from '../../../src/services/agent-messaging/discovery.js';
import type { WorkspaceInput } from '../../../src/services/agent-messaging/workspace.js';
import { nowIso } from '../../../src/util/timestamp.js';
import { createIsolatedTestDb, isolatedDbTeardownTimeoutMs, readDbConfig } from '../../helpers/test-db.js';
import { messagingOwner, type MessagingOwner } from '../../helpers/messaging-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

// Its own database: a list of the whole fleet also counts sessions other suites leave behind.
const handle = readDbConfig() ? await createIsolatedTestDb('messaging') : null;
const workspace = (
  cwd = '/repo',
  root = '/repo',
  common = '/repo/.git',
  origin = 'git@example.org:team/repo.git',
): WorkspaceInput => ({
  cwd,
  git_status: 'repository',
  git_root: root,
  git_common_dir: common,
  origin_url: origin,
});

describe.skipIf(!handle)('directory, checkout and project discovery on MySQL', { timeout: 120_000 }, () => {
  const db = handle?.db;
  const testHosts: (typeof hosts.$inferSelect)[] = [];
  let service: AgentMessagingService;
  let owner: MessagingOwner;
  async function cleanup() {
    if (!testHosts.length) return;
    const hostIds = testHosts.map((h) => h.id);
    const ids = (await db!.select().from(agentSessions).where(inArray(agentSessions.hostId, hostIds))).map(
      (s) => s.id,
    );
    if (ids.length) {
      await db!
        .update(agentNamePool)
        .set({ currentSessionId: null })
        .where(inArray(agentNamePool.currentSessionId, ids));
      await db!.delete(agentNameLeases).where(inArray(agentNameLeases.sessionId, ids));
      await db!.delete(agentEvents).where(inArray(agentEvents.sessionId, ids));
    }
    await db!.delete(agentSessions).where(inArray(agentSessions.hostId, hostIds));
    await db!.delete(agentBusAddresses).where(inArray(agentBusAddresses.hostId, hostIds));
  }
  beforeAll(async () => {
    // Exercise the upgrade path as well as the generated fresh-install schema.
    const connection = await handle!.pool.getConnection();
    try {
      const [columns] = await connection.query("SHOW COLUMNS FROM agent_sessions LIKE 'workspace'");
      if ((columns as unknown[]).length)
        await connection.query('ALTER TABLE agent_sessions DROP COLUMN workspace');
      const migration = (await loadMigrations()).find((m) => m.filename === '0059_agent_workspace.sql')!;
      for (const statement of migration.statements) await connection.query(statement);
    } finally {
      connection.release();
    }
    await runMigrations(handle!.pool);
    for (let i = 0; i < 2; i++) {
      const fqdn = `ztest-discovery-${randomUUID()}.example`;
      await db!
        .insert(hosts)
        .values({
          fqdn,
          apiKey: randomBytes(32).toString('hex'),
          secure: 1,
          status: 'active',
          engines: 'codex,claude,grok,kimi',
          createdAt: nowIso(),
          updatedAt: nowIso(),
        });
      testHosts.push((await db!.select().from(hosts).where(eq(hosts.fqdn, fqdn)))[0]!);
    }
    await db!.execute(
      sql`INSERT INTO versions (name,version,updated_at) VALUES ('agent_messaging_enabled','1',${nowIso()}) ON DUPLICATE KEY UPDATE version='1'`,
    );
  }, 120_000);
  beforeEach(async () => {
    await cleanup();
    owner = await messagingOwner(db!);
    service = owner.connect(new AgentMessagingService(owner.db, loadTestEnv(), testKeyring()));
  });
  afterEach(() => owner.close());
  afterAll(async () => {
    await cleanup();
    if (testHosts.length)
      await db!.delete(hosts).where(
        inArray(
          hosts.id,
          testHosts.map((h) => h.id),
        ),
      );
    await handle?.close();
  }, isolatedDbTeardownTimeoutMs);
  async function launch(
    ws: WorkspaceInput | undefined = workspace(),
    host = testHosts[0]!,
    engine: 'codex' | 'claude' | 'grok' | 'kimi' = 'codex',
    cwd = '/repo',
  ) {
    const input = {
      sessionId: randomUUID(),
      bridgeToken: randomBytes(32).toString('base64url'),
      engine,
      username: 'same-user',
      cwd: ws?.cwd ?? cwd,
      workspace: ws,
      invocationKind: 'interactive' as const,
      upstreamSessionId: randomUUID(),
    };
    const result = await service.registerSession(host, input);
    return { input, host, address: result.address as { id: string; address: string; name: string } };
  }
  async function list(agent: Awaited<ReturnType<typeof launch>>, filters: AgentDiscoveryFilters = {}) {
    return (await service.listAddresses(agent.input.sessionId, agent.input.bridgeToken, filters)) as {
      addresses: Array<{
        address: string;
        cwd: string;
        task_title: string | null;
        match_reason: string;
        presence: string;
      }>;
      total: number;
      next_offset?: number;
      effective_scope: string;
      checkout_root?: string | null;
      coverage: { limited: boolean; peers_without_workspace: number };
    };
  }

  it('lists every session in one directory and combines subdirectories, worktrees and cross-host clones before paging', async () => {
    const caller = await launch();
    const same = await launch();
    const sub = await launch(workspace('/repo/api'), testHosts[0], 'claude');
    const linked = await launch(workspace('/linked', '/linked', '/repo/.git', ''), testHosts[0], 'grok');
    const remote = await launch(
      workspace('/other', '/other', '/other/.git', 'https://u:secret@example.org/team/repo.git?token=secret'),
      testHosts[1],
    );
    await launch(workspace('/unrelated', '/unrelated', '/unrelated/.git', 'git@example.org:other/repo.git'));
    expect((await list(caller, { scope: 'directory' })).addresses.map((p) => p.address)).toEqual([
      same.address.address,
    ]);
    const all = await list(caller, { scope: 'project', includeOffline: false });
    expect(all.total).toBe(4);
    expect(new Set(all.addresses.map((p) => p.address))).toEqual(
      new Set([same, sub, linked, remote].map((a) => a.address.address)),
    );
    expect(all.addresses.find((p) => p.address === remote.address.address)?.match_reason).toBe(
      'same_repository',
    );
    expect(all.addresses.find((p) => p.address === linked.address.address)?.match_reason).toBe('same_clone');
    const first = await list(caller, { scope: 'project', limit: 2 });
    const last = await list(caller, { scope: 'project', limit: 2, offset: first.next_offset });
    expect(new Set([...first.addresses, ...last.addresses].map((p) => p.address)).size).toBe(4);
    expect(
      (await list(caller, { scope: 'project', engine: 'claude' })).addresses.map((p) => p.address),
    ).toEqual([sub.address.address]);
    expect((await list(caller, { scope: 'project', name: linked.address.name })).total).toBe(1);
    const [stored] = await db!
      .select()
      .from(agentSessions)
      .where(eq(agentSessions.id, remote.input.sessionId));
    expect(JSON.stringify(stored!.workspace)).not.toMatch(/secret|origin_url|example.org/);
  });

  it('filters by normalized host fqdn in SQL before paging, combined with scope and online', async () => {
    const caller = await launch();
    const local = await launch();
    const remote = await launch(workspace(), testHosts[1]);
    // Stored fqdns are only trimmed at registration; the filter normalizes both sides.
    await owner.patch('hosts', testHosts[1]!.id, { fqdn: `${testHosts[1]!.fqdn.toUpperCase()}.` });
    try {
      const remoteFqdn = testHosts[1]!.fqdn;
      expect((await list(caller, { fqdns: [remoteFqdn] })).addresses.map((p) => p.address)).toEqual([remote.address.address]);
      expect((await list(caller, { fqdns: [`${remoteFqdn.toUpperCase()}..`, testHosts[0]!.fqdn] })).total).toBe(2);
      expect(await list(caller, { fqdns: ['missing.example'] })).toMatchObject({ total: 0, addresses: [] });
      expect((await list(caller, { scope: 'project', includeOffline: false, fqdns: [testHosts[0]!.fqdn] })).addresses.map((p) => p.address))
        .toEqual([local.address.address]);
      expect((await list(caller, { scope: 'checkout', fqdns: [remoteFqdn] })).total).toBe(0);
      await expect(list(caller, { fqdns: ['.'] })).rejects.toMatchObject({ name: 'ValidationError' });
    } finally {
      await owner.patch('hosts', testHosts[1]!.id, { fqdn: testHosts[1]!.fqdn });
    }
  });

  it('checkout occupancy excludes self, other worktrees, hosts and offline sessions before paging', async () => {
    const caller = await launch(workspace('/repo/api'));
    const same = await launch();
    const sub = await launch(workspace('/repo/frontend'), testHosts[0], 'claude');
    const stale = await launch(workspace('/repo/docs'), testHosts[0], 'grok');
    await launch(workspace('/linked', '/linked', '/repo/.git', ''), testHosts[0], 'grok');
    await launch(workspace(), testHosts[1]);
    owner.detach(stale.input.sessionId);
    const first = await list(caller, { scope: 'checkout', includeOffline: false, limit: 1 });
    expect(first).toMatchObject({ total: 2, checkout_root: '/repo', effective_scope: 'checkout', coverage: { limited: false } });
    const last = await list(caller, { scope: 'checkout', includeOffline: false, limit: 1, offset: first.next_offset });
    expect(new Set([...first.addresses, ...last.addresses].map((p) => p.address)))
      .toEqual(new Set([same.address.address, sub.address.address]));
    expect(first.addresses[0]?.match_reason).toBe('same_checkout');
    const legacy = await launch(workspace('/unknown', '/unknown', '/unknown/.git'), testHosts[0], 'grok');
    await owner.patch('agentSessions', legacy.input.sessionId, { workspace: null });
    expect((await list(caller, { scope: 'checkout', includeOffline: false })).coverage.limited).toBe(true);
  });

  it('returns native-bound task titles and drops stale, ended and disabled-engine peers from online discovery', async () => {
    const caller = await launch();
    const peer = await launch(workspace(), testHosts[1], 'grok');
    await db!
      .insert(agentEvents)
      .values({
        sessionId: peer.input.sessionId,
        clientEventId: randomUUID(),
        eventType: 'session_named',
        source: 'engine',
        payloadEnc: encrypt(
          JSON.stringify({ name: 'Review workspace', native_session_id: peer.input.upstreamSessionId }),
          testKeyring(),
        ),
        createdAt: nowIso(),
      });
    await owner.sync();
    expect((await list(caller, { scope: 'project', includeOffline: false })).addresses[0]?.task_title).toBe(
      'Review workspace',
    );
    await owner.patch('agentSessions', peer.input.sessionId, { upstreamSessionId: randomUUID() });
    expect((await list(caller, { scope: 'project' })).addresses[0]?.task_title).toBeNull();
    owner.detach(peer.input.sessionId);
    expect((await list(caller, { scope: 'project', includeOffline: false })).total).toBe(0);
    expect((await list(caller, { scope: 'project' })).addresses[0]?.presence).toBe('resumable');
    await owner.attachSession(peer.input.sessionId);
    expect((await list(caller, { scope: 'project', includeOffline: false })).total).toBe(1);
    await owner.patch('agentSessions', peer.input.sessionId, { endedAt: nowIso() });
    expect((await list(caller, { scope: 'project', includeOffline: false })).total).toBe(0);
    await owner.patch('hosts', peer.host.id, { engines: 'codex,claude' });
    try {
      expect((await list(caller, { scope: 'project' })).total).toBe(0);
    } finally {
      await owner.patch('hosts', peer.host.id, { engines: 'codex,claude,grok,kimi' });
    }
  });

  it('marks partial coverage, includes non-Git project children and refreshes metadata on registration retry and resume', async () => {
    const caller = await launch();
    const legacy = await launch();
    await owner.patch('agentSessions', legacy.input.sessionId, { workspace: null });
    expect(await list(caller, { scope: 'project' })).toMatchObject({
      total: 1,
      coverage: { limited: true, peers_without_workspace: 1 },
    });
    expect(await list(legacy, { scope: 'project' })).toMatchObject({
      total: 1,
      effective_scope: 'project',
      coverage: { limited: true },
    });
    const nonGit = { cwd: '/repo', git_status: 'none' as const, git_root: null, git_common_dir: null };
    await service.registerSession(legacy.host, { ...legacy.input, workspace: nonGit });
    const child = await launch(workspace('/repo/api'));
    const scoped = await list(legacy, { scope: 'project' });
    expect(scoped).toMatchObject({ total: 2, effective_scope: 'project', coverage: { limited: false } });
    expect(scoped.addresses.find((peer) => peer.address === child.address.address)?.match_reason).toBe('project_subdirectory');
    await service.finishSession(legacy.input.sessionId, legacy.input.bridgeToken, 'completed');
    const resumedInput = {
      ...legacy.input,
      sessionId: randomUUID(),
      bridgeToken: randomBytes(32).toString('base64url'),
      resumed: true,
      workspace: workspace('/repo', '/repo', '/repo/.git', 'git@example.org:new/project.git'),
    };
    const resumed = await service.registerSession(legacy.host, resumedInput);
    expect((resumed.address as { address: string }).address).toBe(legacy.address.address);
    const [stored] = await db!
      .select()
      .from(agentSessions)
      .where(eq(agentSessions.id, resumedInput.sessionId));
    expect(stored!.workspace).toMatchObject({ git_status: 'repository', cwd: '/repo' });
    const migration = (await loadMigrations()).find((m) => m.filename === '0059_agent_workspace.sql')!;
    const connection = await handle!.pool.getConnection();
    try {
      for (let pass = 0; pass < 2; pass++)
        for (const statement of migration.statements) await connection.query(statement);
    } finally {
      connection.release();
    }
    expect(
      (await db!.select().from(agentSessions).where(eq(agentSessions.id, resumedInput.sessionId)))[0]!
        .workspace,
    ).toEqual(stored!.workspace);
  });

  it('authenticates the scoped HTTP endpoint and preserves the fleet default', async () => {
    const caller = await launch();
    const same = await launch();
    await launch(workspace('/other', '/other', '/other/.git', 'git@example.org:other/repo.git'));
    const app = Fastify({ logger: false });
    await app.register(envelopePlugin);
    app.decorate('requireAdmin', async () => {});
    app.decorate('resolveAdmin', async () => null);
    await registerAgentMessagingRoutes(app, {
      db: owner.db,
      env: loadTestEnv(),
      keyring: testKeyring(),
    } as RouteContext);
    const url = `/host/agent-sessions/${caller.input.sessionId}/agent-messaging/list`;
    try {
      expect((await app.inject({ method: 'POST', url, payload: { scope: 'project' } })).statusCode).toBe(403);
      const headers = { 'x-agent-bridge-token': caller.input.bridgeToken };
      const scoped = await app.inject({ method: 'POST', url, headers, payload: { scope: 'directory' } });
      expect(scoped.statusCode).toBe(200);
      expect(scoped.json()).toMatchObject({
        scope: 'directory',
        total: 1,
        addresses: [{ address: same.address.address }],
      });
      const checkout = await app.inject({ method: 'POST', url, headers, payload: { scope: 'checkout', include_offline: false } });
      expect(checkout.statusCode).toBe(200);
      expect(checkout.json()).toMatchObject({ scope: 'checkout', checkout_root: '/repo', total: 1,
        addresses: [{ address: same.address.address, match_reason: 'same_checkout' }] });
      expect((await app.inject({ method: 'POST', url, headers, payload: {} })).json()).toMatchObject({
        scope: 'fleet',
        total: 2,
      });
      expect(
        (await app.inject({ method: 'POST', url, headers, payload: { scope: 'wrong' } })).statusCode,
      ).toBe(422);
    } finally {
      await app.close();
    }
  });

  it('lists only the authenticated host for an operator shell, read-only and host-scoped', async () => {
    const local = await launch();
    const localClaude = await launch(workspace('/srv', '/srv', '/srv/.git'), testHosts[0]!, 'claude');
    const remote = await launch(workspace(), testHosts[1]!);
    const app = Fastify({ logger: false });
    await app.register(envelopePlugin);
    app.decorate('requireAdmin', async () => {});
    app.decorate('resolveAdmin', async () => null);
    await registerAgentMessagingRoutes(app, {
      db: owner.db,
      env: loadTestEnv(),
      keyring: testKeyring(),
    } as RouteContext);
    const url = '/host/agent-messaging/list';
    const headers = { 'x-api-key': testHosts[0]!.apiKey! };
    try {
      expect((await app.inject({ method: 'POST', url, payload: {} })).statusCode).toBe(401);
      const listed = await app.inject({ method: 'POST', url, headers, payload: {} });
      expect(listed.statusCode).toBe(200);
      const body = listed.json() as { scope: string; read_only: boolean; host_id: number; total: number; addresses: Array<{ address: string; host_id: number; queue_depth: number; accepted_work: number }> };
      expect(body).toMatchObject({ scope: 'host', read_only: true, enabled: true, host_id: testHosts[0]!.id, total: 2 });
      expect(body.addresses.map((a) => a.address).sort()).toEqual([local.address.address, localClaude.address.address].sort());
      expect(body.addresses.every((a) => a.host_id === testHosts[0]!.id && a.queue_depth === 0 && a.accepted_work === 0)).toBe(true);
      expect(body.addresses.map((a) => a.address)).not.toContain(remote.address.address);
      const claude = await app.inject({ method: 'POST', url, headers, payload: { engine: 'claude' } });
      expect(claude.json()).toMatchObject({ total: 1, addresses: [{ address: localClaude.address.address }] });
      // Host keys authenticate one host: no scope or host selection is accepted.
      expect((await app.inject({ method: 'POST', url, headers, payload: { host_id: testHosts[1]!.id } })).statusCode).toBe(422);
      expect((await app.inject({ method: 'POST', url, headers, payload: { scope: 'fleet' } })).statusCode).toBe(422);
    } finally {
      await app.close();
    }
  });
});

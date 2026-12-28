import Fastify from 'fastify';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { registerAgentMessagingRoutes } from '../../../src/routes/agent-messaging/index.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { AgentCoordination } from '../../../src/services/agent-coordination/index.js';
import { AgentReceiverService } from '../../../src/services/agent-receiver.js';
import { AgentPortalService } from '../../../src/services/agent-portal.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  agentBusAddresses,
  agentBusMessages,
  agentEvents,
  agentNameLeases,
  agentNamePool,
  agentSessions,
  hosts,
} from '../../../src/db/schema.js';
import { loadMigrations } from '../../../src/db/migrator.js';
import { AgentMessagingService } from '../../../src/services/agent-messaging.js';
import { agentNameKey, namedSessionTitle } from '../../../src/services/agent-messaging/names.js';
import { isoOffsetSeconds, nowIso } from '../../../src/util/timestamp.js';
import type { Engine } from '../../../src/util/engine.js';
import {
  createIsolatedTestDb,
  isolatedDbSetupTimeoutMs,
  isolatedDbTeardownTimeoutMs,
  readDbConfig,
  type TestDb,
} from '../../helpers/test-db.js';
import { messagingOwner, type MessagingOwner } from '../../helpers/messaging-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

describe.skipIf(!readDbConfig())('German launch name leases on MySQL', { timeout: 120_000 }, () => {
  let scoped: Awaited<ReturnType<typeof createIsolatedTestDb>>;
  let db: TestDb;
  let host: typeof hosts.$inferSelect;
  let service: AgentMessagingService;
  let owner: MessagingOwner;
  const sentinel = randomUUID();
  const identities: Array<{ sessionId: string; token: string }> = [];
  const exec = async (query: string) => await db!.execute(sql.raw(query));

  async function cleanup() {
    if (!host) return;
    const ids = (await db!.select().from(agentSessions).where(eq(agentSessions.hostId, host.id))).map(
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
    await db!
      .update(agentNamePool)
      .set({ currentSessionId: null })
      .where(eq(agentNamePool.currentSessionId, sentinel));
    const scope = `SELECT id FROM agent_bus_addresses WHERE host_id = ${host.id}`;
    await exec(`DELETE FROM agent_bus_conference_members WHERE address_id IN (${scope})`);
    await exec(`DELETE FROM agent_bus_conferences WHERE owner_address_id IN (${scope})`);
    await exec(
      `DELETE FROM agent_bus_messages WHERE sender_address_id IN (${scope}) OR target_address_id IN (${scope})`,
    );
    await exec(
      `DELETE FROM agent_bus_conversations WHERE address_a_id IN (${scope}) OR address_b_id IN (${scope})`,
    );
    await db!.delete(agentSessions).where(eq(agentSessions.hostId, host.id));
    await db!.delete(agentBusAddresses).where(eq(agentBusAddresses.hostId, host.id));
    identities.length = 0;
  }
  beforeAll(async () => {
    // This suite deliberately exhausts the entire global name pool. Four-engine
    // lifecycle suites can already consume every slot in the shared test DB.
    scoped = await createIsolatedTestDb('names');
    db = scoped.db;
    await db!.insert(hosts).values({
      fqdn: `ztest-names-${randomUUID()}.example`,
      apiKey: 'a'.repeat(64),
      secure: 1,
      status: 'active',
      engines: 'codex,claude,grok,kimi',
      createdAt: nowIso(),
      updatedAt: nowIso(),
    });
    [host] = (await db!
      .select()
      .from(hosts)
      .where(eq(hosts.apiKey, 'a'.repeat(64)))
      .orderBy(sql`${hosts.id} DESC`)
      .limit(1)) as [typeof host];
    await exec(
      "INSERT INTO versions (name,version,updated_at) VALUES ('agent_messaging_enabled','1','2026-10-08T00:00:00Z') ON DUPLICATE KEY UPDATE version='1'",
    );
  }, isolatedDbSetupTimeoutMs);
  beforeEach(async () => {
    await cleanup();
    owner = await messagingOwner(db);
    service = owner.connect(new AgentMessagingService(owner.db, loadTestEnv(), testKeyring()));
  });
  afterEach(async () => {
    owner.close();
    await cleanup();
  });
  afterAll(async () => { await scoped?.close(); }, isolatedDbTeardownTimeoutMs);

  async function launch(
    engine: Engine = 'codex',
    resume?: { address?: string; native: string | null; username: string },
  ) {
    const sessionId = randomUUID(),
      token = randomBytes(32).toString('base64url');
    identities.push({ sessionId, token });
    const input = {
      sessionId,
      bridgeToken: token,
      engine,
      username: resume?.username ?? randomUUID(),
      cwd: '/tmp/cxx-names',
      invocationKind: 'interactive' as const,
      upstreamSessionId: resume ? resume.native : engine === 'kimi' ? `session_${randomUUID()}` : randomUUID(),
      requestedAddress: resume?.address,
    };
    const result = await service.registerSession(host, input);
    const address = result.address as { id: string; address: string; name: string | null };
    return { sessionId, token, input, address, status: result.name_status, renamedFrom: result.renamed_from };
  }
  /** Leaves only these names free. */
  async function onlyFree(...keys: string[]) {
    await db!.update(agentNamePool).set({ currentSessionId: sentinel });
    await db!.update(agentNamePool).set({ currentSessionId: null }).where(inArray(agentNamePool.nameKey, keys));
    await owner.sync();
  }
  async function expireCooldown(id: string) {
    await db!
      .update(agentNameLeases)
      .set({ endedAt: isoOffsetSeconds(-172800), cooldownUntil: nowIso() })
      .where(eq(agentNameLeases.sessionId, id));
    await owner.sync();
  }

  it('seeds at least 500 distinct German names and re-applies without resetting an assignment', async () => {
    const pool = await db!.select().from(agentNamePool);
    expect(pool.length).toBeGreaterThanOrEqual(500);
    for (const name of ['Claudia', 'Tanja', 'Jessica', 'Paula', 'Bärbel', 'Dörte', 'Heidrun'])
      expect(pool.some((row) => row.name === name)).toBe(true);
    expect(new Set(pool.map((row) => row.nameKey)).size).toBe(pool.length);
    const agent = await launch();
    const migration = (await loadMigrations()).find((m) => m.filename === '0045_agent_launch_names.sql')!;
    for (const statement of migration.statements) await exec(statement);
    await owner.sync();
    expect((await service.translate(agent.address.name!)).uuid).toBe(agent.address.id);
  });
  it('allocates unique names across concurrent launches and all supported engines', async () => {
    const agents = await Promise.all(
      Array.from({ length: 12 }, (_, i) => launch((['codex', 'claude', 'grok', 'kimi'] as const)[i % 4])),
    );
    expect(new Set(agents.map((a) => a.address.name)).size).toBe(12);
    for (const agent of agents) {
      const retry = await service.registerSession(host, agent.input);
      expect((retry.address as { name: string }).name).toBe(agent.address.name);
      expect((await service.translate(agent.address.name!.toUpperCase())).uuid).toBe(agent.address.id);
      expect((await service.translate(agent.address.id)).name).toBe(agent.address.name);
      expect((await service.translate(agent.address.address)).name).toBe(agent.address.name);
    }
  });
  it('confirms only the authenticated active launch identity for all engines', async () => {
    for (const engine of ['codex', 'claude', 'grok', 'kimi'] as const) {
      const agent = await launch(engine);
      expect(await service.self(agent.sessionId, agent.token)).toMatchObject({
        identity_version: 1,
        name: agent.address.name,
        uuid: agent.address.id,
        address: agent.address.address,
        session_id: agent.sessionId,
        engine,
        native_session_id: agent.input.upstreamSessionId,
      });
      await expect(service.self(agent.sessionId, 'wrong-token')).rejects.toMatchObject({
        code: 'agent_bridge_unauthorized',
      });
      await service.finishSession(agent.sessionId, agent.token, 'completed');
      await expect(service.self(agent.sessionId, agent.token)).rejects.toMatchObject({
        code: 'agent_session_finished',
      });
    }
  });
  it('rolls back strict launches when every name is reserved', async () => {
    await db!.update(agentNamePool).set({ currentSessionId: sentinel });
    await owner.sync();
    const sessionId = randomUUID();
    await expect(
      service.registerSession(host, {
        sessionId,
        bridgeToken: randomBytes(32).toString('base64url'),
        engine: 'grok',
        username: randomUUID(),
        cwd: '/tmp/cxx-names',
        invocationKind: 'interactive',
        adapterCapabilities: { launch_identity_version: 1 },
      }),
    ).rejects.toMatchObject({ code: 'agent_name_pool_exhausted' });
    expect(await db!.select().from(agentSessions).where(eq(agentSessions.id, sessionId))).toHaveLength(0);
    expect(
      await db!.select().from(agentBusAddresses).where(eq(agentBusAddresses.currentSessionId, sessionId)),
    ).toHaveLength(0);
  });
  it('rejects a stale or unnamed self binding', async () => {
    const agent = await launch();
    await owner.patch('agentBusAddresses', agent.address.id, { bindingGeneration: 99 });
    await expect(service.self(agent.sessionId, agent.token)).rejects.toMatchObject({
      code: 'agent_identity_unavailable',
    });
    await owner.patch('agentBusAddresses', agent.address.id, { bindingGeneration: 0 });
    await owner.patch('agentSessions', agent.sessionId, { launchName: null });
    await expect(service.self(agent.sessionId, agent.token)).rejects.toMatchObject({
      code: 'agent_identity_unavailable',
    });
  });
  it('holds a name for 24h after exit, reports pool exhaustion and reuses exactly at the boundary', async () => {
    await onlyFree('claudia');
    const first = await launch();
    expect(first.address.name).toBe('Claudia');
    await service.finishSession(first.sessionId, first.token, 'completed');
    const ended = await service.translate('claudia');
    expect(ended.status).toBe('ended');
    const until = ended.cooldown_until;
    await service.finishSession(first.sessionId, first.token, 'completed');
    expect((await service.translate('claudia')).cooldown_until).toBe(until);
    expect((await launch('claude')).address.name).toBeNull();
    await expireCooldown(first.sessionId);
    await expect(service.translate('Claudia')).rejects.toMatchObject({ code: 'agent_name_not_found' });
    const next = await launch('grok');
    expect(next.address.name).toBe('Claudia');
    expect((await service.translate('claudia')).uuid).toBe(next.address.id);
    expect((await service.translate(first.address.id)).name).toBe('Claudia');
  });
  it('preserves the receiver UUID and historical name when a named send is retried after reuse', async () => {
    const sender = await launch();
    await onlyFree('claudia');
    const first = await launch('claude');
    const clientMessageId = randomUUID();
    const input = { to: 'Claudia', content: 'Review the API', clientMessageId };
    const receipt = await service.sendMessage(sender.sessionId, sender.token, input);
    await service.finishSession(first.sessionId, first.token, 'completed');
    await expireCooldown(first.sessionId);
    const next = await launch('grok');
    expect(next.address.name).toBe('Claudia');
    const retry = await service.sendMessage(sender.sessionId, sender.token, input);
    expect(retry.created).toBe(false);
    // Ending the first launch refreshes its address's live last_seen_at.
    // The durable message and historical name/UUID must still be identical.
    const original = receipt.message as Record<string, unknown>;
    expect(retry.message).toEqual({
      ...original,
      target: { ...(original.target as Record<string, unknown>), last_seen_at: expect.any(String) },
    });
    const [stored] = await db!
      .select()
      .from(agentBusMessages)
      .where(eq(agentBusMessages.clientMessageId, clientMessageId));
    expect(stored?.targetAddressId).toBe(first.address.id);
    expect(stored?.targetName).toBe('Claudia');
    const fresh = await service.sendMessage(sender.sessionId, sender.token, {
      ...input,
      clientMessageId: randomUUID(),
    });
    expect((fresh.message as Record<string, unknown>).target).toMatchObject({ id: next.address.id });
  });
  it('pins conference invitations to their first resolved UUID', async () => {
    const chair = await launch();
    await onlyFree('claudia');
    const first = await launch('claude');
    const conference = await service.openConference(chair.sessionId, chair.token, {
      topic: 'Review',
      purpose: 'Discuss the API',
    });
    const id = String(conference.conference_id);
    const invite = await service.inviteToConference(chair.sessionId, chair.token, {
      conferenceId: id,
      to: ['Claudia'],
    });
    expect(invite.results).toMatchObject([{ delivered: true, address: first.address.address }]);
    await service.finishSession(first.sessionId, first.token, 'completed');
    await expireCooldown(first.sessionId);
    const next = await launch('grok');
    const repeat = await service.inviteToConference(chair.sessionId, chair.token, {
      conferenceId: id,
      to: ['Claudia'],
    });
    expect(repeat.results).toMatchObject([
      { delivered: false, error: 'agent_messaging_conference_already_member' },
    ]);
    const messages = await db!
      .select()
      .from(agentBusMessages)
      .where(eq(agentBusMessages.targetAddressId, next.address.id));
    expect(messages).toHaveLength(0);
  });
  it('ends the name of an abandoned session and keeps it across brief offline periods', async () => {
    const env = loadTestEnv(), agent = await launch();
    const coordination = new AgentCoordination(owner.db, env, testKeyring(), service);
    owner.detach(agent.sessionId);
    await coordination.reconcileOwned(Date.now() + 300_000);
    expect((await service.translate(agent.address.name!)).status).toBe('active');
    owner.advance(env.AGENT_PORTAL_BRIDGE_TTL_SECONDS * 1000 + 24 * 3600_000);
    await coordination.reconcileOwned();
    expect((await service.translate(agent.address.name!)).status).toBe('ended');
    // Re-registration of this same lifecycle during quarantine can recover it.
    const recovered = await service.registerSession(host, agent.input);
    expect((recovered.address as { name: string }).name).toBe(agent.address.name);
    expect((await service.translate(agent.address.name!)).status).toBe('active');
  });
  it.each(['codex', 'claude', 'grok', 'kimi'] as const)(
    'preserves the original name and UUID across repeated %s resumes',
    async (engine) => {
      const first = await launch(engine);
      let active = first;
      for (let i = 0; i < 3; i++) {
        await service.finishSession(active.sessionId, active.token, 'completed');
        active = await launch(engine, {
          address: first.address.address,
          native: first.input.upstreamSessionId!,
          username: first.input.username,
        });
        expect(active.address).toMatchObject({ id: first.address.id, name: first.address.name });
        expect(await service.self(active.sessionId, active.token)).toMatchObject({
          name: first.address.name,
          uuid: first.address.id,
        });
        expect(await service.translate(first.address.name!)).toMatchObject({
          uuid: first.address.id,
          session_id: active.sessionId,
          status: 'active',
        });
        const sender = await launch(engine);
        const sent = await service.sendMessage(sender.sessionId, sender.token, {
          to: first.address.name!,
          content: 'Resume fixture',
          clientMessageId: randomUUID(),
        });
        expect((sent.message as { target: { id: string } }).target.id).toBe(first.address.id);
      }
      const [historical] = await db!
        .select()
        .from(agentSessions)
        .where(eq(agentSessions.id, first.sessionId));
      expect(historical?.launchName).toBe(first.address.name);
    },
  );
  it('restores an expired but unreassigned name and prefers original history over a legacy renamed address', async () => {
    const first = await launch();
    await service.finishSession(first.sessionId, first.token, 'completed');
    await expireCooldown(first.sessionId);
    await owner.patch('agentBusAddresses', first.address.id, { launchName: 'Legacy renamed label' });
    const resumed = await launch('codex', {
      native: first.input.upstreamSessionId!,
      username: first.input.username,
    });
    expect(resumed.address).toMatchObject({ id: first.address.id, name: first.address.name });
  });
  it.each(['held', 'in quarantine'])(
    'resumes under a fresh name when the old one is %s by another identity, without rebinding either',
    async (state) => {
      await onlyFree('claudia');
      const first = await launch();
      await service.finishSession(first.sessionId, first.token, 'completed');
      await expireCooldown(first.sessionId);
      const other = await launch('grok');
      expect(other.address.name).toBe('Claudia');
      if (state === 'in quarantine') await service.finishSession(other.sessionId, other.token, 'completed');
      await db!.update(agentNamePool).set({ currentSessionId: null }).where(eq(agentNamePool.nameKey, 'paula'));
      await owner.sync();
      const resume = () =>
        launch('codex', { address: first.address.address, native: first.input.upstreamSessionId!, username: first.input.username });
      const resumed = await resume();
      expect(resumed).toMatchObject({
        address: { id: first.address.id, name: 'Paula' }, status: 'renamed', renamedFrom: 'Claudia',
      });
      expect((await service.translate('Claudia')).uuid).toBe(other.address.id);
      expect((await service.translate('Paula')).uuid).toBe(first.address.id);
      // Later resumes keep the replacement, even once the old name is free again.
      await service.finishSession(resumed.sessionId, resumed.token, 'completed');
      if (state === 'held') await service.finishSession(other.sessionId, other.token, 'completed');
      await expireCooldown(other.sessionId);
      const again = await resume();
      expect(again).toMatchObject({ address: { id: first.address.id, name: 'Paula' }, status: 'assigned' });
    },
  );
  it('refuses a strict resume when its name is taken and no other is free', async () => {
    await onlyFree('claudia');
    const first = await launch();
    await service.finishSession(first.sessionId, first.token, 'completed');
    await expireCooldown(first.sessionId);
    await launch('grok');
    const sessionId = randomUUID();
    await expect(service.registerSession(host, {
      ...first.input, sessionId, requestedAddress: first.address.address, adapterCapabilities: { launch_identity_version: 1 },
    })).rejects.toMatchObject({ code: 'agent_name_pool_exhausted' });
    expect(await db!.select().from(agentSessions).where(eq(agentSessions.id, sessionId))).toHaveLength(0);
    expect(owner.snapshot().addresses.get(first.address.id)?.currentSessionId).toBeNull();
  });
  it.each(['codex', 'claude', 'grok', 'kimi'] as const)(
    'restores the name after late %s picker binding and retains provisional history',
    async (engine) => {
      const first = await launch(engine);
      await service.finishSession(first.sessionId, first.token, 'completed');
      const picker = await launch(engine, { native: null, username: first.input.username });
      expect(picker.address.name).not.toBe(first.address.name);
      const receiver = owner.connect(new AgentReceiverService(owner.db, loadTestEnv(), testKeyring()));
      const protocol =
        engine === 'codex' ? 'codex-queue-v1' : engine === 'claude' ? 'claude-channel-v1' : engine === 'grok' ? 'grok-acp-v1' : 'kimi-hooks-v1';
      await receiver.register(picker.sessionId, picker.token, {
        generation: randomUUID(),
        protocol,
        native_session_id: first.input.upstreamSessionId!,
      });
      expect(await service.self(picker.sessionId, picker.token)).toMatchObject({
        name: first.address.name,
        uuid: first.address.id,
        previous_names: expect.arrayContaining([picker.address.name]),
      });
      expect(await service.translate(picker.address.name!)).toMatchObject({
        uuid: picker.address.id,
        status: 'ended',
      });
      // The provisional name was leased under the picker's own address; the list
      // still finds the identity the session moved to by that name.
      const peer = await launch(engine);
      const listed = (await service.listAddresses(peer.sessionId, peer.token, { name: picker.address.name! })) as {
        addresses: Array<Record<string, unknown>>;
      };
      expect(listed.addresses).toContainEqual(
        expect.objectContaining({ id: first.address.id, matched_previous_name: picker.address.name }),
      );
      const leases = await db!
        .select()
        .from(agentNameLeases)
        .where(eq(agentNameLeases.sessionId, picker.sessionId));
      expect(leases).toHaveLength(2);
      expect(leases.filter((row) => !row.endedAt)).toHaveLength(1);
      const retry = await service.registerSession(host, {
        ...picker.input,
        requestedAddress: first.address.address,
        upstreamSessionId: first.input.upstreamSessionId,
      });
      expect(retry.address).toMatchObject({ id: first.address.id, name: first.address.name });
      await service.finishSession(picker.sessionId, picker.token, 'completed');
      expect((await service.translate(first.address.name!)).status).toBe('ended');
      expect((await service.translate(picker.address.name!)).status).toBe('ended');
    },
  );
  it('binds late under a fresh name when the original one is reused', async () => {
    await onlyFree('claudia');
    const first = await launch();
    await service.finishSession(first.sessionId, first.token, 'completed');
    await expireCooldown(first.sessionId);
    const other = await launch();
    // Free the remainder of the pool for the provisional launch.
    await db!
      .update(agentNamePool)
      .set({ currentSessionId: null })
      .where(eq(agentNamePool.currentSessionId, sentinel));
    await owner.sync();
    const picker = await launch('codex', { native: null, username: first.input.username });
    const receiver = owner.connect(new AgentReceiverService(owner.db, loadTestEnv(), testKeyring()));
    await receiver.register(picker.sessionId, picker.token, {
      generation: randomUUID(),
      protocol: 'codex-queue-v1',
      native_session_id: first.input.upstreamSessionId!,
    });
    const self = await service.self(picker.sessionId, picker.token);
    expect(self).toMatchObject({ uuid: first.address.id, native_session_id: first.input.upstreamSessionId });
    expect(self.name).toBeTruthy();
    expect(self.name).not.toBe('Claudia');
    expect((await service.translate(String(self.name))).uuid).toBe(first.address.id);
    expect(await service.self(other.sessionId, other.token)).toMatchObject({
      uuid: other.address.id,
      name: 'Claudia',
    });
  });
  it('finds a renamed agent by its earlier name without resolving that name to it', async () => {
    await onlyFree('claudia');
    const first = await launch();
    await service.finishSession(first.sessionId, first.token, 'completed');
    await expireCooldown(first.sessionId);
    const other = await launch();
    await db!
      .update(agentNamePool)
      .set({ currentSessionId: null })
      .where(eq(agentNamePool.currentSessionId, sentinel));
    await owner.sync();
    const picker = await launch('codex', { native: null, username: first.input.username });
    const receiver = owner.connect(new AgentReceiverService(owner.db, loadTestEnv(), testKeyring()));
    await receiver.register(picker.sessionId, picker.token, {
      generation: randomUUID(),
      protocol: 'codex-queue-v1',
      native_session_id: first.input.upstreamSessionId!,
    });
    const renamed = String((await service.self(picker.sessionId, picker.token)).name);
    expect(renamed).not.toBe('Claudia');
    // The name belongs to its current holder; the list also shows the agent that had it.
    expect((await service.translate('claudia')).uuid).toBe(other.address.id);
    const listed = (await service.listAddresses(other.sessionId, other.token, { name: 'Claudia' })) as {
      addresses: Array<Record<string, unknown>>;
    };
    expect(listed.addresses).toEqual([
      expect.objectContaining({ id: first.address.id, name: renamed, matched_previous_name: 'Claudia' }),
    ]);
    const current = (await service.listAddresses(other.sessionId, other.token, { name: renamed })) as {
      addresses: Array<Record<string, unknown>>;
    };
    const mine = current.addresses.find((row) => row.id === first.address.id);
    expect(mine).toMatchObject({ name: renamed });
    expect(mine).not.toHaveProperty('matched_previous_name');
    // Once the name is free again, the lookup still fails but names the earlier holder.
    await service.finishSession(other.sessionId, other.token, 'completed');
    await expireCooldown(other.sessionId);
    await expect(service.translate('Claudia')).rejects.toMatchObject({
      code: 'agent_name_not_found',
      extra: { former_holders: [{ name: renamed, uuid: first.address.id, address: `agent:${first.address.id}` }] },
      message: expect.stringContaining(`${renamed} (agent:${first.address.id})`),
    });
  });
  it('serializes a resume racing name reuse without allocating a replacement name', async () => {
    await onlyFree('claudia');
    const first = await launch();
    await service.finishSession(first.sessionId, first.token, 'completed');
    await expireCooldown(first.sessionId);
    const results = await Promise.allSettled([
      launch('codex', { native: first.input.upstreamSessionId!, username: first.input.username }),
      launch('grok'),
    ]);
    const named = results.flatMap((result) =>
      result.status === 'fulfilled' && result.value.address.name ? [result.value] : [],
    );
    expect(named).toHaveLength(1);
    expect(named[0]!.address.name).toBe('Claudia');
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
  });
  it('migrates legacy leases without losing history and can reapply the migration', async () => {
    const table = 'ztest_resume_name_leases';
    try {
      await exec(
        `CREATE TABLE ${table} (session_id CHAR(36) PRIMARY KEY, name_key VARCHAR(96) NOT NULL, name VARCHAR(96) NOT NULL, address_id CHAR(36) NOT NULL, started_at VARCHAR(100) NOT NULL, ended_at VARCHAR(100), cooldown_until VARCHAR(100))`,
      );
      await exec(
        `INSERT INTO ${table} VALUES ('launch', 'claudia', 'Claudia', 'address', '2026-10-01T00:00:00Z', NULL, NULL)`,
      );
      const migration = (await loadMigrations()).find((m) => m.filename === '0080_agent_resume_names.sql')!;
      for (let i = 0; i < 2; i++)
        for (const statement of migration.statements)
          await exec(statement.replaceAll('agent_name_leases', table));
      await exec(
        `INSERT INTO ${table} (session_id, name_key, name, address_id, started_at) VALUES ('launch', 'paula', 'Paula', 'address', '2026-10-02T00:00:00Z')`,
      );
      const [rows] = await scoped!.pool.query(`SELECT name FROM ${table} ORDER BY id`);
      expect(rows).toEqual([{ name: 'Claudia' }, { name: 'Paula' }]);
    } finally {
      await exec(`DROP TABLE IF EXISTS ${table}`);
    }
  });
  it('assigns a first name when resuming a legacy unnamed identity', async () => {
    await db!.update(agentNamePool).set({ currentSessionId: sentinel });
    await owner.sync();
    const legacy = await launch();
    expect(legacy.address.name).toBeNull();
    await service.finishSession(legacy.sessionId, legacy.token, 'completed');
    await db!
      .update(agentNamePool)
      .set({ currentSessionId: null })
      .where(eq(agentNamePool.currentSessionId, sentinel));
    await owner.sync();
    const resumed = await launch('codex', {
      native: legacy.input.upstreamSessionId!,
      username: legacy.input.username,
    });
    expect(resumed.address.id).toBe(legacy.address.id);
    expect(resumed.address.name).toBeTruthy();
    expect(await service.self(resumed.sessionId, resumed.token)).toMatchObject({
      name: resumed.address.name,
      uuid: legacy.address.id,
    });
  });
  it('moves the name when native identity changes inside a launch', async () => {
    const agent = await launch();
    const native = randomUUID();
    await service.heartbeatSession(agent.sessionId, agent.token, { upstreamSessionId: native });
    const moved = owner.snapshot().addresses.by('currentSessionId', agent.sessionId)[0]!;
    expect(moved.id).not.toBe(agent.address.id);
    expect(moved.lastUpstreamSessionId).toBe(native);
    expect(moved.launchName).toBe(agent.address.name);
    expect((await service.translate(agent.address.name!)).uuid).toBe(moved.id);
    expect(await service.self(agent.sessionId, agent.token)).toMatchObject({
      name: agent.address.name,
      uuid: moved.id,
    });
  });
  it("never gives an agent the product's own name", async () => {
    await onlyFree('iris');
    expect((await launch()).address.name).toBeNull();
    await onlyFree('iris', 'claudia');
    expect((await launch()).address.name).toBe('Claudia');
  });
  it('reserves pool names from manual aliases and blocks existing conflicting aliases', async () => {
    const agent = await launch();
    await expect(service.setAddressAlias(agent.address.id, 'Claudia')).rejects.toMatchObject({
      code: 'agent_messaging_alias_reserved',
    });
    await service.setAddressAlias(agent.address.id, 'build-bot');
    await owner.patch('agentBusAddresses', agent.address.id, { displayAlias: 'agent:claudia' });
    await onlyFree('claudia');
    expect((await launch()).address.name).toBeNull();
  });
  it('serves authenticated host, session and admin translation without registering another launch', async () => {
    const agent = await launch();
    const app = Fastify({ logger: false });
    await app.register(envelopePlugin);
    app.decorate('requireAdmin', async () => {});
    app.decorate('resolveAdmin', async () => null);
    await registerAgentMessagingRoutes(app, {
      db: owner.db,
      env: loadTestEnv(),
      keyring: testKeyring(),
    } as RouteContext);
    try {
      const before = identities.length;
      const selfUrl = `/host/agent-sessions/${agent.sessionId}/agent-messaging/self`;
      expect((await app.inject({ method: 'POST', url: selfUrl, payload: {} })).statusCode).toBe(403);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: selfUrl,
            headers: { 'x-agent-bridge-token': 'wrong-token' },
            payload: {},
          })
        ).statusCode,
      ).toBe(401);
      const self = await app.inject({
        method: 'POST',
        url: selfUrl,
        headers: { 'x-agent-bridge-token': agent.token },
        payload: {},
      });
      expect(self.statusCode).toBe(200);
      expect(self.json()).toMatchObject({
        name: agent.address.name,
        uuid: agent.address.id,
        session_id: agent.sessionId,
        identity_version: 1,
      });
      const sessionUrl = `/host/agent-sessions/${agent.sessionId}/agent-messaging/translate`;
      const denied = await app.inject({
        method: 'POST',
        url: sessionUrl,
        payload: { value: agent.address.name },
      });
      expect(denied.statusCode).toBe(403);
      const session = await app.inject({
        method: 'POST',
        url: sessionUrl,
        headers: { 'x-agent-bridge-token': agent.token },
        payload: { value: agent.address.name },
      });
      expect(session.statusCode).toBe(200);
      expect(session.json()).toMatchObject({ uuid: agent.address.id });
      const hostLookup = await app.inject({
        method: 'POST',
        url: '/host/agent-messaging/translate',
        headers: { 'x-api-key': host.apiKey! },
        payload: { value: agent.address.id },
      });
      expect(hostLookup.statusCode).toBe(200);
      expect(hostLookup.json()).toMatchObject({ name: agent.address.name });
      expect(identities.length).toBe(before);
      expect(await db!.select().from(agentSessions).where(eq(agentSessions.hostId, host.id))).toHaveLength(1);
    } finally {
      await app.close();
    }
  });
  it('renders assigned names and fresh task titles in actual session snapshots', async () => {
    await owner.setting('agent_portal_enabled', '1');
    const agent = await launch();
    const portal = new AgentPortalService(owner.db, loadTestEnv(), testKeyring());
    const insertName = async (name: string, nativeId: string) =>
      await portal.addAgentEvent(agent.sessionId, agent.token, {
        clientEventId: randomUUID(), type: 'session_named', source: 'engine', payload: { name, native_session_id: nativeId },
      });
    expect((await portal.listAgentsSnapshot()).sessions.find((s) => s.id === agent.sessionId)).toMatchObject({
      session_name: `(${agent.address.name})`,
      task_title: null,
    });
    await insertName('API review', agent.input.upstreamSessionId!);
    expect((await portal.listAgentsSnapshot()).sessions.find((s) => s.id === agent.sessionId)).toMatchObject({
      session_name: `(${agent.address.name}) API review`,
      task_title: 'API review',
    });
    await insertName('Fix tests', agent.input.upstreamSessionId!);
    expect((await portal.listAgentsSnapshot()).sessions.find((s) => s.id === agent.sessionId)).toMatchObject({
      session_name: `(${agent.address.name}) Fix tests`,
    });
    await expect(insertName('Wrong transcript', randomUUID())).rejects.toMatchObject({ code: 'agent_session_name_stale' });
    // A title belongs to its transcript.
    await service.heartbeatSession(agent.sessionId, agent.token, { upstreamSessionId: randomUUID() });
    expect((await portal.listAgentsSnapshot()).sessions.find((s) => s.id === agent.sessionId)).toMatchObject({
      session_name: `(${agent.address.name})`,
      task_title: null,
    });
  });
  it('composes task titles without changing old launch identities', async () => {
    const agent = await launch();
    expect(namedSessionTitle(agent.address.name, 'Review')).toBe(`(${agent.address.name}) Review`);
    expect(agentNameKey(' BÄRBEL ')).toBe('baerbel');
  });
});

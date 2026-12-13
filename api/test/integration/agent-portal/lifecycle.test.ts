/**
 * The lifecycle edges an operator actually hits, against a real database.
 *
 * Each case here corresponds to a way the portal used to strand somebody: a
 * dead agent that could not be ended, a notice that could never be cleared, an
 * instruction accepted and then silently thrown away, and a busy agent that
 * reported itself unreachable. `durability.test.ts` covers the happy paths and
 * the storage guarantees; this file covers what happens when the agent stops
 * behaving.
 */
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { adminUsers, agentEvents, agentMessages, agentPrompts, agentRebootHandoffs, agentSessions, hostDaemonSessions, hostDaemonPortalBindings, hosts } from '../../../src/db/schema.js';
import type { Env } from '../../../src/env.js';
import {
  AGENT_PORTAL_ENABLED_KEY,
  AgentPortalService,
  type PortalActor,
} from '../../../src/services/agent-portal.js';
import { RetentionDeadlineIndex } from '../../../src/services/server-retention/deadlines.js';
import { bindOwnerRetention } from '../../../src/services/server-retention/owner.js';
import { runOwnerPortalRetention } from '../../../src/services/server-retention/portal-owner.js';
import { connectNative } from '../../helpers/native-session.js';
import { getTestDb, type TestDb } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';

const PREFIX = 'ztest-portal-lifecycle';
const HOST_FQDN = `${PREFIX}.example`;
const HOST_KEY = 'b'.repeat(64);
const RELAY_FRESH_SECONDS = 60;
/** A turn older than this is cleared by the turn sweep. */
const WORKING_MAX_SECONDS = RELAY_FRESH_SECONDS * 10;
const REGISTRATION = { engine: 'codex', username: 'portal-test', cwd: '/tmp/portal-test', invocationKind: 'interactive' } as const;
const handle = await getTestDb();

interface World {
  service: AgentPortalService;
  actor: PortalActor;
  sessionId: string;
  bridgeToken: string;
  native: Awaited<ReturnType<typeof connectNative>>;
}

describe.skipIf(!handle)('agent portal lifecycle edges', { timeout: 120_000 }, () => {
  let db: TestDb;
  let env: Env;
  let owner: SqlOwner;
  let host: typeof hosts.$inferSelect;

  const exec = async (query: string) => await db.execute(sql.raw(query));

  const cleanup = async (): Promise<void> => {
    await exec(`DELETE FROM agent_messages WHERE admin_user_id IN (
      SELECT id FROM admin_users WHERE username LIKE '${PREFIX}%'
    )`);
    for (const table of ['agent_prompts', 'agent_events']) {
      await exec(`DELETE FROM ${table} WHERE session_id IN (
        SELECT id FROM agent_sessions WHERE host_id = ${host?.id ?? 0}
      )`);
    }
    await exec(`DELETE FROM agent_native_controls WHERE session_id IN (SELECT id FROM agent_sessions WHERE host_id = ${host?.id ?? 0})`);
    await exec(`DELETE FROM agent_sessions WHERE host_id = ${host?.id ?? 0}`);
    await exec(`DELETE FROM host_daemon_sessions WHERE host_id = ${host?.id ?? 0}`);
    await exec(`DELETE FROM agent_reboot_handoffs WHERE host_id = ${host?.id ?? 0}`);
    await exec(`DELETE FROM admin_users WHERE username LIKE '${PREFIX}%'`);
    await exec(
      `INSERT INTO versions (name, version, updated_at)
       VALUES ('${AGENT_PORTAL_ENABLED_KEY}', '0', '1970-01-01T00:00:00.000Z')
       ON DUPLICATE KEY UPDATE version = '0', updated_at = VALUES(updated_at)`,
    );
  };

  beforeAll(async () => {
    db = handle!.db;
    await exec(`DELETE FROM hosts WHERE fqdn = '${HOST_FQDN}'`);
    const now = new Date().toISOString();
    await exec(
      `INSERT INTO hosts (fqdn, api_key, status, engines, created_at, updated_at)
       VALUES ('${HOST_FQDN}', '${HOST_KEY}', 'active', 'codex', '${now}', '${now}')`,
    );
    host = (await db.select().from(hosts).where(eq(hosts.fqdn, HOST_FQDN)).limit(1))[0]!;
    env = {
      ...loadTestEnv(),
      PUBLIC_BASE_URL: 'https://portal.example',
      AGENT_PORTAL_BRIDGE_TTL_SECONDS: 900,
      AGENT_PORTAL_RETENTION_HOURS: 24,
      AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS: 45,
      AGENT_PORTAL_RELAY_FRESH_SECONDS: RELAY_FRESH_SECONDS,
    } as Env;
  });

  beforeEach(async () => {
    await cleanup();
    owner = await sqlOwner(db);
    const retention = new RetentionDeadlineIndex();
    await retention.hydrate(async () => ({ past: false, next: null }));
    bindOwnerRetention(owner.runtime, retention, WORKING_MAX_SECONDS * 1000, owner.presence);
  });
  afterEach(async () => {
    owner.close();
    await cleanup();
  });
  afterAll(async () => {
    await cleanup();
    await exec(`DELETE FROM hosts WHERE fqdn = '${HOST_FQDN}'`);
    await handle?.pool.end();
  });

  async function makeWorld(label: string = randomUUID()): Promise<World> {
    const service = new AgentPortalService(owner.db, env, testKeyring());
    await service.setEnabled(true);
    const username = `${PREFIX}-${label}`;
    const now = new Date().toISOString();
    await db.insert(adminUsers).values({ name: username, username, email: `${username}@example.test`, passwordHash: 'x', accessLevel: 'owner', active: 1, createdAt: now, updatedAt: now });
    const [user] = await db.select().from(adminUsers).where(eq(adminUsers.username, username));
    await owner.sync();
    const actor: PortalActor = { kind: 'admin', user: { id: user!.id, displayName: username } };
    const registered = await service.registerAgent(host, REGISTRATION);
    if (!registered.enabled) throw new Error('portal unexpectedly disabled');
    await service.heartbeatAgent(
      registered.session_id,
      registered.bridge_token,
      { relayAction: 'poll' },
      host.id,
    );
    return {
      service,
      actor,
      sessionId: registered.session_id,
      bridgeToken: registered.bridge_token,
      native: await connectNative(owner, registered.session_id),
    };
  }

  /** One pass of the portal housekeeping the owner otherwise runs when a deadline falls due. */
  const sweep = async (): Promise<void> => {
    const receivers = owner.runtime.state.snapshot().sessions.all().filter((session) => !session.endedAt && session.receiver);
    for (const key of ['history:turns', 'history:portal', ...receivers.map((session) => `receiver:${session.id}`)])
      await runOwnerPortalRetention(owner.db, owner.runtime, env, { key, revision: 'test', dueAt: 0 });
  };

  const agentOf = async (world: World) =>
    ((await world.service.listAgentsSnapshot()).sessions).find((agent) => agent['id'] === world.sessionId)!;

  const eventTypes = async (sessionId: string) =>
    (await db.select({ type: agentEvents.eventType }).from(agentEvents).where(eq(agentEvents.sessionId, sessionId)))
      .map((row) => row.type);

  it.each(['stale', 'stopped', 'fresh', 'connected'] as const)('expires unanswered questions only when the native receiver is %s', async (kind) => {
    const world = await makeWorld();
    const promptId = randomUUID();
    await world.service.addAgentEvent(world.sessionId, world.bridgeToken, {
      clientEventId: randomUUID(), type: 'waiting_input', source: 'engine',
      payload: { prompt_id: promptId, question: 'Proceed?', allow_answer: true },
    }, host.id);
    const now = new Date().toISOString();
    const receiver = {
      generation: randomUUID(), protocol: 'codex-queue-v1', native_session_id: randomUUID(),
      heartbeat_at: ['stale', 'connected'].includes(kind) ? new Date(Date.now() - 60_000).toISOString() : now,
      failure: kind === 'stopped' ? 'adapter_disconnected' : null, probes: { portal: {} },
    };
    await db.update(agentSessions).set({ receiver, heartbeatAt: now, bridgeExpiresAt: new Date(Date.now() + 900_000).toISOString() }).where(eq(agentSessions.id, world.sessionId));
    await owner.sync();
    if (kind === 'connected') world.native.receiver(receiver.generation);
    const kept = kind === 'fresh' || kind === 'connected';
    await sweep();
    const [prompt] = await db.select().from(agentPrompts).where(eq(agentPrompts.id, promptId));
    const [session] = await db.select().from(agentSessions).where(eq(agentSessions.id, world.sessionId));
    expect(prompt).toMatchObject({ status: kept ? 'open' : 'expired', version: kept ? 1 : 2 });
    expect(session).toMatchObject({ endedAt: null, status: kept ? 'waiting' : 'active' });
    await sweep();
    const [again] = await db.select().from(agentPrompts).where(eq(agentPrompts.id, promptId));
    expect(again!.version).toBe(prompt!.version);
  });

  it.each(['companion', 'reboot'] as const)('preserves questions with a durable %s answer path', async (kind) => {
    const world = await makeWorld();
    const promptId = randomUUID();
    const now = new Date().toISOString();
    await world.service.addAgentEvent(world.sessionId, world.bridgeToken, {
      clientEventId: randomUUID(), type: 'waiting_input', source: 'engine',
      payload: { prompt_id: promptId, question: 'Proceed after resume?', allow_answer: true },
    }, host.id);
    await db.update(agentSessions).set({ receiver: {
      generation: randomUUID(), protocol: 'codex-queue-v1', native_session_id: randomUUID(),
      heartbeat_at: new Date(Date.now() - 60_000).toISOString(), failure: null, probes: { portal: {} },
    } }).where(eq(agentSessions.id, world.sessionId));
    if (kind === 'companion') {
      const daemonId = randomUUID();
      await db.insert(hostDaemonSessions).values({ id: daemonId, hostId: host.id, owner: 'test', engine: 'codex', username: 'portal-test', cwd: '/tmp/test', title: 'Test', status: 'waiting', lastActivityAt: now, createdAt: now });
      await db.insert(hostDaemonPortalBindings).values({ portalSessionId: world.sessionId, daemonSessionId: daemonId });
    } else {
      await db.insert(agentRebootHandoffs).values({ id: randomUUID(), hostId: host.id, addressId: randomUUID(), oldSessionId: world.sessionId, engine: 'codex', username: 'portal-test', cwd: '/tmp/test', nativeSessionId: randomUUID(), bootId: randomUUID(), requestSha: 'a'.repeat(64), continuationEnc: 'test', reason: 'test', status: 'armed', busMessageIds: [], portalMessageIds: [], expiresAt: new Date(Date.now()+900_000).toISOString(), createdAt: now, updatedAt: now });
    }
    await owner.sync();
    await sweep();
    const [prompt] = await db.select().from(agentPrompts).where(eq(agentPrompts.id, promptId));
    expect(prompt).toMatchObject({ status: 'open', version: 1 });
  });

  it('keeps chat history for the full session lifetime and 24 hours after ending', async () => {
    const world = await makeWorld();
    const start = Math.floor(Date.now() / 1000) * 1000;
    await world.service.addAgentEvent(world.sessionId, world.bridgeToken, {
      clientEventId: randomUUID(), type: 'assistant_message', source: 'engine', payload: { text: 'Keep this history' },
    }, host.id);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(start + 48 * 3_600_000);
      // A continuously running agent keeps reconnecting, whatever the age of its chat.
      world.native.detach();
      await world.service.registerAgent(host, { ...REGISTRATION, sessionId: world.sessionId, bridgeToken: world.bridgeToken });
      world.native = await connectNative(owner, world.sessionId, world.native.instance);
      await sweep();
      expect(await agentOf(world)).toBeDefined();
      await world.service.finishAgent(world.sessionId, world.bridgeToken, { status: 'completed' }, host.id);
      const endedAt = Date.now();
      vi.setSystemTime(endedAt + 24 * 3_600_000 - 1);
      await sweep();
      expect(await agentOf(world)).toMatchObject({ presence: 'ended' });
      expect((await world.service.listEvents(world.sessionId)).events).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'assistant_message', payload: expect.objectContaining({ text: 'Keep this history' }) }),
      ]));
      // Stored times have whole seconds.
      vi.setSystemTime(endedAt + 24 * 3_600_000 + 1_000);
      await sweep();
      expect(await agentOf(world)).toBeUndefined();
      await expect(world.service.listEvents(world.sessionId)).rejects.toMatchObject({ code: 'agent_session_not_found' });
    } finally {
      vi.useRealTimers();
    }
  });

  const raiseAttention = async (world: World, summary: string) =>
    await world.service.addAgentEvent(
      world.sessionId,
      world.bridgeToken,
      { clientEventId: randomUUID(), type: 'attention', source: 'bridge', payload: { summary } },
      host.id,
    );

  /**
   * Marks the session as executing a turn. `cxx portal accept` does exactly
   * this: claim an instruction and acknowledge it with the turn it started.
   */
  const beginTurn = async (world: World, secondsAgo = 0) => {
    const sent = await world.service.enqueueMessage(world.actor, {
      sessionId: world.sessionId, clientMessageId: randomUUID(), content: 'start working',
    });
    const messageId = String(sent.message_id), leaseOwner = randomUUID();
    await world.service.claimMessage(world.sessionId, world.bridgeToken, leaseOwner, host.id);
    await world.service.acknowledgeMessage(world.sessionId, world.bridgeToken, {
      messageId, leaseOwner, outcome: 'accepted', upstreamId: messageId,
    }, host.id);
    if (secondsAgo) {
      await db.update(agentEvents).set({ createdAt: new Date(Date.now() - secondsAgo * 1000).toISOString() })
        .where(eq(agentEvents.clientEventId, `server:accepted:${messageId}`));
      await owner.sync();
    }
    return messageId;
  };
  const closeRelay = (world: World) =>
    world.service.heartbeatAgent(world.sessionId, world.bridgeToken, { relayAction: 'close' }, host.id);

  describe('a dead session releases the operator', () => {
    // The notice used to stay outstanding for the whole retention window with
    // no action that cleared it, because the only clearing events are the
    // operator's own and neither can be sent to an agent that is gone.
    it('stops reporting attention once the session has ended', async () => {
      const world = await makeWorld();
      await raiseAttention(world, 'needs a decision');
      expect(await agentOf(world)).toMatchObject({ attention: { summary: 'needs a decision' } });

      await world.service.forceClose(world.actor, {
        sessionId: world.sessionId,
        clientMessageId: randomUUID(),
      });

      const ended = await agentOf(world);
      expect(ended['attention']).toBeNull();
      expect(ended).toMatchObject({ presence: 'ended', read_only: true });
    });

    // forceClose is the escalation the UI reaches when a cooperative close is
    // refused, so it must not itself require a reachable agent.
    it('force-ends an agent that never opened a relay', async () => {
      const world = await makeWorld();
      await world.service.heartbeatAgent(world.sessionId, world.bridgeToken, { relayAction: 'close' }, host.id);
      expect(await agentOf(world)).toMatchObject({ presence: 'idle' });

      const forced = await world.service.forceClose(world.actor, {
        sessionId: world.sessionId,
        clientMessageId: randomUUID(),
      });
      expect(forced).toMatchObject({ forced: true, already_ended: false, status: 'completed' });
    });

    // The cooperative close is what the UI tries first; its refusal is what
    // tells the client to escalate rather than report a dead end.
    it('refuses a cooperative close against an unreachable agent', async () => {
      const world = await makeWorld();
      const close = () => world.service.requestClose(world.actor, { sessionId: world.sessionId, clientMessageId: randomUUID() });
      await closeRelay(world);
      await expect(close()).rejects.toMatchObject({ code: 'agent_relay_not_ready' });
      world.native.detach();
      await expect(close()).rejects.toMatchObject({ code: 'agent_offline' });
      expect(await db.select().from(agentMessages).where(eq(agentMessages.sessionId, world.sessionId))).toHaveLength(0);
    });
  });

  describe('a message is never discarded in silence', () => {
    it('emits message_canceled when a queued instruction is cancelled undelivered', async () => {
      const world = await makeWorld();
      const queued = await world.service.enqueueMessage(world.actor, {
        sessionId: world.sessionId,
        clientMessageId: randomUUID(),
        content: 'please stop',
      });
      expect(queued).toMatchObject({ status: 'queued' });
      expect(await eventTypes(world.sessionId)).not.toContain('message_canceled');

      // The agent's process exits: `cxx portal leave` cancels everything pending.
      await world.service.heartbeatAgent(world.sessionId, world.bridgeToken, { relayAction: 'close' }, host.id);

      expect(await eventTypes(world.sessionId)).toContain('message_canceled');
      const rows = await db
        .select({ status: agentMessages.status })
        .from(agentMessages)
        .where(eq(agentMessages.sessionId, world.sessionId));
      expect(rows[0]).toMatchObject({ status: 'canceled' });
    });

    it('announces an undelivered message when the session is force-ended', async () => {
      const world = await makeWorld();
      await world.service.enqueueMessage(world.actor, {
        sessionId: world.sessionId,
        clientMessageId: randomUUID(),
        content: 'still queued',
      });
      await world.service.forceClose(world.actor, {
        sessionId: world.sessionId,
        clientMessageId: randomUUID(),
      });
      expect(await eventTypes(world.sessionId)).toContain('message_canceled');
    });
  });

  describe('working is reported from the turn, not guessed from the relay', () => {
    // The relay closes during execution because nothing polls while the agent
    // works. Reporting that as "not listening" was the ambiguity this state
    // exists to remove.
    it('reports working while a turn is open even with a closed relay', async () => {
      const world = await makeWorld();
      const turn = await beginTurn(world);
      await closeRelay(world);

      const agent = await agentOf(world);
      expect(agent).toMatchObject({ presence: 'working', relay_ready: false, active_turn_id: turn });
      expect(agent['active_turn_started_at']).toBeTruthy();
    });

    // An agent that is gone is not working, whatever its last turn says.
    it('reports offline when the connection drops mid-turn', async () => {
      const world = await makeWorld();
      await beginTurn(world);
      world.native.detach();
      expect(await agentOf(world)).toMatchObject({ presence: 'offline' });
    });

    // Otherwise a turn that died between accept and say would hold the session
    // "working" for as long as its process stays connected.
    it('falls back to idle and refuses instructions once the sweep clears an outlived turn', async () => {
      const world = await makeWorld();
      await beginTurn(world, WORKING_MAX_SECONDS + 60);
      await closeRelay(world);

      await sweep();
      const agent = await agentOf(world);
      expect(agent).toMatchObject({ presence: 'idle', active_turn_id: null });
      expect(agent['active_turn_started_at']).toBeNull();
      const rows = await db
        .select({ activeTurnId: agentSessions.activeTurnId })
        .from(agentSessions)
        .where(eq(agentSessions.id, world.sessionId));
      expect(rows[0]?.activeTurnId).toBeNull();
      await expect(
        world.service.enqueueMessage(world.actor, {
          sessionId: world.sessionId,
          clientMessageId: randomUUID(),
          content: 'too late',
        }),
      ).rejects.toMatchObject({ code: 'agent_relay_not_ready' });
    });

    // A working agent returns to its relay and reads the queue then, so holding
    // the message is right; refusing it was the old behaviour.
    it('accepts an instruction queued mid-turn and delivers it afterwards', async () => {
      const world = await makeWorld();
      await beginTurn(world);

      const queued = await world.service.enqueueMessage(world.actor, {
        sessionId: world.sessionId,
        clientMessageId: randomUUID(),
        content: 'one more thing',
      });
      expect(queued).toMatchObject({ status: 'queued' });
      await world.service.heartbeatAgent(world.sessionId, world.bridgeToken, { activeTurnId: null, relayAction: 'poll' }, host.id);
      expect(await world.service.claimMessage(world.sessionId, world.bridgeToken, randomUUID(), host.id))
        .toMatchObject({ message_id: queued.message_id, content: 'one more thing' });
    });

    it('leaves a live turn alone', async () => {
      const world = await makeWorld();
      const turn = await beginTurn(world);
      await sweep();
      expect(await agentOf(world)).toMatchObject({ presence: 'working', active_turn_id: turn });
    });
  });
});

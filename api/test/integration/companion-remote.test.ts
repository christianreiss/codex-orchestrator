import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import Fastify from 'fastify';
import { createIsolatedTestDb, isolatedDbTeardownTimeoutMs, readDbConfig } from '../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../helpers/test-keyring.js';
import {
  adminUsers,
  agentBusAddresses,
  agentEvents,
  agentPrompts,
  companionDaemonFollows,
  companionFollows,
  agentMessages,
  hostDaemonOperations,
  hosts,
} from '../../src/db/schema.js';
import { OwnerCompanionPush } from '../../src/services/companion/push-owner.js';
import { mutateOwnerState } from '../../src/control-plane/state/runtime.js';
import { stageUpdate } from '../../src/control-plane/state/rows.js';
import type { OwnedTableName } from '../../src/control-plane/state/catalog.js';
import { encrypt } from '../../src/security/secret-box.js';
import { CompanionDevices } from '../../src/services/companion/devices.js';
import { registerAgentPortalAdminHostRoutes } from '../../src/routes/agent-portal/admin-host.js';
import { registerAdminAgentSessionsRoutes } from '../../src/routes/admin/agent-sessions/index.js';
import { registerCompanionRoutes } from '../../src/routes/companion/index.js';
import { HostDaemonService } from '../../src/services/host-daemon/service.js';
import { daemonSettingsSchema } from '../../src/services/host-daemon/policy.js';
import { createAgentPortalService } from '../../src/services/agent-portal.js';
import { envelopePlugin } from '../../src/http/plugins/envelope.js';
import { SettingsService } from '../../src/services/settings.js';
import { nowIso } from '../../src/util/timestamp.js';
import { sqlOwner, type SqlOwner } from '../helpers/test-owner.js';

// Its own database: the agents snapshot reads every session, and other suites leave some sealed with other keys.
const handle = readDbConfig() ? await createIsolatedTestDb('companion') : null;
describe.skipIf(!handle)('companion remote conversations with MySQL', () => {
  const raw = handle?.db as NonNullable<typeof handle>['db'];
  const instance = randomUUID();
  let owner: SqlOwner, ctx: { db: SqlOwner['db']; env: ReturnType<typeof loadTestEnv>; keyring: ReturnType<typeof testKeyring> };
  let daemon: HostDaemonService, portal: ReturnType<typeof createAgentPortalService>, devices: CompanionDevices;
  let connected: { detach(): void };
  const app = Fastify();
  const attachDaemon = () => owner.presence.attach({ connectionId: randomUUID(), hostId, username: 'root', scope: { topic: 'daemon', native_instance_id: instance } });
  /** Changes a stored row the way another owner command would: memory and MySQL together. */
  const patch = (table: OwnedTableName, key: string | number, set: Record<string, unknown>) =>
    mutateOwnerState(owner.runtime, { kind: 'test.patch', payload: {}, prepare(c) { stageUpdate(c, table, key, set); return null; } });
  let userId: number, hostId: number, generation: string, token: string, deviceId: string;
  let logical: string, firstPortal: string, address: string;
  const headers = () => ({ authorization: `Bearer ${token}` });
  const request = () => ({ host_id: hostId, engine: 'codex', client_message_id: randomUUID() });
  const snapshot = async () => {
    const response = await app.inject({ url: '/companion/v1/agents', headers: headers() });
    expect(response.statusCode,response.body).toBe(200);
    return response.json().data.agents as Array<Record<string, unknown>>;
  };
  beforeAll(async () => {
    const unique = randomUUID();
    const [u] = await raw
      .insert(adminUsers)
      .values({
        name: unique,
        username: unique,
        email: `${unique}@test.example`,
        passwordHash: 'test',
        accessLevel: 'owner',
        active: 1,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      });
    userId = u.insertId;
    const [h] = await raw
      .insert(hosts)
      .values({
        fqdn: `${unique}.test`,
        engines: 'codex,claude,grok,kimi',
        secure: 1,
        authDigest: 'test',
        claudeAuthDigest: 'test',
        grokAuthDigest: 'test',
        kimiAuthDigest: 'test',
        apiKey: randomBytes(32).toString('hex'),
        status: 'active',
        createdAt: nowIso(),
        updatedAt: nowIso(),
      });
    hostId = h.insertId;
    owner = await sqlOwner(raw);
    ctx = { db: owner.db, env: { ...loadTestEnv(), PUBLIC_BASE_URL: 'https://fleet.example' }, keyring: testKeyring() };
    daemon = new HostDaemonService(ctx);
    portal = createAgentPortalService(ctx.db, ctx.env, ctx.keyring);
    devices = new CompanionDevices(ctx);
    await new SettingsService(ctx.db).setFlag('agent_messaging_enabled', true);
    await portal.setEnabled(true);
    await daemon.configure(
      hostId,
      daemonSettingsSchema.parse({ enabled: true, default_cwd: '/tmp', max_parallel: 1 }),
    );
    generation = (
      await daemon.connect(hostId, {
        instance_id: instance,
        username: 'root',
        version: 'test',
        engines: ['codex', 'claude', 'grok', 'kimi'],
        error: null,
      })
    ).generation;
    connected = attachDaemon();
    const connection = await devices.exchange(
      JSON.parse((await devices.pair(userId)).qr).token,
      'Test phone',
    );
    token = connection.token;
    deviceId = connection.device_id;
    app.decorateRequest('admin', undefined as never);
    app.decorate('requireAdmin', async (req) => {
      (req as unknown as { admin: unknown }).admin = { user: { id: userId, name: 'Console operator', username: 'operator', accessLevel: 'owner' } };
    });
    await app.register(envelopePlugin);
    await registerCompanionRoutes(app, ctx);
    await registerAgentPortalAdminHostRoutes(app, ctx);
    await registerAdminAgentSessionsRoutes(app, ctx);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    await devices.revoke(userId, deviceId);
    owner.close();
    await raw.delete(hosts).where(eq(hosts.id, hostId));
    await raw.delete(adminUsers).where(eq(adminUsers.id, userId));
    await handle?.close();
  }, isolatedDbTeardownTimeoutMs);
  it('rejects offline hosts and engines outside the assignment before creating work', async () => {
    connected.detach();
    const offline = await app.inject({ method: 'POST', url: '/companion/v1/daemon-sessions', headers: headers(), payload: request() });
    expect(offline.statusCode).toBe(409);
    expect(offline.json().code).toBe('daemon_unreachable');
    connected = attachDaemon();
    // The connection counts, not the age of the last heartbeat.
    const cfg = await daemon.settings(hostId);
    await patch('hostDaemons', hostId, { runtime: { ...cfg.runtime!, heartbeat_at: new Date(Date.now() - 90_000).toISOString() } });
    const cards = (await app.inject({ url: '/companion/v1/hosts', headers: headers() })).json().data.hosts;
    expect(cards.find((h: { host_id: number }) => h.host_id === hostId)).toMatchObject({ startable: true, free_slots: 1 });
    await patch('hosts', hostId, { engines: 'codex' });
    expect((await app.inject({ method: 'POST', url: '/companion/v1/daemon-sessions', headers: headers(), payload: { ...request(), engine: 'claude' } })).statusCode).toBe(403);
    await patch('hosts', hostId, { engines: 'codex,claude,grok,kimi' });
  });
  it('starts contact once, follows before registration and rejects occupied slots', async () => {
    const payload = request();
    const responses = await Promise.all(
      [0, 1].map(() =>
        app.inject({ method: 'POST', url: '/companion/v1/daemon-sessions', headers: headers(), payload }),
      ),
    );
    expect(responses.map((r) => r.statusCode)).toEqual([202, 202]);
    expect(responses[0]!.json()).toEqual(responses[1]!.json());
    logical = responses[0]!.json().data.session_id;
    expect(
      await raw
        .select()
        .from(companionDaemonFollows)
        .where(eq(companionDaemonFollows.daemonSessionId, logical)),
    ).toHaveLength(1);
    expect((await snapshot()).find((s) => s.id === logical)).toMatchObject({
      remote_status: 'queued',
      relay_ready: false,
      liveness: 'live',
    });
    const fleet = (await app.inject({ url: '/companion/v1/hosts?view=fleet', headers: headers() })).json().data;
    expect(fleet.hosts.find((h: { id: number }) => h.id === hostId)).toMatchObject({
      status: 'busy',
      daemon: { slots_total: 1, slots_free: 0, startable: false, default_cwd: '/tmp' },
    });
    const hostCards = (await app.inject({ url: '/companion/v1/hosts', headers: headers() })).json().data
      .hosts;
    expect(hostCards.find((h: { host_id: number }) => h.host_id === hostId)).toMatchObject({
      free_slots: 0,
      startable: false,
    });
    const full = await app.inject({
      method: 'POST',
      url: '/companion/v1/daemon-sessions',
      headers: headers(),
      payload: request(),
    });
    expect(full.statusCode).toBe(409);
    expect(full.json().code).toBe('daemon_busy');
    expect((await daemon.session(logical)).operations[0]!.result).toBeNull();
  });
  it('binds the first real Portal greeting and keeps it writable after the process ends', async () => {
    const op = (await daemon.offer(hostId, generation))!;
    await daemon.accept(hostId, op.operation_id, op.claim_id);
    const [host] = await handle!.db.select().from(hosts).where(eq(hosts.id, hostId));
    const registered = await portal.registerAgent(host!, {
      engine: 'codex',
      username: 'root',
      cwd: '/tmp',
      invocationKind: 'execute',
      upstreamSessionId: null,
    });
    if (!registered.enabled) throw new Error('Portal disabled');
    firstPortal = registered.session_id;
    address = randomUUID();
    const mailbox: typeof agentBusAddresses.$inferSelect = {
        enabled: 1, bindingGeneration: 1, continuity: 'native', readiness: 'offline', currentSessionId: null, archivedAt: null,
        displayAlias: null, adapterProtocol: null, adapterCapabilities: null, receiveHeartbeatAt: null,
        id: address,
        address: `agent:${address}`,
        launchName: 'Testname',
        hostId,
        engine: 'codex',
        username: 'root',
        cwd: '/tmp',
        cwdHash: createHash('sha256').update('/tmp').digest('hex'),
        lastUpstreamSessionId: null,
        lastSeenAt: nowIso(),
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
    await mutateOwnerState(owner.runtime, { kind: 'test.mailbox', payload: {}, prepare(c) { c.draft.upsert('agentBusAddresses', mailbox); c.write((tx) => tx.insert(agentBusAddresses).values(mailbox)); return null; } });
    await daemon.bind(hostId, op.operation_id, op.claim_id, firstPortal, address);
    expect(
      await raw.select().from(companionFollows).where(eq(companionFollows.sessionId, firstPortal)),
    ).toHaveLength(1);
    await portal.addAgentEvent(
      firstPortal,
      registered.bridge_token,
      {
        clientEventId: randomUUID(),
        source: 'bridge',
        type: 'assistant_message',
        payload: { text: 'I am ready.', summary: 'Ready for your instruction.' },
      },
      hostId,
    );
    await portal.finishAgent(
      firstPortal,
      registered.bridge_token,
      { status: 'completed', summary: 'done' },
      hostId,
    );
    await daemon.complete(hostId, op.operation_id, op.claim_id, {
      status: 'completed',
      reply: 'I am ready.',
      upstream_session_id: 'native-test',
    });
    expect((await snapshot()).find((s) => s.id === logical)).toMatchObject({
      remote_status: 'idle',
      relay_ready: true,
      read_only: false,
      upstream_session_id: 'native-test',
      unread_reply_count: 1,
      liveness: 'sleeping',
    });
    expect((await snapshot()).some((s) => s.id === firstPortal)).toBe(false);
    const [nativeAddress] = await raw.select().from(agentBusAddresses).where(eq(agentBusAddresses.id, address));
    expect(nativeAddress?.lastUpstreamSessionId).toBe('native-test');
  });
  it('resumes the same transcript and replays a lost send response even after acceptance', async () => {
    const payload = { client_message_id: randomUUID(), content: 'Do the next step.' };
    const send = () =>
      app.inject({
        method: 'POST',
        url: `/companion/v1/agents/${logical}/messages`,
        headers: headers(),
        payload,
      });
    const first = await send();
    expect(first.statusCode, first.body).toBe(202);
    const op = (await daemon.offer(hostId, generation))!;
    expect(op.upstream_session_id).toBe('native-test');
    await daemon.accept(hostId, op.operation_id, op.claim_id);
    expect((await send()).json()).toEqual(first.json());
    const [stored] = await raw.select().from(hosts).where(eq(hosts.id, hostId));
    const registration = { engine: 'codex', username: 'root', cwd: '/tmp',
      invocation_kind: 'peer_delivery', upstream_session_id: 'native-test', resumed: true,
      session_id: randomUUID(), bridge_token: randomBytes(32).toString('base64url'),
      daemon_operation_id: op.operation_id, daemon_claim_id: op.claim_id,
      agent_address: `agent:${address}`, binding_generation: op.binding_generation, continuity: 'native' };
    const register = () => app.inject({ method: 'POST', url: '/host/agent-sessions',
      headers: { 'x-api-key': stored!.apiKey }, payload: registration });
    const response = await register();
    expect(response.statusCode, response.body).toBe(200);
    const reg = response.json();
    expect(reg.capabilities).toEqual({ portal: true, agent_messaging: true, watchdog_observation_v1: true });
    expect((await register()).statusCode).toBe(200);
    expect((await daemon.session(logical)).sessionId).toBe(reg.session_id);
    await portal.addAgentEvent(
      reg.session_id,
      reg.bridge_token,
      {
        clientEventId: randomUUID(),
        source: 'bridge',
        type: 'waiting_input',
        payload: {
          prompt_id: randomUUID(),
          question: 'Which target?',
          allow_answer: true,
          summary: 'Choose a target.',
        },
      },
      hostId,
    );
    await portal.finishAgent(
      reg.session_id,
      reg.bridge_token,
      { status: 'completed', summary: 'Waiting' },
      hostId,
    );
    await daemon.complete(hostId, op.operation_id, op.claim_id, {
      status: 'completed',
      reply: 'Which target?',
      upstream_session_id: 'native-test',
    });
    const card = (await snapshot()).find((s) => s.id === logical)!;
    expect(card).toMatchObject({ remote_status: 'waiting', relay_ready: true });
    const events = (
      await app.inject({ url: `/companion/v1/agents/${logical}/events`, headers: headers() })
    ).json().data.events;
    expect(events.filter((e: { type: string }) => e.type === 'user_message')).toHaveLength(2);
    expect(events.some((e: { payload: { text?: string } }) => e.payload.text === 'I am ready.')).toBe(true);
    const prompt = card.pending_prompt as { id: string; version: number };
    const answer = { client_message_id: randomUUID(), answer: 'Staging', version: prompt.version };
    const reply = () =>
      app.inject({
        method: 'POST',
        url: `/companion/v1/agents/${logical}/prompts/${prompt.id}/answer`,
        headers: headers(),
        payload: answer,
      });
    expect((await reply()).statusCode).toBe(202);
    expect((await reply()).statusCode).toBe(202);
    expect((await raw.select().from(agentPrompts).where(eq(agentPrompts.id, prompt.id)))[0]?.status).toBe(
      'answered',
    );
  });
  it('sends push to the logical conversation including the first genuine reply', async () => {
    const events = await raw.select().from(agentEvents).where(eq(agentEvents.sessionId, firstPortal));
    const greeting = events.find((e) => e.eventType === 'assistant_message')!;
    await patch('companionDevices', deviceId, { fcmTokenEnc: encrypt('test-token', ctx.keyring), eventCursor: greeting.id - 1 });
    const worker = new OwnerCompanionPush({
      ...ctx,
      env: {
        ...ctx.env,
        COMPANION_FIREBASE_PROJECT_ID: 'test-project',
        COMPANION_FIREBASE_CREDENTIAL_FILE: '/unused',
      },
    });
    const send = vi.spyOn(worker.transport, 'send').mockResolvedValue('sent');
    const due = () => worker.obligations(owner.runtime.state.snapshot()).filter((w) => w.dueAt <= Date.now() && !w.key.startsWith('quota:'));
    for (let work = due(); work.length; work = due()) for (const item of work) await worker.run(item);
    for (const job of owner.runtime.state.snapshot().table('companionNotifications').all())
      if (job.state === 'outbox') await worker.effect({ id: randomUUID(), target: job.id, payload: {} });
    expect(
      send.mock.calls.some(
        ([, data]) =>
          data.target_id === logical &&
          data.event_cursor === String(greeting.id) &&
          data.summary === 'Ready for your instruction.',
      ),
    ).toBe(true);
    send.mockRestore();
    await patch('companionDevices', deviceId, { fcmTokenEnc: null });
    const card = (await snapshot()).find((s) => s.id === logical)!;
    const read = await app.inject({
      method: 'POST',
      url: '/companion/v1/agents',
      headers: headers(),
      payload: { read_cursors: { [logical]: card.reply_cursor }, sync_reads: true },
    });
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json().data.agents.find((s: { id: string }) => s.id === logical).unread_reply_count).toBe(0);
    expect((await snapshot()).find(s => s.id === logical)).toMatchObject({ read_cursor: card.reply_cursor, unread_reply_count: 0 });
  });
  it('answers an open question of a sleeping conversation from the console through the daemon', async () => {
    // The companion answer above left a queued operation; run it to the next open question.
    const op = (await daemon.offer(hostId, generation))!;
    await daemon.accept(hostId, op.operation_id, op.claim_id);
    const [stored] = await raw.select().from(hosts).where(eq(hosts.id, hostId));
    const reg = (
      await app.inject({
        method: 'POST',
        url: '/host/agent-sessions',
        headers: { 'x-api-key': stored!.apiKey },
        payload: {
          engine: 'codex', username: 'root', cwd: '/tmp', invocation_kind: 'peer_delivery',
          upstream_session_id: 'native-test', resumed: true, session_id: randomUUID(),
          bridge_token: randomBytes(32).toString('base64url'), daemon_operation_id: op.operation_id,
          daemon_claim_id: op.claim_id, agent_address: `agent:${address}`,
          binding_generation: op.binding_generation, continuity: 'native',
        },
      })
    ).json();
    await portal.addAgentEvent(
      reg.session_id,
      reg.bridge_token,
      {
        clientEventId: randomUUID(), source: 'bridge', type: 'waiting_input',
        payload: { prompt_id: randomUUID(), question: 'Which branch?', allow_answer: true, summary: 'Choose a branch.' },
      },
      hostId,
    );
    await portal.finishAgent(reg.session_id, reg.bridge_token, { status: 'completed', summary: 'Waiting' }, hostId);
    await daemon.complete(hostId, op.operation_id, op.claim_id, {
      status: 'completed', reply: 'Which branch?', upstream_session_id: 'native-test',
    });
    const card = (await snapshot()).find((s) => s.id === logical)!;
    expect(card).toMatchObject({ remote_status: 'waiting', liveness: 'sleeping' });
    const prompt = card.pending_prompt as { id: string; version: number };
    // The Portal session's CLI has exited, so only a daemon turn can carry the answer.
    const clientMessageId = randomUUID();
    const answer = () =>
      app.inject({
        method: 'POST',
        url: `/admin/agent-sessions/${reg.session_id}/prompts/${prompt.id}/answer`,
        payload: { client_message_id: clientMessageId, answer: 'main', version: prompt.version },
      });
    const first = await answer();
    expect(first.statusCode, first.body).toBe(202);
    const body = first.json().data ?? first.json();
    expect(body.message_id).toBe(body.operation_id);
    expect((await raw.select().from(agentPrompts).where(eq(agentPrompts.id, prompt.id)))[0]?.status).toBe('answered');
    const [queued] = await raw.select().from(hostDaemonOperations).where(eq(hostDaemonOperations.id, body.operation_id));
    expect(queued).toMatchObject({ sessionId: logical, status: 'queued' });
    // The daemon owns the answer: nothing was queued on the dead Portal session.
    expect(await raw.select().from(agentMessages).where(eq(agentMessages.sessionId, reg.session_id))).toHaveLength(0);
    // A lost response is retried with the same id once the turn is already running.
    const again = await answer();
    expect(again.statusCode, again.body).toBe(202);
    expect((again.json().data ?? again.json()).operation_id).toBe(body.operation_id);
  });
  it('does not expose transcript or start rights after a role downgrade', async () => {
    await patch('adminUsers', userId, { accessLevel: 'viewer' });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/companion/v1/daemon-sessions',
          headers: headers(),
          payload: request(),
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({ url: `/companion/v1/agents/${logical}/events`, headers: headers() })).statusCode,
    ).toBe(403);
    await patch('adminUsers', userId, { accessLevel: 'owner' });
  });
});

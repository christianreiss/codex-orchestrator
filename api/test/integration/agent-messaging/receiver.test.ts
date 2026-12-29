import { randomUUID, randomBytes } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hosts } from '../../../src/db/schema.js';
import { AgentReceiverService } from '../../../src/services/agent-receiver.js';
import { AgentPortalService } from '../../../src/services/agent-portal.js';
import { AgentMessagingService } from '../../../src/services/agent-messaging.js';
import { receiverState } from '../../../src/services/agent-receiver-state.js';
import { getTestDb } from '../../helpers/test-db.js';
import { messagingOwner, type MessagingOwner } from '../../helpers/messaging-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const handle = await getTestDb();
afterAll(async () => { await handle?.pool.end(); });

const engines = [
  { engine: 'codex', protocol: 'codex-queue-v1' },
  { engine: 'claude', protocol: 'claude-channel-v1' },
  { engine: 'grok', protocol: 'grok-acp-v1' },
] as const;

describe.skipIf(!handle).each(engines)('$engine receiver connection health and fencing', ({ engine, protocol }) => {
  let host: typeof hosts.$inferSelect;
  let receiver: AgentReceiverService;
  let messaging: AgentMessagingService;
  let owner: MessagingOwner;
  const id = randomUUID(),
    token = randomBytes(32).toString('base64url');
  const generation = randomUUID();
  // An owner keeps the receiver in memory unless the native identity changes.
  const stored = () => owner.snapshot().sessions.get(id)!;
  const status = async () => (await receiver.status(id, token)).receiver!;
  beforeAll(async () => {
    const db = handle!.db,
      now = new Date().toISOString();
    await db.insert(hosts).values({
      fqdn: `receiver-${id}.test`,
      apiKey: 'd'.repeat(64),
      engines: 'codex,claude,grok,kimi',
      status: 'active',
      secure: 1,
      createdAt: now,
      updatedAt: now,
    });
    host = (
      await db
        .select()
        .from(hosts)
        .where(eq(hosts.fqdn, `receiver-${id}.test`))
    )[0]!;
    await db.execute(
      sql`INSERT INTO versions (name, version, updated_at) VALUES ('agent_messaging_enabled', '1', ${now}), ('agent_portal_enabled', '0', ${now}) ON DUPLICATE KEY UPDATE version=VALUES(version)`,
    );
    const env = loadTestEnv();
    owner = await messagingOwner(db);
    messaging = owner.connect(new AgentMessagingService(owner.db, env, testKeyring()));
    receiver = owner.connect(new AgentReceiverService(owner.db, env, testKeyring()));
    await messaging.registerSession(host, {
      sessionId: id,
      bridgeToken: token,
      engine,
      username: 'receiver-test',
      cwd: '/tmp/receiver-test',
      invocationKind: 'interactive',
    });
  });
  afterAll(async () => {
    owner.close();
    const db = handle!.db;
    if (host) {
      await db.execute(sql`DELETE FROM agent_sessions WHERE host_id=${host.id}`);
      await db.execute(sql`DELETE FROM agent_bus_addresses WHERE host_id=${host.id}`);
      await db.delete(hosts).where(eq(hosts.id, host.id));
    }
    await db.execute(
      sql`UPDATE versions SET version='0' WHERE name IN ('agent_messaging_enabled','agent_portal_enabled')`,
    );
  });
  it('needs no probe, preserves health on normal heartbeat, and fences replacement', async () => {
    const input = { generation, protocol, native_session_id: randomUUID() };
    expect((await receiver.register(id, token, input)).receiver?.state).toBe('unavailable');
    // Ready means connected: the stream follows the registration.
    expect((await status()).state).toBe('ready');
    await expect(receiver.register(id, token, { ...input, generation: randomUUID() })).rejects.toMatchObject({
      code: 'receiver_owned',
    });
    await expect(
      receiver.update(id, token, generation, 'ack', { source: 'peer', nonce: randomUUID() }),
    ).rejects.toMatchObject({ code: 'receiver_probe_mismatch' });
    expect(await receiver.claim(id, token, generation, 'peer', randomUUID())).toEqual({ delivery: null });
    await receiver.update(id, token, generation, 'heartbeat', {});
    const before = stored();
    await messaging.heartbeatSession(id, token, {});
    const after = stored();
    expect(after.receiveHeartbeatAt).toBe(before.receiveHeartbeatAt);
    await receiver.retry(id);
    await expect(receiver.update(id, token, generation, 'heartbeat', {})).rejects.toMatchObject({
      code: 'receiver_generation_changed',
    });
    await receiver.register(id, token, { ...input, generation: randomUUID() });
    expect((await status()).state).toBe('ready');
  });
  it('registers without a wrapper launcher and binds actual native identity', async () => {
    const nativeId = randomUUID();
    const connectionGeneration = randomUUID();
    const previous = stored();
    await receiver.update(id, token, receiverState(previous.receiver)!.generation, 'stop', {});
    const input = { generation: connectionGeneration, protocol, native_session_id: nativeId };
    await receiver.register(id, token, input);
    const registered = await receiver.register(id, token, input);
    const same = { ...registered, receiver: { ...registered.receiver, connection_observed_at: expect.any(String) } };
    expect(await receiver.register(id, token, input)).toEqual(same);
    await expect(receiver.register(id, token, { ...input, native_session_id: randomUUID() }))
      .rejects.toMatchObject({ code: 'receiver_registration_conflict' });
    // Retrying a registration must describe its stored sources, not newly
    // enabled sources that this connection has never registered.
    await owner.setting('agent_portal_enabled', '1');
    try {
      expect(await receiver.register(id, token, input)).toEqual(same);
    } finally {
      await owner.setting('agent_portal_enabled', '0');
    }
    const session = stored();
    expect(session.upstreamSessionId).toBe(nativeId);
    expect(session.engine).toBe(engine);
    const mismatch = engine === 'codex' ? 'claude-channel-v1' : 'codex-queue-v1';
    await expect(receiver.register(id, token, { ...input, protocol: mismatch })).rejects.toMatchObject({ code: 'receiver_engine_mismatch' });
  });

  it('negotiates gate diagnostics per generation without changing claim readiness', async () => {
    const old = stored();
    const previous = receiverState(old.receiver)!;
    await receiver.update(id, token, previous.generation, 'stop', {});
    const next = randomUUID();
    const input = { generation: next, protocol, native_session_id: previous.native_session_id, capabilities: { claim_gate_v1: true } };
    const registered = await receiver.register(id, token, input);
    expect(registered.capabilities.claim_gate_v1).toBe(true);
    expect(registered.receiver).not.toHaveProperty('claim_gate');
    expect((await receiver.register(id, token, { ...input, capabilities: {} })).capabilities.claim_gate_v1).toBe(true);
    const health = await receiver.update(id, token, next, 'heartbeat', { claim_gate: { state: 'thread_active', seconds: 19 } });
    expect(health.receiver).toMatchObject({ state: 'ready', claim_gate: 'thread_active', claim_gate_seconds: 19 });
    expect(Date.parse(health.receiver!.claim_gate_observed_at!)).toBeGreaterThanOrEqual(Date.parse(health.receiver!.heartbeat_at));
    const senderId = randomUUID(), senderToken = randomBytes(32).toString('base64url');
    await messaging.registerSession(host, { sessionId: senderId, bridgeToken: senderToken, engine,
      username: 'receiver-sender-test', cwd: '/tmp/receiver-test', invocationKind: 'interactive' });
    const page = await messaging.listAddresses(senderId, senderToken, { scope: 'fleet', includeOffline: false });
    expect(page.addresses).toEqual(expect.arrayContaining([expect.objectContaining({
      receiver: expect.objectContaining({ generation: next, state: 'ready', claim_gate: 'thread_active', claim_gate_seconds: 19 }),
    })]));
    expect(await receiver.claim(id, token, next, 'peer', randomUUID())).toEqual({ delivery: null });
    await expect(receiver.update(id, token, previous.generation, 'heartbeat', { claim_gate: { state: 'open', seconds: 0 } })).rejects.toMatchObject({ code: 'receiver_generation_changed' });
    expect((await receiver.status(id, token)).receiver?.claim_gate).toBe('thread_active');
    await receiver.update(id, token, next, 'stop', {});
    const legacy = randomUUID();
    expect((await receiver.register(id, token, { generation: legacy, protocol, native_session_id: previous.native_session_id })).capabilities.claim_gate_v1).toBe(false);
    await expect(receiver.update(id, token, legacy, 'heartbeat', { claim_gate: { state: 'open', seconds: 0 } })).rejects.toMatchObject({ code: 'receiver_claim_gate_unsupported' });
    expect((await receiver.status(id, token)).receiver).not.toHaveProperty('claim_gate');
  });
  it('lets a busy timing receiver claim Portal answers, and refuses one without timing', async () => {
    const previous = receiverState(stored().receiver)!;
    await owner.setting('agent_portal_enabled', '1');
    try {
      await receiver.update(id, token, previous.generation, 'stop', {});
      const timed = randomUUID();
      const input = { generation: timed, protocol, native_session_id: previous.native_session_id };
      const registered = await receiver.register(id, token, { ...input, capabilities: { delivery_timing_v1: true } });
      expect(registered.capabilities.portal_answer_immediate_v1).toBe(true);
      expect(await receiver.claim(id, token, timed, 'portal', randomUUID(), true, true)).toEqual({ message: null });
      await receiver.update(id, token, timed, 'stop', {});
      const legacy = randomUUID();
      expect((await receiver.register(id, token, { ...input, generation: legacy })).capabilities.portal_answer_immediate_v1).toBe(false);
      await expect(receiver.claim(id, token, legacy, 'portal', randomUUID(), true, true)).rejects.toMatchObject({ code: 'delivery_timing_unsupported' });
    } finally {
      await owner.setting('agent_portal_enabled', '0');
    }
  });
  it('negotiates coordination-only claims beside delivery timing (feedback 0cf753ef)', async () => {
    const previous = receiverState(stored().receiver)!;
    await receiver.update(id, token, previous.generation, 'stop', {});
    const timed = randomUUID(), input = { generation: timed, protocol, native_session_id: previous.native_session_id };
    const registered = await receiver.register(id, token, { ...input, capabilities: { delivery_timing_v1: true, immediate_coordination_v1: true } });
    expect(registered.capabilities.immediate_coordination_v1).toBe(true);
    expect(registered.receiver?.immediate_coordination_v1).toBe(true);
    expect(await receiver.claim(id, token, timed, 'peer', randomUUID(), true, true, true)).toEqual({ delivery: null });
    await receiver.update(id, token, timed, 'stop', {});
    const legacy = randomUUID();
    expect((await receiver.register(id, token, { ...input, generation: legacy })).capabilities.immediate_coordination_v1).toBe(false);
    await expect(receiver.claim(id, token, legacy, 'peer', randomUUID(), true, true, true)).rejects.toMatchObject({ code: 'delivery_timing_unsupported' });
  });
  it('accepts a matching legacy receipt without changing any health or probe state', async () => {
    const session = stored();
    const s = structuredClone(receiverState(session.receiver)!);
    const nonce = randomUUID();
    s.probes.peer = {
      id: randomUUID(),
      nonce,
      delivered_at: new Date(Date.now() - 180_000).toISOString(),
      acknowledged_at: null,
    };
    await owner.patch('agentSessions', id, { receiver: s });
    expect(await receiver.claim(id, token, s.generation, 'peer', randomUUID())).toEqual({ delivery: null });
    await receiver.update(id, token, s.generation, 'ack', { source: 'peer', nonce });
    const after = stored();
    expect(after.receiver).toEqual(s);
    expect(after.receiveHeartbeatAt).toBe(session.receiveHeartbeatAt);
  });
  it('cannot revive a disconnected receiver with wrapper or receiver heartbeats', async () => {
    const s = structuredClone(receiverState(stored().receiver)!);
    owner.detach(id);
    await messaging.heartbeatSession(id, token, {});
    expect((await status()).state).toBe('unavailable');
    // The console lists the same state, not the last stored one.
    const { addresses } = (await messaging.listAdminAddresses()) as { addresses: Array<{ current_session_id: string; receiver: { state: string } }> };
    expect(addresses.find((address) => address.current_session_id === id)!.receiver.state).toBe('unavailable');
    await expect(receiver.update(id, token, s.generation, 'heartbeat', {})).rejects.toMatchObject({
      code: 'receiver_expired',
    });
    await expect(receiver.claim(id, token, s.generation, 'peer', randomUUID())).rejects.toMatchObject({
      code: 'receiver_expired',
    });
    await expect(receiver.status(id, 'wrong')).rejects.toThrow();
  });
  it('enables both sources without probes and fences ordinary queue claims', async () => {
    await owner.setting('agent_portal_enabled', '1');
    const next = randomUUID();
    const result = await receiver.register(id, token, {
      generation: next,
      protocol,
      native_session_id: randomUUID(),
    });
    expect(result.sources).toEqual(['peer', 'portal']);
    const ready = await status();
    expect(ready.state).toBe('ready');
    for (const source of ['peer', 'portal'] as const) {
      expect(ready.sources.find((p) => p.source === source)?.state).toBe('ready');
    }
    expect(await receiver.claim(id, token, next, 'peer', randomUUID())).toEqual({ delivery: null });
    expect(await receiver.claim(id, token, next, 'portal', randomUUID())).toEqual({ message: null });
    await expect(messaging.claimForSession(id, token, randomUUID(), randomUUID())).rejects.toMatchObject({
      code: 'receiver_generation_changed',
    });
    const portal = new AgentPortalService(owner.db, loadTestEnv(), testKeyring());
    await expect(portal.claimMessage(id, token, randomUUID(), undefined, randomUUID())).rejects.toMatchObject(
      { code: 'receiver_generation_changed' },
    );
    await portal.heartbeatAgent(id, token, { relayAction: 'close' });
    await receiver.update(id, token, next, 'heartbeat', {});
    const closed = (await receiver.status(id, token)).receiver!;
    expect(closed.sources.map((p) => p.source)).toEqual(['peer']);
    expect(closed.sources[0]?.state).toBe('ready');
    await owner.setting('agent_portal_enabled', '0');
    await expect(receiver.claim(id, token, next, 'portal', randomUUID())).rejects.toThrow();
    expect(await receiver.claim(id, token, next, 'peer', randomUUID())).toEqual({ delivery: null });
  });
  it('rechecks host, engine and scoped bridge policy independently of launch method', async () => {
    await expect(receiver.status(id, randomBytes(32).toString('base64url'))).rejects.toMatchObject({ code: 'agent_bridge_unauthorized' });
    // A live connection renews the credential; without one the stored expiry counts.
    owner.detach(id);
    owner.advance(60 * 60_000);
    await expect(receiver.status(id, token)).rejects.toMatchObject({ code: 'agent_bridge_expired' });
    owner.advance(-60 * 60_000);
    await owner.attachSession(id);
    await owner.patch('hosts', host.id, { engines: engines.filter((item) => item.engine !== engine).map((item) => item.engine).join(',') });
    await expect(receiver.status(id, token)).rejects.toMatchObject({ code: 'engine_disabled' });
    await owner.patch('hosts', host.id, { engines: host.engines });
    const flag = `${engine}_engine_disabled`;
    await owner.setting(flag, '1');
    await expect(receiver.status(id, token)).rejects.toMatchObject({ code: 'engine_disabled' });
    await owner.setting(flag, '0');
    await owner.patch('hosts', host.id, { secure: 0, insecureEnabledUntil: null });
    await expect(receiver.status(id, token)).rejects.toMatchObject({ code: 'agent_messaging_insecure_window_closed' });
    await owner.patch('hosts', host.id, { secure: 1 });
    await owner.setting('agent_messaging_enabled', '0');
    await expect(receiver.claim(id, token, randomUUID(), 'peer', randomUUID())).rejects.toMatchObject({ code: 'receiver_source_disabled' });
    await owner.setting('agent_messaging_enabled', '1');
  });

  it('receives portal messages, and reconnects for them, while messaging is disabled', async () => {
    await owner.setting('agent_portal_enabled', '1');
    await messaging.setEnabled(false);
    const portal = new AgentPortalService(owner.db, loadTestEnv(), testKeyring());
    const sessionId = randomUUID(), bridge = randomBytes(32).toString('base64url'), native = randomUUID();
    expect(await portal.registerAgent(host, {
      sessionId, bridgeToken: bridge, engine, username: 'receiver-test', cwd: '/tmp/receiver-test', invocationKind: 'interactive',
    })).toMatchObject({ enabled: true });
    await owner.attachSession(sessionId);
    const first = randomUUID();
    const registered = await receiver.register(sessionId, bridge, { generation: first, protocol, native_session_id: native });
    expect(registered.sources).toEqual(['portal']);
    expect(await receiver.claim(sessionId, bridge, first, 'portal', randomUUID())).toEqual({ message: null });
    await receiver.update(sessionId, bridge, first, 'stop', {});
    const next = randomUUID();
    expect((await receiver.register(sessionId, bridge, { generation: next, protocol, native_session_id: native })).sources).toEqual(['portal']);
    expect(await receiver.claim(sessionId, bridge, next, 'portal', randomUUID())).toEqual({ message: null });
    await expect(receiver.claim(sessionId, bridge, next, 'peer', randomUUID())).rejects.toMatchObject({ code: 'receiver_source_disabled' });
  });
});

import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hosts,
  hostDaemonSessions,
  versions,
  agentBusMessages,
  agentBusRelays,
} from '../../../src/db/schema.js';
import { AgentMessagingService } from '../../../src/services/agent-messaging.js';
import { createAgentPortalService, type AgentPortalService } from '../../../src/services/agent-portal.js';
import { HostDaemonService } from '../../../src/services/host-daemon/service.js';
import { daemonSettingsSchema } from '../../../src/services/host-daemon/policy.js';
import { getTestDb } from '../../helpers/test-db.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { stageUpdate } from '../../../src/control-plane/state/rows.js';
import type { OwnedTableName } from '../../../src/control-plane/state/catalog.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { connectNative, connectRelay, removeHost } from '../../helpers/native-session.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';

// An operator turning the host daemon off (or a timed deadline) must cut
// an already-registered daemon relay off at its next heartbeat or claim, not only when its
// 15-minute token lapses. Accepted work keeps the relay alive until it has drained.
const handle = await getTestDb();
describe.skipIf(!handle)('daemon relay acceptance gate with MySQL', () => {
  let id: number, service: HostDaemonService, messaging: AgentMessagingService, generation: string;
  let owner: SqlOwner, portal: AgentPortalService, daemon: { detach(): void };
  /** Changes a stored row the way another owner command would: memory and MySQL together. */
  const patch = (table: OwnedTableName, key: string | number, set: Record<string, unknown>) =>
    mutateOwnerState(owner.runtime, { kind: 'test.patch', payload: {}, prepare(ctx) { stageUpdate(ctx, table, key, set); return null; } });
  beforeAll(async () => {
    const stamp = new Date().toISOString(),
      fqdn = `daemon-relay-gate-${randomUUID()}.test`;
    await handle!.db.insert(hosts).values({
      fqdn,
      apiKey: 'f'.repeat(64),
      apiKeyHash: createHash('sha256').update(fqdn).digest('hex'),
      reverseDnsMode: 0,
      engines: 'codex,claude,grok,kimi',
      secure: 1,
      authDigest: 'fixture',
      claudeAuthDigest: 'fixture',
      grokAuthDigest: 'fixture',
      kimiAuthDigest: 'fixture',
      status: 'active',
      createdAt: stamp,
      updatedAt: stamp,
    });
    id = (await handle!.db.select().from(hosts).where(eq(hosts.fqdn, fqdn)))[0]!.id;
    await handle!.db
      .insert(versions)
      .values(['agent_messaging_enabled', 'agent_portal_enabled'].map((name) => ({ name, version: '1', updatedAt: stamp })))
      .onDuplicateKeyUpdate({ set: { version: sql`VALUES(version)` } });
    owner = await sqlOwner(handle!.db);
    service = new HostDaemonService({ db: owner.db, env: loadTestEnv(), keyring: testKeyring() });
    messaging = new AgentMessagingService(owner.db, loadTestEnv(), testKeyring());
    portal = createAgentPortalService(owner.db, loadTestEnv(), testKeyring());
  });
  beforeEach(async () => {
    await service.configure(id, daemonSettingsSchema.parse({ enabled: true }));
    const instance = randomUUID();
    generation = (
      await service.connect(id, {
        instance_id: instance,
        username: 'root',
        version: 'fixture',
        engines: ['codex', 'claude', 'grok', 'kimi'],
        error: null,
      })
    ).generation;
    daemon = owner.presence.attach({ connectionId: randomUUID(), hostId: id, username: 'root', scope: { topic: 'daemon', native_instance_id: instance } });
  });
  afterEach(async () => {
    vi.useRealTimers();
    daemon.detach();
    await handle!.db.delete(hostDaemonSessions).where(eq(hostDaemonSessions.hostId, id));
    const kept = (await handle!.db.select().from(hosts).where(eq(hosts.id, id)))[0]!;
    await removeHost(handle!.db, id);
    await handle!.db.insert(hosts).values(kept);
    await owner.sync();
  });
  afterAll(async () => {
    owner?.close();
    await removeHost(handle!.db, id);
    await handle!.pool.end();
  });

  const host = async () => (await handle!.db.select().from(hosts).where(eq(hosts.id, id)))[0]!;
  const registerDaemonRelay = async () => {
    const relay = await messaging.registerRelay(await host(), {
      username: 'root:daemon',
      instanceId: randomUUID(),
      wrapperVersion: 'fixture',
      capabilities: { host_daemon: true, execution_contract_version: 2 },
    });
    connectRelay(owner, String(relay.relay_id));
    return { relayId: String(relay.relay_id), token: String(relay.relay_token) };
  };
  const actor = async (username: string, engine: 'codex' | 'claude' | 'grok' | 'kimi' = 'codex') => {
    const sessionId = randomUUID(),
      token = randomBytes(32).toString('base64url');
    const registered = await messaging.registerSession(await host(), {
      engine,
      sessionId,
      bridgeToken: token,
      upstreamSessionId: randomUUID(),
      username,
      cwd: '/tmp',
      invocationKind: 'interactive',
      adapterProtocol: 'test-live-v1',
      adapterCapabilities: { execution_contract_version: 2 },
    });
    const native = await connectNative(owner, sessionId);
    return { sessionId, token, native, address: registered.address as { id: string; address: string } };
  };
  /** An idle remote-start session bound to a dormant mailbox with one queued peer message. */
  const idleRemoteSessionWithMail = async (engine: 'codex' | 'claude' | 'grok' | 'kimi' = 'codex', request = false) => {
    await service.start(
      { host_id: id, engine, cwd: '/tmp', title: 'Fixture', prompt: 'Fixture', client_message_id: randomUUID() },
      'fixture-owner',
    );
    const op = (await service.offer(id, generation))!;
    await service.accept(id, op.operation_id, op.claim_id);
    await service.complete(id, op.operation_id, op.claim_id, { status: 'completed', reply: 'Idle' });
    const sender = await actor('fixture-sender'),
      target = await actor('root', engine);
    await patch('hostDaemonSessions', op.session_id, { addressId: target.address.id, sessionId: target.sessionId });
    target.native.detach();
    await messaging.finishSession(target.sessionId, target.token, 'completed');
    await messaging.sendMessage(sender.sessionId, sender.token, {
      to: target.address.address,
      content: 'Resume fixture',
      kind: request ? 'request' : 'message',
      clientMessageId: randomUUID(),
    });
    // Stored due times carry no milliseconds, so a message is due from the next full second on.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 1000 });
    return { sessionId: op.session_id, sender, target };
  };

  it('keeps an enabled daemon relay heartbeating and claiming', async () => {
    await idleRemoteSessionWithMail();
    const relay = await registerDaemonRelay();
    await expect(messaging.heartbeatRelay(relay.relayId, relay.token)).resolves.toMatchObject({ enabled: true });
    await expect(messaging.claimForRelay(relay.relayId, relay.token, randomUUID())).resolves.toMatchObject({
      message_id: expect.any(String),
    });
  });

  // Feedback 8acc34eb: coordination defaults to `immediate`, which no relay took, so it expired unread.
  it.each(['codex', 'claude', 'grok', 'kimi'] as const)('hands immediate mail for an idle %s helper to its daemon relay in FIFO order', async (engine) => {
    const { sessionId, sender, target } = await idleRemoteSessionWithMail(engine);
    const send = (content: string, queue?: { delivery_timing: 'immediate'; delivery_class: 'coordination' }) =>
      messaging.sendMessage(sender.sessionId, sender.token, { to: target.address.address, content, clientMessageId: randomUUID(), queue });
    await expect(send('Stop: the board is closed', { delivery_timing: 'immediate', delivery_class: 'coordination' })).resolves.toMatchObject({
      requested_delivery_timing: 'immediate', effective_delivery_timing: 'after_turn', timing_fallback_reason: 'relay_delivery',
    });
    await send('Later information');
    vi.setSystemTime(Date.now() + 1000);
    const relay = await registerDaemonRelay();
    const seen: string[] = [];
    for (let turn = 0; turn < 3; turn++) {
      const claimId = randomUUID();
      const delivery = await messaging.claimForRelay(relay.relayId, relay.token, claimId);
      if (!delivery) throw new Error(`Nothing leased for turn ${turn}`);
      seen.push(delivery.content);
      expect(delivery).not.toHaveProperty('busy_turn_hint');
      // One turn at a time: the next message waits for this one.
      await expect(messaging.claimForRelay(relay.relayId, relay.token, randomUUID())).resolves.toBeNull();
      await messaging.acknowledgeRelayDelivery(relay.relayId, relay.token, delivery.message_id, { claimId, outcome: 'accepted' });
      await messaging.acknowledgeRelayDelivery(relay.relayId, relay.token, delivery.message_id, { claimId, outcome: 'completed' });
      await service.peerFinished(id, sessionId, delivery.message_id);
    }
    expect(seen).toEqual(['Resume fixture', 'Stop: the board is closed', 'Later information']);
    await expect(messaging.claimForRelay(relay.relayId, relay.token, randomUUID())).resolves.toBeNull();
  });

  it.each(['codex', 'claude', 'grok', 'kimi'] as const)('hands immediate mail for an ended %s session to the ordinary relay of its user', async (engine) => {
    const sender = await actor('fixture-sender'), target = await actor('root', engine);
    target.native.detach();
    await messaging.finishSession(target.sessionId, target.token, 'completed');
    const sent = await messaging.sendMessage(sender.sessionId, sender.token, { to: target.address.address, content: 'Hold the release',
      clientMessageId: randomUUID(), queue: { delivery_timing: 'immediate', delivery_class: 'coordination' } });
    expect(sent).toMatchObject({ effective_delivery_timing: 'after_turn', timing_fallback_reason: 'relay_delivery' });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 1000 });
    const relay = await messaging.registerRelay(await host(), { username: 'root', instanceId: randomUUID(),
      wrapperVersion: 'fixture', capabilities: { execution_contract_version: 2 } });
    connectRelay(owner, String(relay.relay_id));
    await expect(messaging.claimForRelay(String(relay.relay_id), String(relay.relay_token), randomUUID())).resolves.toMatchObject({
      message_id: (sent.message as { id: string }).id, content: 'Hold the release', delivery_timing: 'immediate',
    });
  });

  it.each(['codex', 'claude', 'grok', 'kimi'] as const)('binds an accepted %s daemon delivery to its exact native user and transcript', async (engine) => {
    const { target } = await idleRemoteSessionWithMail(engine, true);
    const relay = await registerDaemonRelay();
    const claimId = randomUUID();
    const delivery = await messaging.claimForRelay(relay.relayId, relay.token, claimId);
    if (!delivery) throw new Error('Peer fixture was not leased');
    await messaging.acknowledgeRelayDelivery(relay.relayId, relay.token, delivery.message_id, { claimId, outcome: 'accepted' });
    const childId = randomUUID(), bridgeToken = randomBytes(32).toString('base64url');
    const registration = {
      engine, username: 'root', cwd: '/tmp', sessionId: childId, bridgeToken,
      invocationKind: 'peer_delivery' as const, requestedAddress: target.address.address,
      expectedBindingGeneration: Number(delivery.target.binding_generation),
      upstreamSessionId: String(delivery.target.upstream_session_id), continuity: 'native' as const,
      deliveryMessageId: delivery.message_id, deliveryClaimId: claimId,
      adapterCapabilities: { execution_contract_version: 2, launch_identity_version: 1 },
    };
    await expect(messaging.registerSession(await host(), { ...registration, deliveryClaimId: randomUUID() }))
      .rejects.toMatchObject({ code: 'agent_messaging_lease_lost' });
    const [storedRelay] = await handle!.db.select().from(agentBusRelays).where(eq(agentBusRelays.id, relay.relayId));
    for (const change of [
      { generation: storedRelay!.generation + 1 },
      { capabilities: { host_daemon: false } },
      { username: 'root:daemon:daemon' },
    ]) {
      await patch('agentBusRelays', relay.relayId, change);
      await expect(messaging.registerSession(await host(), registration))
        .rejects.toMatchObject({ code: 'agent_messaging_lease_lost' });
      await patch('agentBusRelays', relay.relayId, { generation: storedRelay!.generation,
        capabilities: storedRelay!.capabilities, username: storedRelay!.username });
    }
    const registered = await messaging.registerSession(await host(), registration);
    expect(registered.address).toMatchObject({ id: target.address.id, username: 'root',
      binding_generation: Number(delivery.target.binding_generation) + 1 });
    const identity = await messaging.self(childId, bridgeToken);
    expect(identity).toMatchObject({ session_id: childId, uuid: target.address.id,
      native_session_id: delivery.target.upstream_session_id });
    await messaging.renewRelayDelivery(relay.relayId, relay.token, delivery.message_id, claimId);
    await portal.registerAgent(await host(), registration);
    // The shared HTTP finish path runs Portal first, then messaging. Portal
    // invalidates the native binding before the relay can read buffered stdout.
    await portal.finishAgent(childId, bridgeToken, { status: 'completed' });
    await messaging.finishSession(childId, bridgeToken, 'completed');
    await expect(messaging.self(childId, bridgeToken)).rejects.toMatchObject({ code: 'agent_session_finished' });
    await messaging.renewRelayDelivery(relay.relayId, relay.token, delivery.message_id, claimId);
    const result = { claimId, content: 'Stored native result', clientMessageId: randomUUID(),
      taskResult: { status: 'succeeded' as const, summary: 'Read-only probe completed' },
      upstreamSessionId: String(delivery.target.upstream_session_id) };
    await expect(messaging.replyFromRelayDelivery(relay.relayId, relay.token, delivery.message_id,
      { ...result, claimId: randomUUID() })).rejects.toMatchObject({ code: 'agent_messaging_lease_lost' });
    await patch('agentBusRelays', relay.relayId, { username: 'root:daemon:daemon' });
    await expect(messaging.replyFromRelayDelivery(relay.relayId, relay.token, delivery.message_id, result))
      .rejects.toMatchObject({ code: 'agent_messaging_relay_target_mismatch' });
    await patch('agentBusRelays', relay.relayId, { username: storedRelay!.username });
    const reply = await messaging.replyFromRelayDelivery(relay.relayId, relay.token, delivery.message_id, result);
    expect(reply.created).toBe(true);
    expect((await messaging.replyFromRelayDelivery(relay.relayId, relay.token, delivery.message_id, result)).created).toBe(false);
    await expect(messaging.replyFromRelayDelivery(relay.relayId, relay.token, delivery.message_id,
      { ...result, taskResult: { status: 'failed', summary: 'Changed result' } })).rejects.toMatchObject({ code: 'agent_task_result_conflict' });
    // The next process of the same relay reports from its journal under the same claim and reads the stored result back.
    await patch('agentBusRelays', relay.relayId, { generation: storedRelay!.generation + 1 });
    expect((await messaging.replyFromRelayDelivery(relay.relayId, relay.token, delivery.message_id, result)).created).toBe(false);
    await patch('agentBusRelays', relay.relayId, { generation: storedRelay!.generation });
    await messaging.acknowledgeRelayDelivery(relay.relayId, relay.token, delivery.message_id,
      { claimId, outcome: 'completed', upstreamSessionId: String(delivery.target.upstream_session_id) });
    const [stored] = await handle!.db.select().from(agentBusMessages).where(eq(agentBusMessages.id, delivery.message_id));
    expect(stored).toMatchObject({ status: 'completed', taskResultStatus: 'succeeded', deliverySessionId: childId });
    const nextId = randomUUID(), nextToken = randomBytes(32).toString('base64url');
    await messaging.registerSession(await host(), { ...registration, sessionId: nextId, bridgeToken: nextToken,
      expectedBindingGeneration: Number(identity.binding_generation) + 1, deliveryMessageId: undefined, deliveryClaimId: undefined });
    await expect(messaging.replyFromRelayDelivery(relay.relayId, relay.token, delivery.message_id, result))
      .rejects.toMatchObject({ code: 'agent_messaging_binding_stale' });
  });

  it.each(['new_binding', 'failed', 'admin_close', 'unrelated_session'] as const)('does not publish a finished child result after %s', async (mode) => {
    const { target } = await idleRemoteSessionWithMail('codex', true);
    const relay = await registerDaemonRelay(), claimId = randomUUID();
    const delivery = await messaging.claimForRelay(relay.relayId, relay.token, claimId);
    if (!delivery) throw new Error('Peer fixture was not leased');
    await messaging.acknowledgeRelayDelivery(relay.relayId, relay.token, delivery.message_id, { claimId, outcome: 'accepted' });
    const sessionId = randomUUID(), bridgeToken = randomBytes(32).toString('base64url');
    const registration = { engine: 'codex' as const, username: 'root', cwd: '/tmp', sessionId, bridgeToken,
      invocationKind: 'peer_delivery' as const, requestedAddress: target.address.address,
      expectedBindingGeneration: Number(delivery.target.binding_generation),
      upstreamSessionId: String(delivery.target.upstream_session_id), continuity: 'native' as const,
      deliveryMessageId: delivery.message_id, deliveryClaimId: claimId };
    await messaging.registerSession(await host(), registration);
    await portal.registerAgent(await host(), registration);
    if (mode === 'unrelated_session') await patch('agentBusMessages', delivery.message_id, { deliverySessionId: target.sessionId });
    if (mode === 'admin_close') await patch('agentSessions', sessionId, { closeRequestedAt: new Date().toISOString() });
    await portal.finishAgent(sessionId, bridgeToken, { status: mode === 'failed' ? 'failed' : 'completed' });
    if (mode === 'new_binding') await messaging.registerSession(await host(), { ...registration,
      sessionId: randomUUID(), bridgeToken: randomBytes(32).toString('base64url'),
      expectedBindingGeneration: Number(delivery.target.binding_generation) + 2,
      deliveryMessageId: undefined, deliveryClaimId: undefined });
    await expect(messaging.replyFromRelayDelivery(relay.relayId, relay.token, delivery.message_id,
      { claimId, content: 'Buffered result', clientMessageId: randomUUID(),
        taskResult: { status: 'succeeded', summary: 'Must not be stored' } }))
      .rejects.toMatchObject({ code: 'agent_messaging_binding_stale' });
    const [stored] = await handle!.db.select().from(agentBusMessages).where(eq(agentBusMessages.id, delivery.message_id));
    expect(stored).toMatchObject({ status: 'accepted', taskResultStatus: null });
  });

  it('publishes the result of an accepted turn however long it took while the relay stays connected', async () => {
    await idleRemoteSessionWithMail('codex', true);
    const relay = await registerDaemonRelay(), claimId = randomUUID();
    const delivery = (await messaging.claimForRelay(relay.relayId, relay.token, claimId))!;
    await messaging.acknowledgeRelayDelivery(relay.relayId, relay.token, delivery.message_id, { claimId, outcome: 'accepted' });
    const [accepted] = await handle!.db.select().from(agentBusMessages).where(eq(agentBusMessages.id, delivery.message_id));
    expect(accepted).toMatchObject({ status: 'accepted', ownershipMode: 'connection', leaseUntil: null });
    vi.setSystemTime(Date.now() + 10 * 60_000);
    const reply = await messaging.replyFromRelayDelivery(relay.relayId, relay.token, delivery.message_id, { claimId,
      content: 'Done after ten minutes', clientMessageId: randomUUID(), taskResult: { status: 'succeeded', summary: 'Long turn' } });
    expect(reply.created).toBe(true);
    const [stored] = await handle!.db.select().from(agentBusMessages).where(eq(agentBusMessages.id, delivery.message_id));
    expect(stored).toMatchObject({ status: 'completed', taskResultStatus: 'succeeded' });
  });

  it('retains exact ordinary relay user ownership after shared Portal finish', async () => {
    const sender = await actor('fixture-sender'), target = await actor('root');
    target.native.detach();
    await messaging.finishSession(target.sessionId, target.token, 'completed');
    const sent = await messaging.sendMessage(sender.sessionId, sender.token, {
      to: target.address.address, kind: 'request', content: 'Ordinary relay probe', clientMessageId: randomUUID(),
    });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 1000 });
    const relay = await messaging.registerRelay(await host(), { username: 'root', instanceId: randomUUID(),
      wrapperVersion: 'fixture', capabilities: { execution_contract_version: 2 } });
    connectRelay(owner, String(relay.relay_id));
    const relayId = String(relay.relay_id), relayToken = String(relay.relay_token), claimId = randomUUID();
    const delivery = await messaging.claimForRelay(relayId, relayToken, claimId);
    expect(delivery?.message_id).toBe((sent.message as { id: string }).id);
    if (!delivery) throw new Error('Ordinary relay fixture was not leased');
    await messaging.acknowledgeRelayDelivery(relayId, relayToken, delivery.message_id, { claimId, outcome: 'accepted' });
    const sessionId = randomUUID(), bridgeToken = randomBytes(32).toString('base64url');
    const registration = { engine: 'codex' as const, username: 'root', cwd: '/tmp', sessionId, bridgeToken,
      invocationKind: 'peer_delivery' as const, requestedAddress: target.address.address,
      expectedBindingGeneration: Number(delivery.target.binding_generation),
      upstreamSessionId: String(delivery.target.upstream_session_id), continuity: 'native' as const,
      deliveryMessageId: delivery.message_id, deliveryClaimId: claimId };
    await messaging.registerSession(await host(), registration);
    await portal.registerAgent(await host(), registration);
    await portal.finishAgent(sessionId, bridgeToken, { status: 'completed' });
    const result = { claimId, content: 'Ordinary result', clientMessageId: randomUUID(),
      taskResult: { status: 'succeeded' as const, summary: 'Ordinary native result' } };
    await patch('agentBusRelays', relayId, { capabilities: { host_daemon: true } });
    await expect(messaging.replyFromRelayDelivery(relayId, relayToken, delivery.message_id, result))
      .rejects.toMatchObject({ code: 'agent_messaging_relay_target_mismatch' });
    await patch('agentBusRelays', relayId, { capabilities: { execution_contract_version: 2 } });
    expect((await messaging.replyFromRelayDelivery(relayId, relayToken, delivery.message_id, result)).created).toBe(true);
  });

  it('refuses heartbeat and claim of an idle daemon relay once the operator disables the daemon', async () => {
    const relay = await registerDaemonRelay();
    await expect(messaging.heartbeatRelay(relay.relayId, relay.token)).resolves.toMatchObject({ enabled: true });
    await service.configure(id, daemonSettingsSchema.parse({ enabled: false }));
    await expect(messaging.heartbeatRelay(relay.relayId, relay.token)).rejects.toMatchObject({ status: 403, message: 'Daemon relay is not enabled' });
    await expect(messaging.claimForRelay(relay.relayId, relay.token, randomUUID())).rejects.toMatchObject({
      status: 403,
      message: 'Daemon relay is not enabled',
    });
    // Re-enabling admits the same, still-unexpired registration again.
    await service.configure(id, daemonSettingsSchema.parse({ enabled: true }));
    await expect(messaging.heartbeatRelay(relay.relayId, relay.token)).resolves.toMatchObject({ enabled: true });
  });

  it('refuses an idle daemon relay after a timed deadline', async () => {
    const relay = await registerDaemonRelay();
    const row = owner.runtime.state.snapshot().daemons.get(id);
    await patch('hostDaemons', id, { settings: { ...row!.settings, expires_at: new Date(Date.now() - 1000).toISOString() } });
    await expect(messaging.heartbeatRelay(relay.relayId, relay.token)).rejects.toMatchObject({ status: 403, message: 'Daemon relay is not enabled' });
    await expect(messaging.claimForRelay(relay.relayId, relay.token, randomUUID())).rejects.toMatchObject({
      status: 403,
      message: 'Daemon relay is not enabled',
    });
    await patch('hostDaemons', id, { settings: row!.settings });
    await expect(messaging.heartbeatRelay(relay.relayId, relay.token)).resolves.toMatchObject({ enabled: true });
  });

  it('refuses to accept a leased peer message after the deadline and keeps its claim', async () => {
    await idleRemoteSessionWithMail();
    const relay = await registerDaemonRelay();
    const delivery = await messaging.claimForRelay(relay.relayId, relay.token, randomUUID());
    if (!delivery) throw new Error('Peer fixture was not leased');
    const accept = () =>
      messaging.acknowledgeRelayDelivery(relay.relayId, relay.token, delivery.message_id, {
        claimId: delivery.claim_id,
        outcome: 'accepted',
      });
    const row = owner.runtime.state.snapshot().daemons.get(id);
    await patch('hostDaemons', id, { settings: { ...row!.settings, expires_at: new Date(Date.now() - 1000).toISOString() } });
    await expect(accept()).rejects.toMatchObject({ code: 'daemon_disabled' });
    const [stored] = await handle!.db.select().from(agentBusMessages).where(eq(agentBusMessages.id, delivery.message_id));
    expect(stored).toMatchObject({ status: 'leased', claimId: delivery.claim_id });
    await patch('hostDaemons', id, { settings: row!.settings });
    await expect(accept()).resolves.toMatchObject({ message: { id: delivery.message_id, status: 'accepted' } });
  });

  it('keeps a draining daemon relay alive until its leased work is finished, without new work', async () => {
    const { target } = await idleRemoteSessionWithMail();
    const relay = await registerDaemonRelay();
    const delivery = await messaging.claimForRelay(relay.relayId, relay.token, randomUUID());
    if (!delivery) throw new Error('Peer fixture was not leased');
    await service.configure(id, daemonSettingsSchema.parse({ enabled: false }));
    // In-flight: heartbeat keeps the token valid so the result can still be recorded,
    // and a claim yields nothing new instead of failing the wrapper's shared poll context.
    await expect(messaging.heartbeatRelay(relay.relayId, relay.token)).resolves.toMatchObject({ enabled: true });
    await expect(messaging.claimForRelay(relay.relayId, relay.token, randomUUID())).resolves.toBeNull();
    await expect(
      messaging.acknowledgeRelayDelivery(relay.relayId, relay.token, delivery.message_id, {
        claimId: delivery.claim_id,
        outcome: 'dead',
        errorCode: 'fixture_drained',
      }),
    ).resolves.toBeTruthy();
    const slot = owner.runtime.state.snapshot().table('hostDaemonSessions').all().find((row) => row.addressId === target.address.id)!;
    await patch('hostDaemonSessions', slot.id, { status: 'closed', activeMessageId: null });
    await expect(messaging.heartbeatRelay(relay.relayId, relay.token)).rejects.toMatchObject({ status: 403, message: 'Daemon relay is not enabled' });
  });
});

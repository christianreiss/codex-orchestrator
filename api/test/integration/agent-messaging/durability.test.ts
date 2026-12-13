import { randomBytes, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  agentBusAddresses,
  agentBusConversations,
  agentBusMessages,
  agentBusRelays,
  agentSessions,
  hosts,
} from '../../../src/db/schema.js';
import { runMigrations } from '../../../src/db/migrator.js';
import { HOLDER_TAKEOVER_GRACE_MS } from '../../../src/control-plane/state/owner-liveness.js';
import type { Env } from '../../../src/env.js';
import {
  AGENT_MESSAGING_ENABLED_KEY,
  AgentMessagingService,
} from '../../../src/services/agent-messaging.js';
import { AgentReceiverService } from '../../../src/services/agent-receiver.js';
import { makeAdminEventsWriter } from '../../../src/services/admin-events-writer.js';
import { HostManagementService } from '../../../src/services/host-management.js';
import { ENGINES, type Engine } from '../../../src/util/engine.js';
import { getTestDb, type TestDb } from '../../helpers/test-db.js';
import { messagingOwner, type MessagingOwner } from '../../helpers/messaging-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { markPersistentHost } from '../../helpers/persistent-host.js';

const PREFIX = 'ztest-agent-messaging';
const HOST_FQDN = `${PREFIX}.example`;
const HOST_KEY = 'b'.repeat(64);
const DIRECTIONS = ENGINES.flatMap(source => ENGINES.map(target => ({ source, target })));
const RECEIVER_PROTOCOLS = {
  codex: 'codex-queue-v1',
  claude: 'claude-channel-v1',
  grok: 'grok-acp-v1', kimi: 'kimi-hooks-v1',
} as const;
const handle = await getTestDb();

interface AgentIdentity {
  sessionId: string;
  bridgeToken: string;
  address: string;
  addressId: string;
  bindingGeneration: number;
  engine: Engine;
  username: string;
  cwd: string;
}

describe.skipIf(!handle)('agent messaging durability against a real database', { timeout: 120_000 }, () => {
  let db: TestDb;
  let env: Env;
  let service: AgentMessagingService;
  let owner: MessagingOwner;
  let host: typeof hosts.$inferSelect;

  const exec = async (query: string) => await db.execute(sql.raw(query));

  const cleanup = async (): Promise<void> => {
    const hostId = host?.id ?? 0;
    await exec(`DELETE FROM agent_bus_messages WHERE sender_address_id IN (
      SELECT id FROM agent_bus_addresses WHERE host_id = ${hostId}
    ) OR target_address_id IN (
      SELECT id FROM agent_bus_addresses WHERE host_id = ${hostId}
    )`);
    await exec(`DELETE FROM agent_bus_conversations WHERE address_a_id IN (
      SELECT id FROM agent_bus_addresses WHERE host_id = ${hostId}
    ) OR address_b_id IN (
      SELECT id FROM agent_bus_addresses WHERE host_id = ${hostId}
    )`);
    await exec(`DELETE FROM agent_bus_relays WHERE host_id = ${hostId}`);
    await exec(`DELETE FROM agent_sessions WHERE host_id = ${hostId}`);
    await exec(`DELETE FROM agent_bus_addresses WHERE host_id = ${hostId}`);
    await exec(`DELETE FROM install_tokens WHERE host_id = ${hostId}`);
    await exec(`DELETE FROM admin_events WHERE host_id = ${hostId}`);
    await exec(`DELETE FROM logs WHERE host_id = ${hostId}`);
    await exec(
      `INSERT INTO versions (name, version, updated_at)
       VALUES ('${AGENT_MESSAGING_ENABLED_KEY}', '0', '1970-01-01T00:00:00.000Z')
       ON DUPLICATE KEY UPDATE version = '0', updated_at = VALUES(updated_at)`,
    );
  };

  beforeAll(async () => {
    db = handle!.db;
    // Use the complete migration chain: replaying 0008 alone resurrects
    // portal tables retired by 0051 and pollutes later migration tests.
    await runMigrations(handle!.pool);
    await exec(`DELETE FROM hosts WHERE fqdn = '${HOST_FQDN}'`);
    const now = new Date().toISOString();
    await exec(
      `INSERT INTO hosts (
         fqdn, api_key, status, secure, engines, created_at, updated_at
       ) VALUES (
         '${HOST_FQDN}', '${HOST_KEY}', 'active', 1, 'codex,claude,grok,kimi', '${now}', '${now}'
       )`,
    );
    const rows = await db.select().from(hosts).where(eq(hosts.fqdn, HOST_FQDN)).limit(1);
    host = rows[0]!;
    await markPersistentHost(db, host.id);
    env = { ...loadTestEnv(), AGENT_PORTAL_BRIDGE_TTL_SECONDS: 900 } as Env;
  });

  beforeEach(async () => {
    await cleanup();
    await exec(
      `INSERT INTO versions (name, version, updated_at)
       VALUES ('${AGENT_MESSAGING_ENABLED_KEY}', '1', '2026-07-31T00:00:00.000Z')
       ON DUPLICATE KEY UPDATE version = '1', updated_at = VALUES(updated_at)`,
    );
    await db
      .update(hosts)
      .set({ secure: 1, status: 'active', insecureEnabledUntil: null, engines: ENGINES.join(',') })
      .where(eq(hosts.id, host.id));
    host = (await db.select().from(hosts).where(eq(hosts.id, host.id)).limit(1))[0]!;
    owner = await messagingOwner(db);
    service = owner.connect(new AgentMessagingService(owner.db, env, testKeyring()), { persistRelayUsers: true });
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

  async function register(
    engine: Engine,
    label: string,
    overrides: Partial<{
      username: string;
      cwd: string;
      upstreamSessionId: string;
      adapterProtocol: string | null;
      requestedAddress: string;
      expectedBindingGeneration: number;
    }> = {},
  ): Promise<AgentIdentity> {
    const sessionId = randomUUID();
    const bridgeToken = randomBytes(32).toString('base64url');
    const username = overrides.username ?? `${PREFIX}-${label}`;
    const cwd = overrides.cwd ?? `/tmp/${PREFIX}/${label}`;
    const result = await service.registerSession(host, {
      engine,
      username,
      cwd,
      upstreamSessionId: overrides.upstreamSessionId,
      invocationKind: 'interactive',
      sessionId,
      bridgeToken,
      adapterProtocol: overrides.adapterProtocol === undefined ? 'test-live-v1' : overrides.adapterProtocol,
      requestedAddress: overrides.requestedAddress,
      expectedBindingGeneration: overrides.expectedBindingGeneration,
      adapterCapabilities: { test: true, execution_contract_version: 2 },
    });
    const address = result.address as Record<string, unknown>;
    return {
      sessionId,
      bridgeToken,
      address: String(address.address),
      addressId: String(address.id),
      bindingGeneration: Number(address.binding_generation),
      engine,
      username,
      cwd,
    };
  }

  async function deliver(source: AgentIdentity, target: AgentIdentity, content: string): Promise<void> {
    const sent = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: target.address,
      content,
      clientMessageId: randomUUID(),
      kind: 'request',
    });
    const message = sent.message as Record<string, unknown>;
    const claimId = randomUUID();
    const claimed = await service.claimForSession(target.sessionId, target.bridgeToken, claimId);
    expect(claimed).toMatchObject({
      message_id: message.id,
      content,
      claim_id: claimId,
      attempts: 1,
    });
    await service.acknowledgeSessionDelivery(target.sessionId,target.bridgeToken,String(message.id),{claimId,outcome:'accepted'});
    const completed = await service.acknowledgeSessionDelivery(
      target.sessionId,
      target.bridgeToken,
      String(message.id),
      { claimId, outcome: 'completed', upstreamSessionId: randomUUID() },
    );
    expect((completed.message as Record<string, unknown>).status).toBe('completed');
    // Lost HTTP responses are safe: terminal ACKs retain their scoped claim
    // identity and collapse a retry onto the same terminal row.
    const repeated = await service.acknowledgeSessionDelivery(
      target.sessionId,
      target.bridgeToken,
      String(message.id),
      { claimId, outcome: 'completed' },
    );
    expect((repeated.message as Record<string, unknown>).status).toBe('completed');
  }

  it('counts live work per address in the read-only host inventory', async () => {
    const source = await register('codex', 'inventory-source');
    const target = await register('claude', 'inventory-target');
    for (let i = 0; i < 2; i++)
      await service.sendMessage(source.sessionId, source.bridgeToken, {
        to: target.address, content: `inventory ${i}`, clientMessageId: randomUUID(), kind: 'request',
      });
    const before = await service.listAddressesForHost(host);
    const row = (before.addresses as Array<Record<string, unknown>>).find((a) => a.address === target.address);
    expect(before).toMatchObject({ scope: 'host', read_only: true, host_id: host.id });
    expect(row).toMatchObject({ queue_depth: 2, accepted_work: 0, queue: { queued: 2 } });
    // Listing is read-only: nothing was claimed, so the target still receives both.
    const claimed = await service.claimForSession(target.sessionId, target.bridgeToken, randomUUID());
    expect(claimed).toMatchObject({ content: 'inventory 0' });
    const after = await service.listAddressesForHost(host);
    const changed = (after.addresses as Array<Record<string, unknown>>).find((a) => a.address === target.address);
    expect(changed).toMatchObject({ queue_depth: 2 });
    expect((changed!.queue as Record<string, number>).queued).toBe(1);
  });

  it('refuses to accept expired queued work even before the maintenance sweep', async () => {
    const sender = await register('codex', 'expired-sender');
    const target = await register('grok', 'expired-target');
    const sent = await service.sendMessage(sender.sessionId, sender.bridgeToken, {
      to: target.address, content: 'expired work', kind: 'request', clientMessageId: randomUUID(),
    });
    const messageId = String((sent.message as Record<string, unknown>).id), claimId = randomUUID();
    await service.claimForSession(target.sessionId, target.bridgeToken, claimId);
    await owner.patch('agentBusMessages', messageId, { expiresAt: new Date(Date.now() - 1000).toISOString() });
    await expect(service.acknowledgeSessionDelivery(target.sessionId, target.bridgeToken, messageId, { claimId, outcome: 'accepted' })).rejects.toMatchObject({ code: 'agent_messaging_message_expired' });
    const [message] = await db.select().from(agentBusMessages).where(eq(agentBusMessages.id, messageId));
    expect(message!.acceptedAt).toBeNull();
  });

  it('delivers and completes all nine Codex/Claude/Grok direction pairs', async () => {
    const senders = new Map<Engine, AgentIdentity>();
    const targets = new Map<Engine, AgentIdentity>();
    for (const engine of ENGINES) {
      senders.set(engine, await register(engine, `${engine}-sender`));
      targets.set(engine, await register(engine, `${engine}-target`));
    }
    for (const { source, target } of DIRECTIONS) {
      await deliver(senders.get(source)!, targets.get(target)!, `${source} to ${target}`);
    }

    const state = await service.state();
    const directions = state.directions as Array<Record<string, unknown>>;
    for (const { source, target } of DIRECTIONS) {
      expect(directions.find((row) => row.source_engine === source && row.target_engine === target))
        .toMatchObject({ total: 1, completed: 1, pending: 0 });
    }
  });

  it.each(DIRECTIONS)('$source to $target preserves durable admission, receiver ownership and exact session generations', async ({ source: sourceEngine, target: targetEngine }) => {
    const source = await register(sourceEngine, 'matrix-source', { adapterProtocol: null });
    const nativeSessionId = randomUUID();
    const target = await register(targetEngine, 'matrix-target', {
      adapterProtocol: null, upstreamSessionId: nativeSessionId,
    });
    const content = `${sourceEngine} to ${targetEngine} survives receiver reconnect`;
    const input = { to: target.address, content, clientMessageId: randomUUID(), kind: 'request' as const };
    const sent = await service.sendMessage(source.sessionId, source.bridgeToken, input);
    const messageId = String((sent.message as Record<string, unknown>).id);
    const readMessage = async (id = messageId) => (await db.select().from(agentBusMessages).where(eq(agentBusMessages.id, id)))[0]!;
    expect(await readMessage()).toMatchObject({
      sourceEngine, targetEngine, senderSessionId: source.sessionId,
      targetAddressId: target.addressId, status: 'queued', attempts: 0,
      claimId: null, leaseOwner: null, targetBindingGeneration: null,
      deliverySessionId: null, deliveryUpstreamSessionId: null,
    });
    expect((await readMessage()).contentEnc).not.toContain(content);
    // The live connection is the proof that a session can receive.
    owner.detach(target.sessionId);
    await expect(service.claimForSession(target.sessionId, target.bridgeToken, randomUUID()))
      .rejects.toMatchObject({ code: 'agent_messaging_lease_lost' });
    await owner.attachSession(target.sessionId);

    // A restarted owner has no in-memory queue; admission and idempotency survive it.
    await owner.sync();
    service = owner.connect(new AgentMessagingService(owner.db, env, testKeyring()), { persistRelayUsers: true });
    const repeated = await service.sendMessage(source.sessionId, source.bridgeToken, input);
    expect(repeated.message).toMatchObject({ id: messageId, status: 'queued' });
    const mailbox = await service.peekMailbox(target.sessionId, target.bridgeToken);
    expect(mailbox.pending).toEqual([expect.objectContaining({
      message_id: messageId, from: expect.objectContaining({ engine: sourceEngine }),
    })]);
    expect(JSON.stringify(mailbox)).not.toContain(content);
    expect(await readMessage()).toMatchObject({ status: 'queued', attempts: 0, claimId: null });

    const receiver = owner.connect(new AgentReceiverService(owner.db, env, testKeyring()));
    const generation = randomUUID();
    const protocol = RECEIVER_PROTOCOLS[targetEngine];
    await expect(receiver.register(target.sessionId, target.bridgeToken, {
      generation, protocol: RECEIVER_PROTOCOLS[ENGINES.find(engine => engine !== targetEngine)!],
      native_session_id: nativeSessionId,
    })).rejects.toMatchObject({ code: 'receiver_engine_mismatch' });
    await receiver.register(target.sessionId, target.bridgeToken, { generation, protocol, native_session_id: nativeSessionId });
    expect((await receiver.status(target.sessionId, target.bridgeToken)).receiver).toMatchObject({ state: 'ready', protocol, generation, native_session_id: nativeSessionId });
    await expect(receiver.register(target.sessionId, target.bridgeToken, {
      generation: randomUUID(), protocol, native_session_id: randomUUID(),
    })).rejects.toMatchObject({ code: 'receiver_owned' });
    await expect(service.heartbeatSession(target.sessionId, target.bridgeToken, { receiveCapable: false }))
      .rejects.toMatchObject({ code: 'receiver_owned' });
    await expect(receiver.claim(target.sessionId, target.bridgeToken, randomUUID(), 'peer', randomUUID()))
      .rejects.toMatchObject({ code: 'receiver_expired' });

    const relay = await service.registerRelay(host, {
      username: target.username, instanceId: randomUUID(), wrapperVersion: 'matrix-test',
        capabilities: { execution_contract_version: 2 },
    });
    expect(await service.claimForRelay(String(relay.relay_id), String(relay.relay_token), randomUUID())).toBeNull();
    expect(await readMessage()).toMatchObject({ status: 'queued', attempts: 0 });
    const second = await service.sendMessage(source.sessionId, source.bridgeToken, {
      ...input, content: 'second queued message', clientMessageId: randomUUID(),
    });
    const secondId = String((second.message as Record<string, unknown>).id);
    const claimId = randomUUID();
    const claimed = await receiver.claim(target.sessionId, target.bridgeToken, generation, 'peer', claimId);
    expect(claimed.delivery).toMatchObject({
      message_id: messageId, content, attempts: 1, claim_id: claimId,
      lease_owner: `session:${target.sessionId}`,
      sender: { address: source.address, engine: sourceEngine },
      target: { address: target.address, engine: targetEngine, binding_generation: target.bindingGeneration, upstream_session_id: nativeSessionId },
    });
    expect(await readMessage()).toMatchObject({
      status: 'leased', targetBindingGeneration: target.bindingGeneration,
      deliverySessionId: target.sessionId, deliveryUpstreamSessionId: nativeSessionId,
    });
    expect((await receiver.claim(target.sessionId, target.bridgeToken, generation, 'peer', claimId)).delivery)
      .toMatchObject({ message_id: messageId, attempts: 1 });
    await expect(service.acknowledgeSessionDelivery(source.sessionId, source.bridgeToken, messageId, {
      claimId, outcome: 'accepted',
    })).rejects.toMatchObject({ code: 'agent_messaging_lease_lost' });
    await service.acknowledgeSessionDelivery(target.sessionId, target.bridgeToken, messageId, {
      claimId, outcome: 'accepted', upstreamSessionId: nativeSessionId,
    });
    expect((await receiver.claim(target.sessionId, target.bridgeToken, generation, 'peer', randomUUID())).delivery).toBeNull();
    expect(await readMessage(secondId)).toMatchObject({ status: 'queued', attempts: 0 });
    // A receiver connection generation can change while the native turn keeps
    // running. Its accepted claim belongs to the session/binding, so it remains
    // renewable and completable without exposing either message a second time.
    await receiver.retry(target.sessionId);
    const resumedGeneration = randomUUID();
    await receiver.register(target.sessionId, target.bridgeToken, {
      generation: resumedGeneration, protocol, native_session_id: nativeSessionId,
    });
    await service.renewSessionDelivery(target.sessionId, target.bridgeToken, messageId, claimId);
    expect((await receiver.claim(target.sessionId, target.bridgeToken, resumedGeneration, 'peer', randomUUID())).delivery).toBeNull();
    expect(await readMessage()).toMatchObject({ status: 'accepted', claimId, attempts: 1 });
    await service.acknowledgeSessionDelivery(target.sessionId, target.bridgeToken, messageId, {
      claimId, outcome: 'completed', upstreamSessionId: nativeSessionId,
    });

    await receiver.retry(target.sessionId);
    await expect(receiver.update(target.sessionId, target.bridgeToken, generation, 'heartbeat', {}))
      .rejects.toMatchObject({ code: 'receiver_generation_changed' });
    await expect(receiver.claim(target.sessionId, target.bridgeToken, generation, 'peer', randomUUID()))
      .rejects.toMatchObject({ code: 'receiver_expired' });
    await service.finishSession(target.sessionId, target.bridgeToken, 'completed');
    await expect(register(targetEngine, 'matrix-stale', {
      username: target.username, cwd: target.cwd, requestedAddress: target.address,
      expectedBindingGeneration: target.bindingGeneration - 1,
    })).rejects.toMatchObject({ code: 'agent_messaging_binding_stale' });
    const restarted = await register(targetEngine, 'matrix-restarted', {
      username: target.username, cwd: target.cwd, adapterProtocol: null,
      upstreamSessionId: nativeSessionId, requestedAddress: target.address,
      expectedBindingGeneration: target.bindingGeneration,
    });
    expect(restarted).toMatchObject({ address: target.address, bindingGeneration: target.bindingGeneration + 1 });
    const successorGeneration = randomUUID();
    await receiver.register(restarted.sessionId, restarted.bridgeToken, {
      generation: successorGeneration, protocol, native_session_id: nativeSessionId,
    });
    await expect(receiver.claim(target.sessionId, target.bridgeToken, generation, 'peer', randomUUID()))
      .rejects.toMatchObject({ code: 'agent_session_finished' });
    const successorClaim = randomUUID();
    expect((await receiver.claim(restarted.sessionId, restarted.bridgeToken, successorGeneration, 'peer', successorClaim)).delivery)
      .toMatchObject({ message_id: secondId, attempts: 1, target: { binding_generation: restarted.bindingGeneration, upstream_session_id: nativeSessionId } });
    expect(await readMessage(secondId)).toMatchObject({
      deliverySessionId: restarted.sessionId, deliveryUpstreamSessionId: nativeSessionId,
      targetBindingGeneration: restarted.bindingGeneration,
    });
    await service.acknowledgeSessionDelivery(restarted.sessionId,restarted.bridgeToken,secondId,{claimId:successorClaim,outcome:'accepted'});
    await service.acknowledgeSessionDelivery(restarted.sessionId, restarted.bridgeToken, secondId, {
      claimId: successorClaim, outcome: 'completed', upstreamSessionId: nativeSessionId,
    });
    expect(await readMessage()).toMatchObject({ status: 'completed', attempts: 1 });
    expect(await readMessage(secondId)).toMatchObject({ status: 'completed', attempts: 1 });
  });

  it('keeps one in-flight delivery per address and preserves FIFO across retry', async () => {
    const source = await register('codex', 'fifo-source');
    const target = await register('claude', 'fifo-target');
    const first = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: target.address, content: 'first', clientMessageId: randomUUID(),
    });
    const second = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: target.address, content: 'second', clientMessageId: randomUUID(),
    });
    const firstId = String((first.message as Record<string, unknown>).id);
    const secondId = String((second.message as Record<string, unknown>).id);
    const inserted = await db.select().from(agentBusMessages).where(
      sql`${agentBusMessages.id} IN (${firstId}, ${secondId})`,
    );
    const orders = new Map(inserted.map((row) => [row.id, row.dispatchOrder]));
    expect(orders.get(firstId)).toBeLessThan(orders.get(secondId)!);
    const claimA = randomUUID();
    expect(await service.claimForSession(target.sessionId, target.bridgeToken, claimA))
      .toMatchObject({ message_id: firstId, content: 'first' });
    expect(await service.claimForSession(target.sessionId, target.bridgeToken, randomUUID())).toBeNull();
    await service.acknowledgeSessionDelivery(target.sessionId, target.bridgeToken, firstId, {
      claimId: claimA, outcome: 'retry', errorCode: 'test_retry',
    });
    // The second delivery cannot leapfrog a delayed retry at the head.
    expect(await service.claimForSession(target.sessionId, target.bridgeToken, randomUUID())).toBeNull();
    await owner.patch('agentBusMessages', firstId, { nextAttemptAt: '1970-01-01T00:00:00.000Z' });
    const claimB = randomUUID();
    expect(await service.claimForSession(target.sessionId, target.bridgeToken, claimB))
      .toMatchObject({ message_id: firstId, attempts: 2 });
    await service.acknowledgeSessionDelivery(target.sessionId, target.bridgeToken, firstId, {
      claimId: claimB, outcome: 'completed',
    });
    expect(await service.claimForSession(target.sessionId, target.bridgeToken, randomUUID()))
      .toMatchObject({ message_id: secondId, content: 'second' });
  });

  it('does not hold a returning live session behind backoff another delivery path accrued', async () => {
    // Feedback 93b054f5 (2026-10-14): the relay retried f45d9bf2 eleven times with
    // native_session_busy; attempt 11 set next_attempt_at 900s out. The restarted
    // session was ready but could not claim it, and FIFO held every later message.
    const source = await register('codex', 'backoff-source');
    const target = await register('claude', 'backoff-target');
    const head = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: target.address, content: 'relay-retried', clientMessageId: randomUUID(),
    });
    const later = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: target.address, content: 'queued-behind', clientMessageId: randomUUID(),
    });
    const headId = String((head.message as Record<string, unknown>).id);
    const laterId = String((later.message as Record<string, unknown>).id);
    await owner.patch('agentBusMessages', headId, {
      attempts: 11, nextAttemptAt: '2999-01-01T00:00:00.000Z', deliverySessionId: null, lastErrorCode: 'native_session_busy',
    });
    const claim = randomUUID();
    expect(await service.claimForSession(target.sessionId, target.bridgeToken, claim))
      .toMatchObject({ message_id: headId, attempts: 12 });
    await service.acknowledgeSessionDelivery(target.sessionId, target.bridgeToken, headId, { claimId: claim, outcome: 'completed' });
    expect(await service.claimForSession(target.sessionId, target.bridgeToken, randomUUID()))
      .toMatchObject({ message_id: laterId, content: 'queued-behind' });
  });

  it('does not let sixty-four blocked later rows starve another target', async () => {
    const source = await register('codex', 'starvation-source');
    const blockedTarget = await register('claude', 'starvation-blocked');
    const eligibleTarget = await register('claude', 'starvation-eligible');
    const head = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: blockedTarget.address, content: 'blocked-head', clientMessageId: randomUUID(),
    });
    const headMessage = head.message as Record<string, unknown>;
    await owner.patch('agentBusMessages', String(headMessage.id), { nextAttemptAt: '2999-01-01T00:00:00.000Z' });
    for (let index = 0; index < 64; index += 1) {
      await service.sendMessage(source.sessionId, source.bridgeToken, {
        to: blockedTarget.address,
        conversationId: String(headMessage.conversation_id),
        content: `blocked-later-${index}`,
        clientMessageId: randomUUID(),
      });
    }
    const eligible = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: eligibleTarget.address, content: 'claim-me', clientMessageId: randomUUID(),
    });
    expect(await service.claimForSession(eligibleTarget.sessionId, eligibleTarget.bridgeToken, randomUUID())).toMatchObject({
      message_id: String((eligible.message as Record<string, unknown>).id),
      content: 'claim-me',
    });
  });

  it.each(ENGINES)('isolates a fresh %s conversation from a dormant mailbox in the same directory', async engine => {
    const source = await register('codex', 'fresh-source');
    const identity = { username: 'stable-user', cwd: '/tmp/stable-work' };
    const first = await register(engine, 'stable', identity);
    const sent = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: first.address, content: 'obsolete project instructions', clientMessageId: randomUUID(),
    });
    await service.finishSession(first.sessionId, first.bridgeToken, 'completed');
    const second = await register(engine, 'stable-next', identity);
    expect(second.addressId).not.toBe(first.addressId);
    expect(second.bindingGeneration).toBe(1);
    expect(await service.claimForSession(second.sessionId, second.bridgeToken, randomUUID())).toBeNull();
    const [message] = await db.select().from(agentBusMessages).where(eq(agentBusMessages.id, String((sent.message as Record<string, unknown>).id)));
    expect(message).toMatchObject({ targetAddressId: first.addressId, status: 'queued', attempts: 0 });
  });

  it.each(ENGINES)('rebinds %s picker resumes only after learning the exact native identity', async engine => {
    const source = await register('codex', 'picker-source');
    const identity = { username: 'picker-user', cwd: '/tmp/picker-work' };
    const upstreamSessionId = randomUUID();
    const first = await register(engine, 'picker-first', { ...identity, upstreamSessionId });
    const sent = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: first.address, content: 'belongs to resumed transcript', clientMessageId: randomUUID(),
    });
    await service.finishSession(first.sessionId, first.bridgeToken, 'completed');
    const resumed = await register(engine, 'picker-resume', identity);
    expect(resumed.addressId).not.toBe(first.addressId);
    const receiver = owner.connect(new AgentReceiverService(owner.db, env, testKeyring()));
    const generation = randomUUID();
    await receiver.register(resumed.sessionId, resumed.bridgeToken, {
      generation, protocol: RECEIVER_PROTOCOLS[engine], native_session_id: upstreamSessionId,
    });
    const [session] = await db.select().from(agentSessions).where(eq(agentSessions.id, resumed.sessionId));
    expect(session).toMatchObject({ agentBusAddressId: first.addressId, bindingGeneration: first.bindingGeneration + 1 });
    expect((await receiver.claim(resumed.sessionId, resumed.bridgeToken, generation, 'peer', randomUUID())).delivery)
      .toMatchObject({ message_id: String((sent.message as Record<string, unknown>).id) });
  });

  it.each(ENGINES)('isolates a new native %s conversation inside an existing wrapper', async engine => {
    const source = await register('codex', 'clear-source');
    const first = await register(engine, 'clear-first');
    const receiver = owner.connect(new AgentReceiverService(owner.db, env, testKeyring()));
    const generation = randomUUID();
    await receiver.register(first.sessionId, first.bridgeToken, {
      generation, protocol: RECEIVER_PROTOCOLS[engine], native_session_id: randomUUID(),
    });
    await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: first.address, content: 'old conversation only', clientMessageId: randomUUID(),
    });
    await receiver.update(first.sessionId, first.bridgeToken, generation, 'stop', {});
    const nextGeneration = randomUUID();
    await receiver.register(first.sessionId, first.bridgeToken, {
      generation: nextGeneration, protocol: RECEIVER_PROTOCOLS[engine], native_session_id: randomUUID(),
    });
    const [session] = await db.select().from(agentSessions).where(eq(agentSessions.id, first.sessionId));
    expect(session!.agentBusAddressId).not.toBe(first.addressId);
    expect((await receiver.claim(first.sessionId, first.bridgeToken, nextGeneration, 'peer', randomUUID())).delivery).toBeNull();
    const [old] = await db.select().from(agentBusAddresses).where(eq(agentBusAddresses.id, first.addressId));
    expect(old).toMatchObject({ currentSessionId: null, receiveHeartbeatAt: null });
  });

  it.each(ENGINES)('also isolates native identity changes through the %s heartbeat API', async engine => {
    const first = await register(engine, 'heartbeat-identity', { upstreamSessionId: randomUUID() });
    const source = await register('codex', 'heartbeat-source');
    await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: first.address, content: 'old heartbeat mailbox', clientMessageId: randomUUID(),
    });
    const nativeId = randomUUID();
    const result = await service.heartbeatSession(first.sessionId, first.bridgeToken, { upstreamSessionId: nativeId });
    expect((result!.address as Record<string, unknown>).id).not.toBe(first.addressId);
    expect(await service.claimForSession(first.sessionId, first.bridgeToken, randomUUID())).toBeNull();
  });

  it('refuses two simultaneous wrapper bindings for the same native transcript', async () => {
    const identity = { username: 'busy-user', cwd: '/tmp/busy-native', upstreamSessionId: randomUUID() };
    await register('codex', 'busy-first', identity);
    await expect(register('codex', 'busy-second', identity)).rejects.toMatchObject({ code: 'agent_messaging_address_busy' });
  });

  it('does not let a disabled address rebind until an administrator re-enables it', async () => {
    const identity = await register('codex', 'disabled-rebind');
    await service.setAddressEnabled(identity.addressId, false);
    await expect(service.registerSession(host, {
      engine: identity.engine,
      username: identity.username,
      cwd: identity.cwd,
      invocationKind: 'interactive',
      sessionId: identity.sessionId,
      bridgeToken: identity.bridgeToken,
      adapterProtocol: 'test-live-v1',
    })).rejects.toMatchObject({ code: 'agent_messaging_binding_stale' });
    await expect(service.listAddresses(identity.sessionId, identity.bridgeToken)).rejects.toMatchObject({
      code: 'agent_messaging_address_not_found',
    });

    await service.setAddressEnabled(identity.addressId, true);
    const rebound = await service.registerSession(host, {
      engine: identity.engine,
      username: identity.username,
      cwd: identity.cwd,
      invocationKind: 'interactive',
      sessionId: identity.sessionId,
      bridgeToken: identity.bridgeToken,
      requestedAddress: identity.address,
      adapterProtocol: 'test-live-v1',
    });
    expect(rebound.address).toMatchObject({ id: identity.addressId, address: identity.address });

    // The process kept running, so it receives again without a relaunch.
    const source = await register('claude', 'disabled-rebind-source');
    const sent = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: identity.address, content: 'welcome back', clientMessageId: randomUUID(),
    });
    expect(await service.claimForSession(identity.sessionId, identity.bridgeToken, randomUUID()))
      .toMatchObject({ message_id: (sent.message as Record<string, unknown>).id });
  });

  it.each(ENGINES)('reclaims an abandoned %s wrapper binding only for its exact native transcript', async engine => {
    const upstreamSessionId = randomUUID();
    const source = await register('codex', 'reap-source');
    const target = await register(engine, 'reap-target', {
      username: 'reap-user', cwd: '/tmp/reap-work', upstreamSessionId,
    });
    const sent = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: target.address, content: 'survive wrapper crash', clientMessageId: randomUUID(),
    });
    const restart = { username: 'reap-user', cwd: '/tmp/reap-work', upstreamSessionId };
    // A connected holder, and one that only just dropped its connection, keep the address.
    await expect(register(engine, 'reap-restarted', restart)).rejects.toMatchObject({ code: 'agent_messaging_address_busy' });
    owner.detach(target.sessionId);
    await expect(register(engine, 'reap-restarted', restart)).rejects.toMatchObject({ code: 'agent_messaging_address_busy' });
    owner.advance(HOLDER_TAKEOVER_GRACE_MS + 1000);
    const other = await register(engine, 'reap-other', { ...restart, upstreamSessionId: randomUUID() });
    expect(other.addressId).not.toBe(target.addressId);
    const restarted = await register(engine, 'reap-restarted', restart);
    expect(restarted.addressId).toBe(target.addressId);
    const claimId = randomUUID();
    expect(await service.claimForSession(restarted.sessionId, restarted.bridgeToken, claimId)).toMatchObject({
      message_id: String((sent.message as Record<string, unknown>).id),
      content: 'survive wrapper crash',
    });
  });

  it('makes the final retry-to-dead acknowledgement idempotent after a lost response', async () => {
    const source = await register('codex', 'dead-source');
    const target = await register('claude', 'dead-target');
    const sent = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: target.address, content: 'fail permanently', clientMessageId: randomUUID(),
    });
    const messageId = String((sent.message as Record<string, unknown>).id);
    const claimId = randomUUID();
    await service.claimForSession(target.sessionId, target.bridgeToken, claimId);
    await owner.patch('agentBusMessages', messageId, { attempts: 12 });
    const first = await service.acknowledgeSessionDelivery(target.sessionId, target.bridgeToken, messageId, {
      claimId, outcome: 'retry', errorCode: 'permanent_test_failure',
    });
    expect(first.message).toMatchObject({ status: 'dead' });
    const repeated = await service.acknowledgeSessionDelivery(target.sessionId, target.bridgeToken, messageId, {
      claimId, outcome: 'retry', errorCode: 'permanent_test_failure',
    });
    expect(repeated.message).toMatchObject({ status: 'dead' });
  });

  it('names agent_request when a task_result answers a plain message', async () => {
    const source = await register('codex', 'plain-source');
    const target = await register('codex', 'plain-target');
    const sent = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: target.address, content: 'not work', clientMessageId: randomUUID(),
    });
    const messageId = String((sent.message as Record<string, unknown>).id);
    const claimId = randomUUID();
    await service.claimForSession(target.sessionId, target.bridgeToken, claimId);
    await expect(service.replyMessage(target.sessionId, target.bridgeToken, messageId, {
      content: 'done', clientMessageId: randomUUID(), claimId,
      taskResult: { status: 'succeeded', summary: 'ok' },
    } as never)).rejects.toMatchObject({
      code: 'validation_failed', message: expect.stringContaining('agent_request'),
    });
  });

  it.each(ENGINES)('requires an accepted claim before a %s work reply', async engine => {
    const source = await register('codex', 'unclaimed-source');
    const target = await register(engine, 'unclaimed-target');
    const sent = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: target.address, content: 'work needs acceptance', clientMessageId: randomUUID(), kind: 'request',
    });
    const messageId = String((sent.message as Record<string, unknown>).id);
    const reply = { content: 'done', clientMessageId: randomUUID() };
    await expect(service.replyMessage(target.sessionId, target.bridgeToken, messageId, reply))
      .rejects.toMatchObject({ code: 'agent_task_result_not_accepted' });
    const claimId = randomUUID();
    await service.claimForSession(target.sessionId, target.bridgeToken, claimId);
    await expect(service.replyMessage(target.sessionId, target.bridgeToken, messageId, { ...reply, claimId }))
      .rejects.toMatchObject({ code: 'agent_task_result_not_accepted' });
    await service.acknowledgeSessionDelivery(target.sessionId, target.bridgeToken, messageId, { claimId, outcome: 'accepted' });
    // Legacy receipts store the effective class. Recreate one via inheritance, then replay its persisted fields.
    await owner.patch('agentBusMessages', messageId, { deliveryClass: 'coordination' });
    await expect(service.replyMessage(target.sessionId, target.bridgeToken, messageId, { ...reply, claimId }))
      .resolves.toMatchObject({ created: true });
    await expect(service.replyMessage(target.sessionId, target.bridgeToken, messageId, {
      ...reply, claimId, queue: { delivery_class: 'coordination' },
    })).resolves.toMatchObject({ created: false });
    expect((await db.select().from(agentBusMessages).where(eq(agentBusMessages.id, messageId)))[0])
      .toMatchObject({ status: 'completed', taskResultStatus: 'unknown' });
  });

  // Feedback bad0e24b / 19c4817d (2026-10-16): a progress-only reply finished
  // accepted work as unknown and the real result was then rejected.
  it.each(ENGINES)('keeps %s work held across progress replies until its result', async engine => {
    const source = await register('codex', 'progress-source');
    const target = await register(engine, 'progress-target');
    const sent = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: target.address, content: 'deploy it', clientMessageId: randomUUID(), kind: 'request',
    });
    const messageId = String((sent.message as Record<string, unknown>).id);
    const claimId = randomUUID();
    await service.claimForSession(target.sessionId, target.bridgeToken, claimId);
    await service.acknowledgeSessionDelivery(target.sessionId, target.bridgeToken, messageId, { claimId, outcome: 'accepted' });
    const question = { claimId, clientMessageId: randomUUID(), content: 'Which target?', queue: { delivery_class: 'coordination' as const } };
    await expect(service.replyMessage(target.sessionId, target.bridgeToken, messageId, { ...question, claimId: randomUUID() }))
      .rejects.toMatchObject({ code: 'agent_messaging_lease_lost' });
    await expect(service.replyMessage(target.sessionId, target.bridgeToken, messageId, question))
      .rejects.toMatchObject({ status: 422, message: expect.stringMatching(/agent_send.*task_result/) });
    const conversationId = String((sent.message as Record<string, unknown>).conversation_id);
    await expect(service.sendMessage(target.sessionId, target.bridgeToken, {
      to: source.address, content: question.content, queue: question.queue, clientMessageId: randomUUID(), conversationId,
    })).resolves.toMatchObject({ created: true, message: { conversation_id: conversationId, delivery_class: 'coordination', kind: 'message' } });
    for (const content of ['accepted, deploying', 'half done']) {
      await expect(service.replyMessage(target.sessionId, target.bridgeToken, messageId, {
        content, clientMessageId: randomUUID(), claimId, queue: { delivery_class: 'progress' },
      })).resolves.toMatchObject({ created: true });
    }
    expect((await db.select().from(agentBusMessages).where(eq(agentBusMessages.id, messageId)))[0])
      .toMatchObject({ status: 'accepted', taskResultStatus: null, completedAt: null });
    await service.acknowledgeSessionDelivery(target.sessionId, target.bridgeToken, messageId, {
      claimId, outcome: 'completed', taskResult: { status: 'succeeded', summary: 'deployed and verified' },
    });
    expect((await db.select().from(agentBusMessages).where(eq(agentBusMessages.id, messageId)))[0])
      .toMatchObject({ status: 'completed', taskResultStatus: 'succeeded' });
    const replies = await db.select().from(agentBusMessages).where(eq(agentBusMessages.replyToMessageId, messageId));
    expect(replies.map(r => r.deliveryClass).sort()).toEqual(['coordination', 'progress', 'progress']);
    await expect(service.replyMessage(target.sessionId, target.bridgeToken, messageId, {
      content: 'late', clientMessageId: randomUUID(), claimId, queue: { delivery_class: 'progress' },
    })).rejects.toMatchObject({ code: 'agent_task_result_not_accepted' });
  });

  it.each(ENGINES)('fences lost and superseded informational reply claims for %s', async engine => {
    const source = await register('codex', 'info-source');
    const target = await register(engine, 'info-target');
    const sent = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: target.address, content: 'information', clientMessageId: randomUUID(),
    });
    const id = String((sent.message as Record<string, unknown>).id);
    const claimId = randomUUID();
    await service.claimForSession(target.sessionId, target.bridgeToken, claimId);
    // The connection held the claim; once it is gone for good the message is offered again.
    await owner.loseHolder(target.sessionId);
    expect((await db.select().from(agentBusMessages).where(eq(agentBusMessages.id, id)))[0])
      .toMatchObject({ status: 'queued', claimId: null, lastErrorCode: 'session_holder_lost' });
    await owner.attachSession(target.sessionId);
    const reply = { claimId, content: 'reply', clientMessageId: randomUUID(), queue: { delivery_class: 'coordination' as const } };
    await expect(service.replyMessage(target.sessionId, target.bridgeToken, id, { content: reply.content, clientMessageId: reply.clientMessageId }))
      .rejects.toMatchObject({ code: 'agent_messaging_lease_lost' });
    await expect(service.replyMessage(target.sessionId, target.bridgeToken, id, reply))
      .rejects.toMatchObject({ code: 'agent_messaging_lease_lost' });
    const successor = randomUUID();
    await service.claimForSession(target.sessionId, target.bridgeToken, successor);
    await expect(service.replyMessage(target.sessionId, target.bridgeToken, id, reply))
      .rejects.toMatchObject({ code: 'agent_messaging_lease_lost' });
    await expect(service.replyMessage(target.sessionId, target.bridgeToken, id, { ...reply, claimId: successor }))
      .resolves.toMatchObject({ created: true });
    expect((await db.select().from(agentBusMessages).where(eq(agentBusMessages.id, id)))[0])
      .toMatchObject({ status: 'completed', claimId: successor });
    await expect(service.replyMessage(target.sessionId, target.bridgeToken, id, { ...reply, claimId: successor }))
      .resolves.toMatchObject({ created: false });
    await service.setAddressEnabled(source.addressId, false);
    await expect(service.replyMessage(target.sessionId, target.bridgeToken, id, { ...reply, claimId: successor }))
      .resolves.toMatchObject({ created: false });
  });

  it('fences relay informational replies and rejects changed receipt replays', async () => {
    const source = await register('codex', 'relay-info-source');
    const target = await register('grok', 'relay-info-target', { upstreamSessionId: randomUUID() });
    await service.finishSession(target.sessionId, target.bridgeToken, 'completed');
    const relay = await service.registerRelay(host, {
      username: target.username, instanceId: randomUUID(), wrapperVersion: 'test', capabilities: { execution_contract_version: 2 },
    });
    const relayId = String(relay.relay_id), token = String(relay.relay_token);
    const sent = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: target.address, content: 'information', clientMessageId: randomUUID(),
    });
    const id = String((sent.message as Record<string, unknown>).id), claimId = randomUUID();
    expect(await service.claimForRelay(relayId, token, claimId)).toMatchObject({ message_id: id });
    await service.acknowledgeRelayDelivery(relayId, token, id, { claimId, outcome: 'accepted' });
    const reply = { claimId, content: 'original', clientMessageId: randomUUID() };
    await expect(service.replyFromRelayDelivery(relayId, token, id, { ...reply, claimId: randomUUID() }))
      .rejects.toMatchObject({ code: 'agent_messaging_lease_lost' });
    await expect(service.replyFromRelayDelivery(relayId, token, id, reply)).resolves.toMatchObject({ created: true });
    expect((await db.select().from(agentBusMessages).where(eq(agentBusMessages.id, id)))[0])
      .toMatchObject({ status: 'completed' });
    await expect(service.replyFromRelayDelivery(relayId, token, id, reply)).resolves.toMatchObject({ created: false });
    await expect(service.replyFromRelayDelivery(relayId, token, id, { ...reply, content: 'changed' }))
      .rejects.toMatchObject({ code: 'agent_messaging_idempotency_conflict' });
    await service.setAddressEnabled(source.addressId, false);
    await expect(service.replyFromRelayDelivery(relayId, token, id, reply)).resolves.toMatchObject({ created: false });
  });

  it('refuses a reply from a relay whose replacement took over', async () => {
    const source = await register('codex', 'relay-lost-source');
    const target = await register('grok', 'relay-lost-target', { upstreamSessionId: randomUUID() });
    await service.finishSession(target.sessionId, target.bridgeToken, 'completed');
    const start = async () => {
      const relay = await service.registerRelay(host, {
        username: target.username, instanceId: randomUUID(), wrapperVersion: 'test', capabilities: { execution_contract_version: 2 },
      });
      return [String(relay.relay_id), String(relay.relay_token)] as const;
    };
    const [relayId, token] = await start();
    const sent = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: target.address, content: 'information', clientMessageId: randomUUID(),
    });
    const id = String((sent.message as Record<string, unknown>).id), claimId = randomUUID();
    expect(await service.claimForRelay(relayId, token, claimId)).toMatchObject({ message_id: id });
    await owner.loseHolder(relayId);
    const [successorId, successorToken] = await start();
    const reply = { claimId, content: 'too late', clientMessageId: randomUUID() };
    await expect(service.replyFromRelayDelivery(successorId, successorToken, id, reply))
      .rejects.toMatchObject({ code: 'agent_messaging_lease_lost' });
    const successorClaim = randomUUID();
    expect(await service.claimForRelay(successorId, successorToken, successorClaim)).toMatchObject({ message_id: id, attempts: 2 });
    await service.acknowledgeRelayDelivery(successorId, successorToken, id, { claimId: successorClaim, outcome: 'accepted' });
    await expect(service.replyFromRelayDelivery(successorId, successorToken, id, reply))
      .rejects.toMatchObject({ code: 'agent_messaging_lease_lost' });
    await expect(service.replyFromRelayDelivery(successorId, successorToken, id, { ...reply, claimId: successorClaim }))
      .resolves.toMatchObject({ created: true });
  });

  it.each(ENGINES)('does not start a replacement %s agent for old informational mail without a transcript', async engine => {
    const source = await register('codex', 'orphan-source');
    const target = await register(engine, 'orphan-target');
    const sent = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: target.address, content: 'obsolete instruction', clientMessageId: randomUUID(),
    });
    await service.finishSession(target.sessionId, target.bridgeToken, 'completed');
    const relay = await service.registerRelay(host, {
      username: target.username, instanceId: randomUUID(), wrapperVersion: 'test',
      capabilities: { execution_contract_version: 2 },
    });
    expect(await service.claimForRelay(String(relay.relay_id), String(relay.relay_token), randomUUID())).toBeNull();
    const [message] = await db.select().from(agentBusMessages).where(eq(agentBusMessages.id, String((sent.message as Record<string, unknown>).id)));
    expect(message).toMatchObject({ status: 'dead', attempts: 0, lastErrorCode: 'native_transcript_missing' });
  });

  it('recovers a committed send receipt after its recipient is disabled without authorizing another send', async () => {
    const source = await register('codex', 'receipt-source');
    const target = await register('claude', 'receipt-target');
    const input = { to: target.address, content: 'stored once', clientMessageId: randomUUID() };
    const sent = await service.sendMessage(source.sessionId, source.bridgeToken, input);
    await service.setAddressEnabled(target.addressId, false);
    await expect(service.sendMessage(source.sessionId, source.bridgeToken, input))
      .resolves.toMatchObject({ created: false, message: { id: (sent.message as Record<string, unknown>).id, status: 'canceled' } });
    await expect(service.sendMessage(source.sessionId, source.bridgeToken, { ...input, clientMessageId: randomUUID() }))
      .rejects.toMatchObject({ code: 'agent_messaging_address_not_found' });
    await expect(service.sendMessage(source.sessionId, source.bridgeToken, { ...input, content: 'changed' }))
      .rejects.toMatchObject({ code: 'agent_messaging_idempotency_conflict' });
  });

  it('ends an expired claim at renewal and expires the message once its holder is gone', async () => {
    const source = await register('codex', 'renew-source');
    const target = await register('claude', 'renew-target');
    const sent = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: target.address, content: 'expires', clientMessageId: randomUUID(),
    });
    const id = String((sent.message as Record<string, unknown>).id), claimId = randomUUID();
    await service.claimForSession(target.sessionId, target.bridgeToken, claimId);
    await owner.patch('agentBusMessages', id, { expiresAt: '2000-01-01T00:00:00Z' });
    await expect(service.renewSessionDelivery(target.sessionId, target.bridgeToken, id, claimId))
      .rejects.toMatchObject({ code: 'agent_messaging_message_expired' });
    // Renewal only reads: the claim stays with its connection, but no longer blocks the address.
    const next = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: target.address, content: 'still delivered', clientMessageId: randomUUID(),
    });
    expect(await service.claimForSession(target.sessionId, target.bridgeToken, randomUUID()))
      .toMatchObject({ message_id: (next.message as Record<string, unknown>).id });
    await owner.loseHolder(target.sessionId);
    expect((await db.select().from(agentBusMessages).where(eq(agentBusMessages.id, id)))[0])
      .toMatchObject({ status: 'expired', leaseOwner: null, leaseUntil: null });
  });

  it.each([false, true])('leaves work queued when a one-shot reader asks for information only (legacy=%s)', async legacy => {
    const source = await register('codex', 'one-shot-source');
    const target = await register('grok', 'one-shot-target');
    const sent = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: target.address, content: 'do work', kind: 'request', clientMessageId: randomUUID(),
    });
    const id = String((sent.message as Record<string, unknown>).id);
    if (legacy) await owner.patch('agentBusMessages', id, { workKind: null, executionContractVersion: 1 });
    await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: target.address, content: 'later information', clientMessageId: randomUUID(),
    });
    expect(await service.claimForSession(target.sessionId, target.bridgeToken, randomUUID(), undefined, true)).toBeNull();
    expect((await db.select().from(agentBusMessages).where(eq(agentBusMessages.id, id)))[0])
      .toMatchObject({ status: 'queued', attempts: 0, lastErrorCode: null });
    expect(await service.claimForSession(target.sessionId, target.bridgeToken, randomUUID()))
      .toMatchObject({ message_id: id, work_kind: legacy ? null : 'request', attempts: 1 });
  });

  it('master-off cancels work and conversations, revokes relays, but leaves interactive sessions running', async () => {
    const source = await register('codex', 'switch-source');
    const target = await register('claude', 'switch-target');
    await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: target.address, content: 'cancel me', clientMessageId: randomUUID(),
    });
    await service.registerRelay(host, {
      username: target.username,
      instanceId: randomUUID(),
      wrapperVersion: 'test',
        capabilities: { execution_contract_version: 2 },
    });

    const result = await service.setEnabled(false);
    expect(result).toMatchObject({ enabled: false, canceled: 1, conversations: 1, relays: 1 });
    expect((await db.select().from(agentBusMessages))[0]).toMatchObject({ status: 'canceled' });
    expect((await db.select().from(agentBusConversations))[0]).toMatchObject({ status: 'canceled' });
    expect((await db.select().from(agentBusRelays))[0]).toMatchObject({ status: 'revoked', tokenHash: null });
    const sessions = await db.select().from(agentSessions).where(eq(agentSessions.hostId, host.id));
    expect(sessions).toHaveLength(2);
    expect(sessions.every((row) => row.endedAt === null)).toBe(true);
    await expect(service.listAddresses(source.sessionId, source.bridgeToken)).rejects.toMatchObject({
      code: 'agent_messaging_disabled',
    });
  });

  // The allowed window is a MySQL DATETIME written through drizzle's
  // toISOString mapping. These three run against real MySQL on purpose: a
  // client-side ISO string in the eligibility filter would compare the T/Z
  // form against a DATETIME and silently return the wrong host set, which no
  // in-memory fake can catch.
  it('keeps an insecure host eligible while its allowed window is open', async () => {
    const source = await register('codex', 'window-open-source');
    const target = await register('claude', 'window-open-target');
    await owner.patch('hosts', host.id, { secure: 0, insecureEnabledUntil: new Date(Date.now() + 10 * 60_000) });

    const listed = await service.listAddresses(source.sessionId, source.bridgeToken);
    expect((listed.addresses as Array<{ address: string }>).map((row) => row.address)).toContain(
      target.address,
    );
    const sent = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: target.address, content: 'insecure but inside the window', clientMessageId: randomUUID(),
    });
    expect(sent.message).toMatchObject({ status: 'queued' });
  });

  it('drops a peer from the online listing the moment its connection is gone', async () => {
    const source = await register('codex', 'presence-source');
    const target = await register('claude', 'presence-target');

    const onlineAddresses = async () => {
      const listed = await service.listAddresses(source.sessionId, source.bridgeToken, {
        includeOffline: false,
      });
      return (listed.addresses as Array<{ address: string }>).map((row) => row.address);
    };

    expect(await onlineAddresses()).toContain(target.address);

    // The crash. Nothing tells the server a wrapper died: `readiness` still
    // reads what registration wrote and `current_session_id` is still bound, so
    // every stored signal says this agent is fine. Only the connection knows.
    owner.detach(target.sessionId);

    // Before presence was derived this still listed as a reachable peer, and a
    // message to it queued for the full 24h TTL against nobody.
    expect(await onlineAddresses()).not.toContain(target.address);

    // The row stays discoverable unfiltered — it is history, not a lie — and
    // now carries the honest answer alongside the latched `readiness`.
    const all = await service.listAddresses(source.sessionId, source.bridgeToken);
    const row = (all.addresses as Array<Record<string, unknown>>).find(
      (r) => r['address'] === target.address,
    );
    expect(row?.['presence']).toBe('offline');
    expect(row?.['readiness']).toBe('ready');
  });

  it('denies an insecure host once its allowed window has closed, without canceling queued work', async () => {
    const source = await register('codex', 'window-closed-source');
    const target = await register('claude', 'window-closed-target');
    const sent = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: target.address, content: 'wait for the window', clientMessageId: randomUUID(),
    });
    await owner.patch('hosts', host.id, { secure: 0, insecureEnabledUntil: new Date(Date.now() - 60_000) });

    // A closed window fails loudly at the bridge credential rather than
    // silently returning nothing: the tools stay present, the call is denied.
    await expect(
      service.listAddresses(source.sessionId, source.bridgeToken),
    ).rejects.toMatchObject({ code: 'agent_messaging_insecure_window_closed' });
    await expect(
      service.sendMessage(source.sessionId, source.bridgeToken, {
        to: target.address, content: 'still closed', clientMessageId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: 'agent_messaging_insecure_window_closed' });

    // The queue survives a closed window; it is not an operational shutdown.
    expect((await db.select().from(agentBusMessages).where(
      eq(agentBusMessages.id, String((sent.message as Record<string, unknown>).id)),
    ))[0]).toMatchObject({ status: 'queued' });
    expect((await db.select().from(agentBusConversations))[0]).toMatchObject({ status: 'open' });
  });

  it('resumes delivery when the operator reopens the window', async () => {
    const source = await register('codex', 'window-reopen-source');
    const target = await register('claude', 'window-reopen-target');
    const sent = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: target.address, content: 'deliver after reopen', clientMessageId: randomUUID(),
    });
    const messageId = String((sent.message as Record<string, unknown>).id);
    await owner.patch('hosts', host.id, { secure: 0, insecureEnabledUntil: new Date(Date.now() - 60_000) });
    await expect(
      service.claimForSession(target.sessionId, target.bridgeToken, randomUUID()),
    ).rejects.toMatchObject({ code: 'agent_messaging_insecure_window_closed' });

    await owner.patch('hosts', host.id, { insecureEnabledUntil: new Date(Date.now() + 10 * 60_000) });
    const delivery = await service.claimForSession(target.sessionId, target.bridgeToken, randomUUID());
    expect(delivery).toMatchObject({ message_id: messageId });
  });

  // The relay is the lane that runs unattended, so a closed window has to stop
  // it at both the registration and the polling edge. Before the fleet switch
  // became the only switch an insecure host never started a relay at all; now
  // it does, and this is what keeps it from claiming outside its window.
  it('refuses relay registration and relay claims while the allowed window is closed', async () => {
    const target = await register('claude', 'relay-window-target');
    const source = await register('codex', 'relay-window-source');
    await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: target.address, content: 'not for a closed window', clientMessageId: randomUUID(),
    });
    const relay = await service.registerRelay(host, {
      username: target.username,
      instanceId: randomUUID(),
      wrapperVersion: 'test',
        capabilities: { execution_contract_version: 2 },
    });

    await owner.patch('hosts', host.id, { secure: 0, insecureEnabledUntil: new Date(Date.now() - 60_000) });
    const closed = (await db.select().from(hosts).where(eq(hosts.id, host.id)).limit(1))[0]!;

    await expect(
      service.claimForRelay(String(relay.relay_id), String(relay.relay_token), randomUUID()),
    ).rejects.toMatchObject({ code: 'agent_messaging_insecure_window_closed' });
    await expect(
      service.registerRelay(closed, {
        username: target.username,
        instanceId: randomUUID(),
        wrapperVersion: 'test',
        capabilities: { execution_contract_version: 2 },
      }),
    ).rejects.toMatchObject({ code: 'agent_messaging_insecure_window_closed' });

    // Reopening the window restores the relay lane without a redrive.
    await owner.patch('hosts', host.id, { insecureEnabledUntil: new Date(Date.now() + 10 * 60_000) });
    owner.detach(String(relay.relay_id));
    const reopened = (await db.select().from(hosts).where(eq(hosts.id, host.id)).limit(1))[0]!;
    const revived = await service.registerRelay(reopened, {
      username: target.username,
      instanceId: randomUUID(),
      wrapperVersion: 'test',
        capabilities: { execution_contract_version: 2 },
    });
    expect(revived).toMatchObject({ enabled: true });
  });

  it('atomically fences messaging when the admin registration path rotates a host key', async () => {
    const source = await register('codex', 'admin-rotate-source');
    const target = await register('claude', 'admin-rotate-target');
    const sent = await service.sendMessage(source.sessionId, source.bridgeToken, {
      to: target.address, content: 'do not survive key rotation', clientMessageId: randomUUID(),
    });
    await service.registerRelay(host, {
      username: target.username,
      instanceId: randomUUID(),
      wrapperVersion: 'test',
        capabilities: { execution_contract_version: 2 },
    });
    const management = new HostManagementService({
      db: owner.db,
      env,
      keyring: testKeyring(),
      events: makeAdminEventsWriter(owner.db),
    });

    const rotated = await management.register({
      fqdn: HOST_FQDN,
      secure: true,
      engines: ['codex', 'claude'],
    });
    host = (await db.select().from(hosts).where(eq(hosts.id, rotated.host.id)))[0]!;

    expect((await db.select().from(agentBusMessages).where(
      eq(agentBusMessages.id, String((sent.message as Record<string, unknown>).id)),
    ))[0]).toMatchObject({ status: 'canceled' });
    expect((await db.select().from(agentBusConversations))[0]).toMatchObject({ status: 'canceled' });
    expect((await db.select().from(agentBusRelays))[0]).toMatchObject({ status: 'revoked', tokenHash: null });
    const addresses = await db.select().from(agentBusAddresses).where(eq(agentBusAddresses.hostId, host.id));
    expect(addresses).toHaveLength(2);
    for (const address of addresses) expect(address).toMatchObject({ readiness: 'disabled', currentSessionId: null });
  });

  describe('a session that never received an address', () => {
    // Every session registered while the fleet switch was off is in this
    // state the moment the switch is turned on. Its liveness heartbeat is
    // shared with Agent Portal, so raising here silently killed the portal
    // for the whole life of the session.
    async function unboundSession(): Promise<AgentIdentity> {
      const agent = await register('codex', 'unbound');
      await exec(`UPDATE agent_sessions SET agent_bus_address_id = NULL WHERE id = '${agent.sessionId}'`);
      await owner.sync();
      return agent;
    }

    it('reports no messaging rather than failing the shared heartbeat', async () => {
      const agent = await unboundSession();

      await expect(
        service.heartbeatSession(agent.sessionId, agent.bridgeToken, {
          status: 'active',
          skipIfUnbound: true,
        }),
      ).resolves.toBeNull();
    });

    it('still refuses an explicit bind, which cannot be satisfied', async () => {
      const agent = await unboundSession();

      await expect(
        service.heartbeatSession(agent.sessionId, agent.bridgeToken, { receiveCapable: true }),
      ).rejects.toMatchObject({ code: 'agent_messaging_address_missing' });
    });

    it('keeps heartbeating a bound session normally', async () => {
      const agent = await register('codex', 'bound');

      const result = await service.heartbeatSession(agent.sessionId, agent.bridgeToken, {
        status: 'active',
        skipIfUnbound: true,
      });

      expect(result).toMatchObject({ enabled: true });
      expect((result!.address as Record<string, unknown>).address).toBe(agent.address);
    });
  });
});

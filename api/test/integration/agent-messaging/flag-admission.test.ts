import { randomBytes, randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { agentBusMessages, agentNameLeases, agentNamePool, agentSessions, hosts } from '../../../src/db/schema.js';
import { runMigrations } from '../../../src/db/migrator.js';
import { AgentMessagingService, AGENT_MESSAGING_ENABLED_KEY } from '../../../src/services/agent-messaging.js';
import { maintainOwnedMessaging } from '../../../src/services/agent-messaging/owned-maintenance.js';
import { pollOwnedControl } from '../../../src/control-plane/streams/native-control.js';
import { StreamAuthorization } from '../../../src/control-plane/streams/authorization.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { getTestDb, type TestDb } from '../../helpers/test-db.js';
import { messagingOwner, type MessagingOwner } from '../../helpers/messaging-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import type { Engine } from '../../../src/util/engine.js';
import { markPersistentHost } from '../../helpers/persistent-host.js';

const handle = await getTestDb();
const prefix = 'ztest-flag-admission';
interface Identity {
  sessionId: string;
  token: string;
  address: string;
  id: string;
}

describe.skipIf(!handle)('messaging admission order against the owner and MySQL', { timeout: 20_000 }, () => {
  let db: TestDb;
  let pool: NonNullable<typeof handle>['pool'];
  let service: AgentMessagingService;
  let owner: MessagingOwner;
  let identities: Identity[];
  const hostIds: number[] = [];
  const exec = async (query: string) => db.execute(sql.raw(query));
  const events: string[] = [];
  const pending: Promise<unknown>[] = [];
  function track<T>(operation: Promise<T>): Promise<T> {
    pending.push(operation.catch(() => undefined));
    return operation;
  }
  let unsubscribe: () => void;

  async function cleanup() {
    if (!hostIds.length) return;
    const ids = hostIds.join(',');
    const addresses = `SELECT id FROM agent_bus_addresses WHERE host_id IN (${ids})`;
    await exec(`DELETE FROM agent_bus_publications WHERE sender_address_id IN (${addresses})`);
    await exec(`DELETE FROM agent_bus_subscriptions WHERE subscriber_address_id IN (${addresses})`);
    await exec(
      `DELETE FROM agent_bus_messages WHERE sender_address_id IN (${addresses}) OR target_address_id IN (${addresses})`,
    );
    await exec(
      `DELETE FROM agent_bus_conversations WHERE address_a_id IN (${addresses}) OR address_b_id IN (${addresses})`,
    );
    await exec(`DELETE FROM agent_bus_relays WHERE host_id IN (${ids})`);
    const sessionIds = (await db.select({ id: agentSessions.id }).from(agentSessions).where(inArray(agentSessions.hostId, hostIds))).map((session) => session.id);
    if (sessionIds.length) {
      await db.update(agentNamePool).set({ currentSessionId: null }).where(inArray(agentNamePool.currentSessionId, sessionIds));
      await db.delete(agentNameLeases).where(inArray(agentNameLeases.sessionId, sessionIds));
    }
    await exec(`DELETE FROM agent_sessions WHERE host_id IN (${ids})`);
    await exec(`DELETE FROM agent_bus_addresses WHERE host_id IN (${ids})`);
    await exec(`DELETE FROM logs WHERE host_id IN (${ids})`);
    await exec(`DELETE FROM hosts WHERE id IN (${ids})`);
    hostIds.length = 0;
  }

  beforeAll(async () => {
    db = handle!.db;
    pool = handle!.pool;
    await runMigrations(pool);
    unsubscribe = wsPublisher.subscribe((event) => events.push(event.type));
  });
  beforeEach(async () => {
    await exec(
      `INSERT INTO versions (name, version, updated_at) VALUES ('${AGENT_MESSAGING_ENABLED_KEY}', '1', '2026-10-13T00:00:00.000Z') ON DUPLICATE KEY UPDATE version='1'`,
    );
    identities = [];
    const created = [];
    for (let i = 0; i < 4; i++) {
      const fqdn = `${prefix}-${i}.example`;
      const now = new Date().toISOString();
      await exec(
        `INSERT INTO hosts (fqdn, api_key, status, secure, engines, created_at, updated_at) VALUES ('${fqdn}', '${randomBytes(32).toString('hex')}', 'active', 1, 'codex,claude,grok,kimi', '${now}', '${now}')`,
      );
      const [host] = await db.select().from(hosts).where(eq(hosts.fqdn, fqdn));
      await markPersistentHost(db, host!.id, `${prefix}-${i}`);
      hostIds.push(host!.id);
      created.push(host!);
    }
    owner = await messagingOwner(db);
    service = owner.connect(new AgentMessagingService(
      owner.db,
      { ...loadTestEnv(), AGENT_PORTAL_BRIDGE_TTL_SECONDS: 900 },
      testKeyring(),
    ));
    for (const [i, host] of created.entries()) {
      const sessionId = randomUUID();
      const token = randomBytes(32).toString('base64url');
      const engine: Engine = (['codex', 'claude', 'grok', 'kimi', 'codex'] as const)[i]!;
      const result = await service.registerSession(host, {
        engine,
        sessionId,
        upstreamSessionId: randomUUID(),
        bridgeToken: token,
        username: `${prefix}-${i}`,
        cwd: `/tmp/${prefix}/${i}`,
        invocationKind: 'interactive',
        adapterProtocol: 'test-live-v1',
        adapterCapabilities: { execution_contract_version: 2 },
      });
      const address = result.address as { address: string; id: string };
      identities.push({ sessionId, token, address: address.address, id: address.id });
    }
    events.length = 0;
  });
  afterEach(async () => {
    await Promise.all(pending.splice(0));
    owner.close();
    await cleanup();
  });
  afterAll(async () => {
    unsubscribe?.();
    await cleanup();
    await exec(`UPDATE versions SET version='0' WHERE name='${AGENT_MESSAGING_ENABLED_KEY}'`);
    await pool.end();
  });

  it('fixture cleanup releases its launch names and preserves another host assignment', async () => {
    // Exercise this suite's real producer cleanup, retaining one of its four
    // registered hosts as a foreign assignment outside the cleanup scope.
    const foreignHostId = hostIds.pop()!;
    const foreignSessionId = identities[3]!.sessionId;
    const ownSessionIds = identities.slice(0, 3).map((identity) => identity.sessionId);
    const allSessionIds = identities.map((identity) => identity.sessionId);
    try {
      const foreignLeases = await db.select().from(agentNameLeases).where(eq(agentNameLeases.sessionId, foreignSessionId));
      const foreignSlots = await db.select().from(agentNamePool).where(eq(agentNamePool.currentSessionId, foreignSessionId));
      expect(foreignLeases).toHaveLength(1);
      expect(foreignSlots).toHaveLength(1);
      expect(await db.select().from(agentNameLeases).where(inArray(agentNameLeases.sessionId, ownSessionIds))).toHaveLength(3);

      await cleanup();

      expect(await db.select().from(agentSessions).where(inArray(agentSessions.id, ownSessionIds))).toEqual([]);
      expect(await db.select().from(agentSessions).where(eq(agentSessions.id, foreignSessionId))).toHaveLength(1);
      expect(await db.select().from(agentNameLeases).where(eq(agentNameLeases.sessionId, foreignSessionId))).toEqual(foreignLeases);
      expect(await db.select().from(agentNamePool).where(eq(agentNamePool.currentSessionId, foreignSessionId))).toEqual(foreignSlots);
      expect.soft(await db.select().from(agentNameLeases).where(inArray(agentNameLeases.sessionId, ownSessionIds))).toEqual([]);
      expect.soft(await db.select().from(agentNamePool).where(inArray(agentNamePool.currentSessionId, ownSessionIds))).toEqual([]);
    } finally {
      // Keep the failing regression itself isolated. This teardown runs only
      // after the assertions against the producer cleanup above.
      hostIds.push(foreignHostId);
      await db.update(agentNamePool).set({ currentSessionId: null }).where(inArray(agentNamePool.currentSessionId, allSessionIds));
      await db.delete(agentNameLeases).where(inArray(agentNameLeases.sessionId, allSessionIds));
    }
  });

  function currentMessages() {
    return db
      .select()
      .from(agentBusMessages)
      .where(
        inArray(
          agentBusMessages.senderAddressId,
          identities.map((i) => i.id),
        ),
      );
  }

  function send(from: number, to: number, key = randomUUID()) {
    const actor = identities[from]!;
    return track(
      service.sendMessage(actor.sessionId, actor.token, {
        to: identities[to]!.address,
        content: 'one durable effect',
        clientMessageId: key,
      }),
    );
  }

  async function relayFor(index: number) {
    const identity = identities[index]!;
    await service.finishSession(identity.sessionId, identity.token, 'completed');
    const [host] = await db.select().from(hosts).where(eq(hosts.id, hostIds[index]!));
    const relay = await service.registerRelay(host!, {
      username: `${prefix}-${index}`,
      instanceId: randomUUID(),
      wrapperVersion: 'test',
      capabilities: { execution_contract_version: 2 },
    });
    return { id: String(relay.relay_id), token: String(relay.relay_token) };
  }

  it.each(['codex', 'claude', 'grok', 'kimi'] as const)(
    'empty %s relay poll answers without waiting for a running command',
    async (engine) => {
      const relay = await relayFor({ codex: 0, claude: 1, grok: 2, kimi: 3 }[engine]);
      const release = await owner.hold();
      try {
        expect(await service.claimForRelay(relay.id, relay.token, randomUUID())).toBeNull();
      } finally {
        await release();
      }
    },
  );

  it('idle relay preserves master-off rejection', async () => {
    const relay = await relayFor(1);
    await service.setEnabled(false);
    events.length = 0;
    await expect(service.claimForRelay(relay.id, relay.token, randomUUID())).rejects.toMatchObject({
      code: 'agent_messaging_disabled',
    });
    expect(await currentMessages()).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  it('queued relay work cannot acquire a lease once a disable is ahead of it', async () => {
    const relay = await relayFor(1);
    await send(0, 1);
    events.length = 0;
    const release = await owner.hold();
    const disabling = track(service.setEnabled(false));
    const claimed = expect(track(service.claimForRelay(relay.id, relay.token, randomUUID())))
      .rejects.toMatchObject({ code: 'agent_messaging_disabled' });
    await release();
    await disabling;
    await claimed;
    const rows = await currentMessages();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'canceled', attempts: 0, leaseOwner: null });
    expect(events).not.toContain('agent_messaging.message.changed');
  });

  it('concurrent relay polls and idempotent sends preserve one lease and replay its receipt', async () => {
    const relay = await relayFor(1);
    const key = randomUUID();
    const [sends, polls] = await Promise.all([
      Promise.all(Array.from({ length: 4 }, () => send(0, 1, key))),
      Promise.all(
        Array.from({ length: 4 }, () => service.claimForRelay(relay.id, relay.token, randomUUID())),
      ),
    ]);
    expect(sends.filter((r) => r.created)).toHaveLength(1);
    const deliveries = polls.filter((r) => r !== null);
    expect(deliveries.length).toBeLessThanOrEqual(1);
    const delivery = deliveries[0] ?? (await service.claimForRelay(relay.id, relay.token, randomUUID()));
    expect(delivery).not.toBeNull();
    if (!delivery) throw new Error('Committed message was not claimable');
    await expect(service.claimForRelay(relay.id, relay.token, delivery.claim_id)).resolves.toMatchObject({
      message_id: delivery.message_id,
      attempts: 1,
    });
    const rows = await currentMessages();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'leased', attempts: 1, claimId: delivery.claim_id });
    expect(events.filter((e) => e === 'agent_messaging.message.changed')).toHaveLength(1);
  });

  it.each(['queued', 'leased'] as const)(
    'expired %s work is never offered again and settles as expired',
    async (status) => {
      const relay = await relayFor(1);
      const sent = await send(0, 1);
      const message = sent.message as { id: string };
      if (status === 'leased') expect(await service.claimForRelay(relay.id, relay.token, randomUUID())).not.toBeNull();
      await owner.patch('agentBusMessages', message.id, { expiresAt: '2000-01-01T00:00:00.000Z' });
      expect(await service.claimForRelay(relay.id, relay.token, randomUUID())).toBeNull();
      // A lease settles once its holder is gone, queued mail at the next maintenance.
      if (status === 'leased') await owner.loseHolder(relay.id);
      else await maintainOwnedMessaging(owner.runtime);
      expect((await currentMessages())[0]).toMatchObject({
        status: 'expired',
        attempts: status === 'leased' ? 1 : 0,
        leaseOwner: null,
      });
    },
  );

  it.each(['queued', 'leased', 'accepted', 'batched'] as const)(
    'stale %s presence notices of an ended session are canceled, not delivered',
    async (status) => {
      const relay = await relayFor(1);
      const sent = await send(0, 1);
      const message = sent.message as { id: string };
      // Model a persisted notice for the ended launch. Regular finish normally
      // cancels notices immediately; maintenance must also repair stale persisted rows.
      await owner.patch('agentBusMessages', message.id, { status, kind: 'presence_notice', targetSessionId: identities[1]!.sessionId });
      expect(await service.claimForRelay(relay.id, relay.token, randomUUID())).toBeNull();
      await maintainOwnedMessaging(owner.runtime);
      expect((await currentMessages())[0]).toMatchObject({
        status: 'canceled',
        attempts: 0,
        leaseOwner: null,
        lastErrorCode: 'presence_notice_session_ended',
      });
    },
  );

  it('a lease lost with its relay is offered once more and fences the old delivery', async () => {
    const relay = await relayFor(1);
    await send(0, 1);
    const first = await service.claimForRelay(relay.id, relay.token, randomUUID());
    expect(first).not.toBeNull();
    if (!first) throw new Error('Initial delivery was not leased');
    await owner.loseHolder(relay.id);
    owner.attachRelay(relay.id);
    const second = await service.claimForRelay(relay.id, relay.token, randomUUID());
    expect(second).toMatchObject({ message_id: first.message_id, attempts: 2 });
    expect(second?.claim_id).not.toBe(first.claim_id);
    await expect(
      service.acknowledgeRelayDelivery(relay.id, relay.token, first.message_id, {
        claimId: first.claim_id,
        outcome: 'accepted',
      }),
    ).rejects.toMatchObject({ code: 'agent_messaging_lease_lost' });
    expect(await currentMessages()).toHaveLength(1);
    expect((await currentMessages())[0]).toMatchObject({
      status: 'leased',
      attempts: 2,
      claimId: second?.claim_id,
    });
  });

  it('accepted work is left alone and never automatically replayed', async () => {
    const relay = await relayFor(1);
    await send(0, 1);
    const delivery = await service.claimForRelay(relay.id, relay.token, randomUUID());
    if (!delivery) throw new Error('Initial delivery was not leased');
    await service.acknowledgeRelayDelivery(relay.id, relay.token, delivery.message_id, {
      claimId: delivery.claim_id,
      outcome: 'accepted',
      deliverySessionId: identities[1]!.sessionId,
    });
    expect(await service.claimForRelay(relay.id, relay.token, randomUUID())).toBeNull();
    expect((await currentMessages())[0]).toMatchObject({
      status: 'accepted',
      attempts: 1,
      claimId: delivery.claim_id,
    });
  });

  it('a disable behind an admitted send cancels its exactly-one message', async () => {
    const release = await owner.hold();
    const sent = send(0, 1);
    const off = track(service.setEnabled(false));
    await release();
    const [receipt] = await Promise.all([sent, off]);
    const message = receipt.message as { id: string };
    const rows = await db.select().from(agentBusMessages).where(eq(agentBusMessages.id, message.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('canceled');
    expect(events.filter((e) => e === 'agent_messaging.message.changed')).toHaveLength(1);
  });

  it.each(['codex', 'claude', 'grok', 'kimi'] as const)(
    'a disable ahead of a waiting %s send rejects it without message or publication',
    async (engine) => {
      const release = await owner.hold();
      const off = track(service.setEnabled(false));
      const sent = expect(send({ codex: 0, claude: 1, grok: 2, kimi: 3 }[engine], 3))
        .rejects.toMatchObject({ code: 'agent_messaging_disabled' });
      await release();
      await off;
      await sent;
      expect(await currentMessages()).toHaveLength(0);
      expect(events).not.toContain('agent_messaging.message.changed');
    },
  );

  it('a stale precheck cannot publish once a disable is ahead of it', async () => {
    const actor = identities[0]!;
    const follower = identities[1]!;
    await service.subscribe(follower.sessionId, follower.token, actor.address);
    events.length = 0;
    const release = await owner.hold();
    const off = track(service.setEnabled(false));
    const published = expect(track(service.publish(actor.sessionId, actor.token, {
      topic: actor.address,
      content: 'must not escape',
      clientMessageId: randomUUID(),
    }))).rejects.toMatchObject({ code: 'agent_messaging_disabled' });
    await release();
    await off;
    await published;
    const [rows] = await pool.query(
      'SELECT COUNT(*) AS n FROM agent_bus_publications WHERE sender_address_id=?',
      [actor.id],
    );
    expect(Number((rows as Array<{ n: number }>)[0]!.n)).toBe(0);
    expect(await currentMessages()).toHaveLength(0);
    expect(events).not.toContain('agent_messaging.message.changed');
  });

  it('publishes again as soon as messaging is enabled', async () => {
    const topic = 'agent:00000000-0000-4000-8000-000000000001';
    const publish = () => service.publishAdmin({ topic, content: 'enabled and admitted', clientMessageId: randomUUID() });
    await service.setEnabled(false);
    await expect(publish()).rejects.toMatchObject({ code: 'agent_messaging_disabled' });
    await service.setEnabled(true);
    expect(await publish()).toMatchObject({ created: true });
    await pool.query('DELETE FROM agent_bus_publications WHERE sender_address_id=?', [
      '00000000-0000-4000-8000-000000000001',
    ]);
  });

  it('keeps the portal stream and the native stop of a running session when messaging is switched off', async () => {
    const { sessionId, token } = identities[0]!;
    const instance = owner.snapshot().table('agentNativeControls').get(sessionId)!.instanceId;
    const generation = owner.snapshot().sessions.get(sessionId)!.bindingGeneration;
    const streams = new StreamAuthorization(owner.runtime, hostIds[0]!, (await db.select().from(hosts).where(eq(hosts.id, hostIds[0]!)))[0]!);
    const scope = { topic: 'session', session_id: sessionId, native_instance_id: instance } as const;
    await owner.setting('agent_portal_enabled', '1');
    try {
      await service.setEnabled(false);
      // The stream opened before ends with its generation; the next one is accepted at once.
      expect(() => streams.session({ ...scope, binding_generation: generation }, token)).toThrow('generation changed');
      expect(streams.session(scope, token).session.bindingGeneration).toBe(generation + 1);
      await expect(pollOwnedControl(owner.runtime, sessionId, instance)).resolves.toMatchObject({
        instance_id: instance, binding_generation: generation + 1,
      });
      // With messaging on again the detached address is a fence until the session registers.
      await service.setEnabled(true);
      expect(() => streams.session(scope, token)).toThrow('binding changed');
    } finally {
      await owner.setting('agent_portal_enabled', '0');
    }
  });

  it('answers a session on an inactive or expired host with its own terminal code, not with a peer code', async () => {
    const self = identities[0]!;
    const expired = { expiresAt: new Date(Date.now() - 1000).toISOString() };
    await owner.patch('hosts', hostIds[1]!, expired);
    await expect(send(0, 1)).rejects.not.toMatchObject({ code: 'agent_bridge_host_inactive' });
    for (const change of [expired, { status: 'disabled', expiresAt: null }]) {
      await owner.patch('hosts', hostIds[0]!, change);
      await expect(service.authenticateBridge(self.sessionId, self.token)).rejects.toMatchObject({
        code: 'agent_bridge_host_inactive', status: 403,
      });
    }
  });

  it('opposite-direction sends both complete', async () => {
    const results = await Promise.allSettled([send(0, 1), send(1, 0)]);
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await currentMessages()).toHaveLength(2);
    expect(events.filter((e) => e === 'agent_messaging.message.changed')).toHaveLength(2);
  });

  it('concurrent same-key publications create one receipt and one delivery', async () => {
    const actor = identities[0]!;
    const follower = identities[1]!;
    await service.subscribe(follower.sessionId, follower.token, actor.address);
    events.length = 0;
    const key = randomUUID();
    const receipts = await Promise.all(
      Array.from({ length: 4 }, () =>
        service.publish(actor.sessionId, actor.token, {
          topic: actor.address,
          content: 'one publication effect',
          clientMessageId: key,
        }),
      ),
    );
    expect(receipts.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(receipts.map((r) => r.publication_id)).size).toBe(1);
    expect(await currentMessages()).toHaveLength(1);
    expect(events.filter((e) => e === 'agent_messaging.message.changed')).toHaveLength(1);
    const [rows] = await pool.query(
      'SELECT COUNT(*) AS n FROM agent_bus_publications WHERE sender_address_id=? AND client_message_id=?',
      [actor.id, key],
    );
    expect(Number((rows as Array<{ n: number }>)[0]!.n)).toBe(1);
  });

  it('concurrent same-key sends persist and publish exactly once', async () => {
    const key = randomUUID();
    const receipts = await Promise.all(Array.from({ length: 8 }, () => send(0, 1, key)));
    expect(receipts.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(receipts.map((r) => (r.message as { id: string }).id)).size).toBe(1);
    expect(await currentMessages()).toHaveLength(1);
    expect(events.filter((e) => e === 'agent_messaging.message.changed')).toHaveLength(1);
  });
});

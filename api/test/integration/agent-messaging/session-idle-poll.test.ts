import { randomBytes, randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { eq, inArray, or } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { AgentMessagingService, AGENT_MESSAGING_ENABLED_KEY } from '../../../src/services/agent-messaging.js';
import { AgentPortalService } from '../../../src/services/agent-portal.js';
import { AgentReceiverService } from '../../../src/services/agent-receiver.js';
import { ENGINES, type Engine } from '../../../src/util/engine.js';
import { messagingOwner, type MessagingOwner } from '../../helpers/messaging-owner.js';
import { readDbConfig } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const config = readDbConfig();
const protocols = { codex: 'codex-queue-v1', claude: 'claude-channel-v1', grok: 'grok-acp-v1', kimi: 'kimi-hooks-v1' } as const;

describe.skipIf(!config)('session idle polls preserve admission on real MySQL', { timeout: 30_000 }, () => {
  const pool = mysql.createPool({ ...config, connectionLimit: 2 });
  const db = drizzle(pool, { schema, mode: 'default' });
  const env = loadTestEnv();
  let owner: MessagingOwner;
  let service: AgentMessagingService;
  let receiver: AgentReceiverService;
  let host: typeof schema.hosts.$inferSelect;
  const prior = new Map<string, string | undefined>();
  const flagNames = [AGENT_MESSAGING_ENABLED_KEY, 'agent_portal_enabled', ...ENGINES.map(e => `${e}_engine_disabled`)];

  async function flag(name: string, value: string) {
    await db.insert(schema.versions).values({ name, version: value, updatedAt: new Date().toISOString() }).onDuplicateKeyUpdate({ set: { version: value } });
  }
  beforeAll(async () => {
    for (const name of flagNames) prior.set(name, (await db.select().from(schema.versions).where(eq(schema.versions.name, name)))[0]?.version ?? undefined);
    const fqdn = `session-idle-${randomUUID()}.test`, now = new Date().toISOString();
    await db.insert(schema.hosts).values({ fqdn, apiKey: randomBytes(32).toString('hex'), status: 'active', secure: 1, engines: ENGINES.join(','), createdAt: now, updatedAt: now });
    host = (await db.select().from(schema.hosts).where(eq(schema.hosts.fqdn, fqdn)))[0]!;
  });
  beforeEach(async () => {
    await flag(AGENT_MESSAGING_ENABLED_KEY, '1');
    await flag('agent_portal_enabled', '0');
    for (const engine of ENGINES) await flag(`${engine}_engine_disabled`, '0');
    await db.update(schema.hosts).set({ status: 'active' }).where(eq(schema.hosts.id, host.id));
    owner = await messagingOwner(db);
    service = owner.connect(new AgentMessagingService(owner.db, env, testKeyring()));
    receiver = owner.connect(new AgentReceiverService(owner.db, env, testKeyring()));
  });
  afterEach(() => owner.close());
  afterAll(async () => {
    if (host) {
      const addresses = await db.select().from(schema.agentBusAddresses).where(eq(schema.agentBusAddresses.hostId, host.id));
      const ids = addresses.map(a => a.id);
      if (ids.length) {
        await db.delete(schema.agentBusMessages).where(or(inArray(schema.agentBusMessages.targetAddressId, ids), inArray(schema.agentBusMessages.senderAddressId, ids)));
        await db.delete(schema.agentBusConversations).where(or(inArray(schema.agentBusConversations.addressAId, ids), inArray(schema.agentBusConversations.addressBId, ids)));
      }
      await db.delete(schema.agentSessions).where(eq(schema.agentSessions.hostId, host.id));
      await db.delete(schema.agentBusAddresses).where(eq(schema.agentBusAddresses.hostId, host.id));
      await db.delete(schema.logs).where(eq(schema.logs.hostId, host.id));
      await db.delete(schema.hosts).where(eq(schema.hosts.id, host.id));
    }
    for (const [name, value] of prior) {
      if (value === undefined) await db.delete(schema.versions).where(eq(schema.versions.name, name));
      else await flag(name, value);
    }
    await pool.end();
  });

  async function peer(engine: Engine = 'codex') {
    const id = randomUUID(), token = randomBytes(32).toString('base64url'), generation = randomUUID(), native = randomUUID();
    const result = await service.registerSession(host, { engine, username: randomUUID(), cwd: '/tmp/session-idle', invocationKind: 'interactive', sessionId: id, bridgeToken: token, upstreamSessionId: native, adapterCapabilities: { execution_contract_version: 2 } });
    const address = result.address as { id: string; address: string };
    await receiver.register(id, token, { generation, protocol: protocols[engine], native_session_id: native });
    return { id, token, generation, native, address: address.address, addressId: address.id };
  }
  async function send(source: Awaited<ReturnType<typeof peer>>, target: Awaited<ReturnType<typeof peer>>) {
    return await service.sendMessage(source.id, source.token, { to: target.address, content: 'fixture', clientMessageId: randomUUID() }) as { message: { id: string } };
  }

  for (const engine of ENGINES) {
    for (const source of ['peer', 'portal'] as const) it(`${engine}/${source}: answers an empty receiver poll from memory`, async () => {
      if (source === 'portal') await owner.setting('agent_portal_enabled', '1');
      const target = await peer(engine);
      const spies = [vi.spyOn(pool, 'query'), vi.spyOn(pool, 'execute'), vi.spyOn(pool, 'getConnection')];
      // A running command does not hold back a poll that changes nothing.
      const release = await owner.hold();
      try {
        const polls = Array.from({ length: 6 }, () => receiver.claim(target.id, target.token, target.generation, source, randomUUID()));
        expect(await Promise.all(polls)).toEqual(Array(6).fill(source === 'peer' ? { delivery: null } : { message: null }));
        for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      } finally { await release(); for (const spy of spies) spy.mockRestore(); }
    });
    it(`${engine}: stale receiver generation still fails on an empty queue`, async () => {
      const target = await peer(engine);
      await expect(service.claimForSession(target.id, target.token, randomUUID(), randomUUID())).rejects.toMatchObject({ code: 'receiver_generation_changed' });
    });
  }

  it('an empty portal poll keeps the token, generation, connection and switch gates', async () => {
    await owner.setting('agent_portal_enabled', '1');
    const target = await peer();
    const poll = (token = target.token, generation = target.generation) => receiver.claim(target.id, token, generation, 'portal', randomUUID());
    expect(await poll()).toEqual({ message: null });
    await expect(poll('wrong')).rejects.toMatchObject({ code: 'agent_bridge_unauthorized' });
    await expect(poll(target.token, randomUUID())).rejects.toMatchObject({ code: 'receiver_expired' });
    owner.detach(target.id);
    await expect(poll()).rejects.toMatchObject({ code: 'receiver_expired' });
    await owner.attachSession(target.id);
    owner.attachReceiver(target.id);
    await owner.setting('agent_portal_enabled', '0');
    await expect(poll()).rejects.toMatchObject({ code: 'receiver_source_disabled' });
  });

  it('an empty poll keeps claim-ID, token, connection and disabled binding errors', async () => {
    const target = await peer();
    const claim = (token = target.token, claimId: string = randomUUID()) => service.claimForSession(target.id, token, claimId, target.generation);
    await expect(claim(target.token, 'invalid')).rejects.toMatchObject({ status: 422 });
    await expect(claim('wrong')).rejects.toMatchObject({ code: 'agent_bridge_unauthorized' });
    owner.detach(target.id);
    await expect(claim()).rejects.toMatchObject({ code: 'agent_messaging_lease_lost' });
    await owner.attachSession(target.id);
    owner.attachReceiver(target.id);
    expect(await claim()).toBeNull();
    await owner.patch('agentBusAddresses', target.addressId, { enabled: 0 });
    await expect(claim()).rejects.toMatchObject({ code: 'agent_messaging_address_not_found' });
  });

  it('keeps disabled fleet/host gates for empty polls', async () => {
    const target = await peer();
    const claim = () => service.claimForSession(target.id, target.token, randomUUID(), target.generation);
    await owner.setting(AGENT_MESSAGING_ENABLED_KEY, '0');
    await expect(claim()).rejects.toMatchObject({ code: 'agent_messaging_disabled' });
    await owner.setting(AGENT_MESSAGING_ENABLED_KEY, '1');
    await owner.setting('codex_engine_disabled', '1');
    await expect(claim()).rejects.toMatchObject({ code: 'engine_disabled' });
    await owner.setting('codex_engine_disabled', '0');
    await owner.patch('hosts', host.id, { status: 'disabled' });
    await expect(claim()).rejects.toMatchObject({ code: 'agent_bridge_host_inactive' });
  });

  for (const mutation of ['receiver', 'disable'] as const) {
    it(`does not deliver on an admission that a ${mutation} change ahead of it revoked`, async () => {
      const source = await peer(), target = await peer(), sent = await send(source, target);
      const release = await owner.hold();
      const change = mutation === 'receiver' ? receiver.retry(target.id) : service.setEnabled(false);
      const claimed = expect(service.claimForSession(target.id, target.token, randomUUID(), target.generation))
        .rejects.toMatchObject({ code: mutation === 'receiver' ? 'agent_messaging_lease_lost' : 'agent_messaging_disabled' });
      await release();
      await change;
      await claimed;
      expect((await db.select().from(schema.agentBusMessages).where(eq(schema.agentBusMessages.id, sent.message.id)))[0])
        .toMatchObject({ attempts: 0, leaseOwner: null });
    });
  }

  // Every one of these once took the session and host rows in an order of its own and deadlocked beside the others.
  it('completes claims, heartbeats, sends, receiver registrations and activity reports side by side', async () => {
    const source = await peer(), target = await peer(), sent = await send(source, target);
    const portal = new AgentPortalService(owner.db, env, testKeyring());
    await owner.setting('agent_portal_enabled', '1');
    const results = await Promise.allSettled([
      service.claimForSession(target.id, target.token, randomUUID(), target.generation),
      portal.heartbeatAgent(target.id, target.token, {}),
      service.heartbeatSession(target.id, target.token, {}),
      service.self(target.id, target.token),
      send(target, source),
      receiver.register(source.id, source.token, { generation: source.generation, protocol: protocols.codex, native_session_id: source.native }),
    ]);
    expect(results.map((result) => result.status)).toEqual(Array(6).fill('fulfilled'));
    expect(results[0]).toMatchObject({ value: { message_id: sent.message.id } });
  });
});

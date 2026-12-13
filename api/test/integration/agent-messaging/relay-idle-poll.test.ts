import { randomBytes, randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { eq, inArray, or } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { AGENT_MESSAGING_ENABLED_KEY, AgentMessagingService } from '../../../src/services/agent-messaging.js';
import { maintainOwnedMessaging } from '../../../src/services/agent-messaging/owned-maintenance.js';
import { prepareOwnedPresentations } from '../../../src/services/agent-messaging/owned-presentations.js';
import { ENGINES } from '../../../src/util/engine.js';
import { readDbConfig } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { relayLongPoll, relayLongPollConfig } from '../../../src/http/relay-long-poll.js';
import { AGENT_MESSAGING_MAX_DELIVERY_ATTEMPTS } from '../../../src/services/agent-messaging/constants.js';
import { messagingOwner, type MessagingOwner } from '../../helpers/messaging-owner.js';
import { markPersistentHost } from '../../helpers/persistent-host.js';
import { sha256Hex } from '../../../src/security/hash.js';

// Relays poll far more often than mail arrives. These tests pin what an idle poll may answer from the owner's memory, and
// what it must never call idle.
const config = readDbConfig();

describe.skipIf(!config)(
  'relay claim polling',
  { timeout: 60_000 },
  () => {
    const pool = mysql.createPool({ ...config, connectionLimit: 2 });
    const db = drizzle(pool, { schema, mode: 'default' });
    const fqdn = `relay-idle-poll-${randomUUID()}.test`;
    let service: AgentMessagingService;
    let owner: MessagingOwner;
    let host: typeof schema.hosts.$inferSelect;
    let priorFlag: string | undefined;

    beforeAll(async () => {
      const now = new Date().toISOString();
      await db.insert(schema.hosts).values({
        fqdn,
        apiKey: randomBytes(32).toString('hex'),
        status: 'active',
        secure: 1,
        engines: ENGINES.join(','),
        createdAt: now,
        updatedAt: now,
      });
      host = (await db.select().from(schema.hosts).where(eq(schema.hosts.fqdn, fqdn)))[0]!;
      await markPersistentHost(db, host.id);
      priorFlag = (
        await db.select().from(schema.versions).where(eq(schema.versions.name, AGENT_MESSAGING_ENABLED_KEY))
      )[0]?.version;
      for (const engine of ENGINES) {
        await db
          .insert(schema.versions)
          .values({ name: `${engine}_engine_disabled`, version: '0', updatedAt: now })
          .onDuplicateKeyUpdate({ set: { version: '0' } });
      }
    });

    beforeEach(async () => {
      await setFlag('1');
      owner = await messagingOwner(db);
      service = owner.connect(new AgentMessagingService(owner.db, loadTestEnv(), testKeyring()), { persistRelayUsers: true });
    });
    afterEach(() => owner.close());

    afterAll(async () => {
      if (host) {
        const addresses = await db
          .select({ id: schema.agentBusAddresses.id })
          .from(schema.agentBusAddresses)
          .where(eq(schema.agentBusAddresses.hostId, host.id));
        const ids = addresses.map((a) => a.id);
        if (ids.length) {
          await db
            .delete(schema.agentBusMessages)
            .where(inArray(schema.agentBusMessages.targetAddressId, ids));
          await db
            .delete(schema.agentBusMessages)
            .where(inArray(schema.agentBusMessages.senderAddressId, ids));
        }
        if (ids.length) {
          await db
            .delete(schema.agentBusConversations)
            .where(
              or(
                inArray(schema.agentBusConversations.addressAId, ids),
                inArray(schema.agentBusConversations.addressBId, ids),
              ),
            );
        }
        await db.delete(schema.logs).where(eq(schema.logs.hostId, host.id));
        await db.delete(schema.agentBusRelays).where(eq(schema.agentBusRelays.hostId, host.id));
        await db.delete(schema.agentSessions).where(eq(schema.agentSessions.hostId, host.id));
        await db.delete(schema.agentBusAddresses).where(eq(schema.agentBusAddresses.hostId, host.id));
        await db.delete(schema.hosts).where(eq(schema.hosts.id, host.id));
      }
      if (priorFlag !== undefined) await setFlag(priorFlag);
      await pool.end();
    });

    async function setFlag(value: string): Promise<void> {
      await db
        .insert(schema.versions)
        .values({ name: AGENT_MESSAGING_ENABLED_KEY, version: value, updatedAt: new Date().toISOString() })
        .onDuplicateKeyUpdate({ set: { version: value } });
    }

    async function register(label: string, upstreamSessionId?: string) {
      const sessionId = randomUUID();
      const bridgeToken = randomBytes(32).toString('base64url');
      const username = `relay-idle-${label}-${randomUUID().slice(0, 8)}`;
      const result = await service.registerSession(host, {
        engine: 'claude',
        username,
        cwd: `/tmp/${username}`,
        upstreamSessionId,
        invocationKind: 'interactive',
        sessionId,
        bridgeToken,
        adapterProtocol: 'test-live-v1',
        adapterCapabilities: { test: true, execution_contract_version: 2 },
      });
      const address = result.address as Record<string, unknown>;
      return {
        sessionId,
        bridgeToken,
        username,
        address: String(address.address),
        addressId: String(address.id),
      };
    }

    /** An offline address with a native transcript, so relay mail to it is claimable, plus the relay that serves it. */
    async function offlineTargetWithRelay(label: string) {
      const target = await register(label, randomUUID());
      await service.finishSession(target.sessionId, target.bridgeToken, 'completed');
      const relay = await service.registerRelay(host, {
        username: target.username,
        instanceId: randomUUID(),
        wrapperVersion: 'test',
        capabilities: { execution_contract_version: 2 },
      });
      return { target, relayId: String(relay.relay_id), token: String(relay.relay_token) };
    }

    async function messageRow(id: string) {
      return (await db.select().from(schema.agentBusMessages).where(eq(schema.agentBusMessages.id, id)))[0]!;
    }

    async function send(source: Awaited<ReturnType<typeof register>>, target: { address: string }, content = 'ordinary work') {
      const sent = await service.sendMessage(source.sessionId, source.bridgeToken, {
        to: target.address, content, clientMessageId: randomUUID(),
      });
      return String((sent.message as Record<string, unknown>).id);
    }
    const past = () => new Date(Date.now() - 1000).toISOString();
    const patch = (id: string, values: Partial<typeof schema.agentBusMessages.$inferSelect>) => owner.patch('agentBusMessages', id, values);

    async function queuedBatch(label: string) {
      const source = await register(`${label}-source`);
      const relay = await offlineTargetWithRelay(label);
      const originals: string[] = [];
      for (let i = 0; i < 2; i++) {
        const id = await send(source, relay.target, `${label}-${i}`);
        await patch(id, { createdAt: new Date(Date.now() - 120000).toISOString() });
        originals.push(id);
      }
      // What a claim of the live target with peer batches would have left behind.
      await prepareOwnedPresentations(owner.db, owner.runtime, testKeyring(), [relay.target.addressId], { smart: true, peer: true, relay: false });
      const [root] = await db.select().from(schema.agentBusMessages).where(inArray(schema.agentBusMessages.id,
        [(await messageRow(originals[0]!)).digestId!]));
      if (!root) throw new Error('Expected a peer-batch fixture');
      return { ...relay, source, originals, root };
    }

    it('restores an unpresented digest head so a dormant relay can claim originals in order', async () => {
      const batch = await queuedBatch('digest-head');
      const later = await send(batch.source, batch.target, 'later');
      const expected = [...batch.originals, later];
      const before = await Promise.all(batch.originals.map(messageRow));
      for (const id of expected) {
        const claimId = randomUUID();
        expect(await service.claimForRelay(batch.relayId, batch.token, claimId)).toMatchObject({ message_id: id });
        await service.acknowledgeRelayDelivery(batch.relayId, batch.token, id, { claimId, outcome: 'completed' });
      }
      expect(await messageRow(batch.root.id)).toMatchObject({ status: 'canceled', contentEnc: batch.root.contentEnc });
      for (let i = 0; i < before.length; i++) expect(await messageRow(before[i]!.id))
        .toMatchObject({ digestId: null, dispatchOrder: before[i]!.dispatchOrder, contentEnc: before[i]!.contentEnc });
    });

    it.each(['expired', 'dead', 'canceled'])('restores %s digest members even when no ordinary queued row remains', async status => {
      const batch = await queuedBatch(`terminal-${status}`);
      await patch(batch.root.id, { status });
      expect(await service.relayIdle(batch.relayId, batch.token)).toBe(false);
      expect(await service.claimForRelay(batch.relayId, batch.token, randomUUID())).toMatchObject({ message_id: batch.originals[0] });
      expect(await messageRow(batch.root.id)).toMatchObject({ status });
      expect(await messageRow(batch.originals[1]!)).toMatchObject({ status: 'queued', digestId: null });
    });

    it.each(['acceptedAt', 'presentedAt', 'ambiguousAt'] as const)('never restores a digest with %s evidence', async marker => {
      const batch = await queuedBatch(`protected-${marker}`);
      await patch(batch.root.id, { [marker]: new Date().toISOString() });
      const before = await messageRow(batch.root.id);
      expect(await service.claimForRelay(batch.relayId, batch.token, randomUUID())).toBeNull();
      expect(await messageRow(batch.root.id)).toEqual(before);
      for (const id of batch.originals) expect(await messageRow(id)).toMatchObject({ status: 'batched', digestId: batch.root.id });
    });

    it('preserves a live leased digest despite changed members and restores it only once its holder is gone', async () => {
      const batch = await queuedBatch('live-lease');
      const holder = batch.source.sessionId;
      await patch(batch.root.id, { status: 'leased', leaseOwner: `session:${holder}`, claimId: randomUUID(), attempts: 1, ownershipMode: 'connection' });
      await patch(batch.originals[0]!, { status: 'canceled' });
      const before = await messageRow(batch.root.id);
      expect(await service.claimForRelay(batch.relayId, batch.token, randomUUID())).toBeNull();
      expect(await messageRow(batch.root.id)).toEqual(before);
      expect(await messageRow(batch.originals[1]!)).toMatchObject({ status: 'batched', digestId: batch.root.id });
      await owner.loseHolder(holder);
      expect(await service.claimForRelay(batch.relayId, batch.token, randomUUID())).toMatchObject({ message_id: batch.originals[1] });
      expect(await messageRow(batch.originals[0]!)).toMatchObject({ status: 'canceled' });
    });

    it('expires batch members instead of restoring them after their own TTL', async () => {
      const batch = await queuedBatch('member-expiry');
      await patch(batch.originals[0]!, { expiresAt: '2000-01-01T00:00:00Z' });
      expect(await service.claimForRelay(batch.relayId, batch.token, randomUUID())).toMatchObject({ message_id: batch.originals[1] });
      expect(await messageRow(batch.originals[0]!)).toMatchObject({ status: 'expired', digestId: batch.root.id });
    });

    it('preserves a batch when a new live session binds ahead of the relay claim', async () => {
      const batch = await queuedBatch('binding-race');
      const address = owner.snapshot().addresses.get(batch.target.addressId)!;
      const release = await owner.hold();
      const binding = service.registerSession(host, { engine: 'claude', username: batch.target.username,
        cwd: `/tmp/${batch.target.username}`, upstreamSessionId: address.lastUpstreamSessionId!, invocationKind: 'interactive',
        sessionId: randomUUID(), bridgeToken: randomBytes(32).toString('base64url'), adapterProtocol: 'test-live-v1',
        adapterCapabilities: { test: true, execution_contract_version: 2 } });
      const claim = service.claimForRelay(batch.relayId, batch.token, randomUUID());
      await release();
      expect(((await binding).address as Record<string, unknown>).id).toBe(batch.target.addressId);
      expect(await claim).toBeNull();
      expect(await messageRow(batch.root.id)).toMatchObject({ status: 'queued' });
      for (const id of batch.originals) expect(await messageRow(id)).toMatchObject({ status: 'batched', digestId: batch.root.id });
    });

    it('keeps a follower behind accepted FIFO work and delivers it after completion', async () => {
      const source = await register('fifo-accepted-source');
      const relay = await offlineTargetWithRelay('fifo-accepted');
      const first = await send(source, relay.target), firstClaim = randomUUID();
      await service.claimForRelay(relay.relayId, relay.token, firstClaim);
      await service.acknowledgeRelayDelivery(relay.relayId, relay.token, first, { claimId: firstClaim, outcome: 'accepted' });
      const second = await send(source, relay.target);
      expect(await service.relayIdle(relay.relayId, relay.token)).toBe(true);
      expect(await service.claimForRelay(relay.relayId, relay.token, randomUUID())).toBeNull();
      expect(await messageRow(second)).toMatchObject({ status: 'queued', attempts: 0 });
      await service.acknowledgeRelayDelivery(relay.relayId, relay.token, first, { claimId: firstClaim, outcome: 'completed' });
      expect(await service.claimForRelay(relay.relayId, relay.token, randomUUID())).toMatchObject({ message_id: second });
    });

    it('keeps due followers idle behind a delayed FIFO head, then delivers the head first', async () => {
      const source = await register('fifo-delay-source');
      const relay = await offlineTargetWithRelay('fifo-delay');
      const first = await send(source, relay.target), second = await send(source, relay.target);
      await patch(first, { nextAttemptAt: new Date(Date.now() + 60_000).toISOString() });
      expect(await service.claimForRelay(relay.relayId, relay.token, randomUUID())).toBeNull();
      expect(await messageRow(second)).toMatchObject({ status: 'queued', attempts: 0 });
      await patch(first, { nextAttemptAt: past() });
      expect(await service.claimForRelay(relay.relayId, relay.token, randomUUID())).toMatchObject({ message_id: first });
    });

    it('still expires a blocked follower without completing its accepted FIFO head', async () => {
      const source = await register('fifo-expiry-source');
      const relay = await offlineTargetWithRelay('fifo-expiry');
      const first = await send(source, relay.target), claimId = randomUUID();
      await service.claimForRelay(relay.relayId, relay.token, claimId);
      await service.acknowledgeRelayDelivery(relay.relayId, relay.token, first, { claimId, outcome: 'accepted' });
      const second = await send(source, relay.target);
      await patch(second, { expiresAt: past() });
      expect(await service.claimForRelay(relay.relayId, relay.token, randomUUID())).toBeNull();
      await maintainOwnedMessaging(owner.runtime);
      expect(await messageRow(first)).toMatchObject({ status: 'accepted' });
      expect(await messageRow(second)).toMatchObject({ status: 'expired' });
    });

    it('leaves a future retry alone but still expires it when due', async () => {
      const source = await register('backoff-source');
      const { target, relayId, token } = await offlineTargetWithRelay('backoff');
      const id = await send(source, target);
      await patch(id, { nextAttemptAt: new Date(Date.now() + 60000).toISOString() });
      const before = await messageRow(id);
      expect(await service.relayIdle(relayId, token)).toBe(true);
      expect(await service.claimForRelay(relayId, token, randomUUID())).toBeNull();
      expect(await messageRow(id)).toEqual(before);
      await patch(id, { expiresAt: past() });
      expect(await service.claimForRelay(relayId, token, randomUUID())).toBeNull();
      await maintainOwnedMessaging(owner.runtime);
      expect(await messageRow(id)).toMatchObject({ status: 'expired' });
    });

    it('dead-letters mail whose last delivery attempt was lost with its relay', async () => {
      const source = await register('attempts-source');
      const { target, relayId, token } = await offlineTargetWithRelay('attempts');
      const id = await send(source, target);
      expect(await service.claimForRelay(relayId, token, randomUUID())).toMatchObject({ message_id: id, attempts: 1 });
      await patch(id, { attempts: AGENT_MESSAGING_MAX_DELIVERY_ATTEMPTS });
      await owner.loseHolder(relayId);
      expect(await messageRow(id)).toMatchObject({ status: 'dead', lastErrorCode: 'delivery_attempts_exhausted' });
    });

    it('rechecks a retry deadline during a real long poll without notifications', async () => {
      const originalGrid = relayLongPollConfig.gridMs;
      // A short test grid; the HTTP unit suite pins production's 10-second tail behavior.
      relayLongPollConfig.gridMs = 200;
      try {
        const source = await register('deadline-source');
        const { target, relayId, token } = await offlineTargetWithRelay('deadline');
        const id = await send(source, target), start = Date.now();
        await patch(id, { nextAttemptAt: new Date(start + 600).toISOString() });
        const claimId = randomUUID();
        expect(await relayLongPoll(() => service.claimForRelay(relayId, token, claimId), start + 5000, () => false, undefined,
          { key: `${relayId}:${sha256Hex(token)}`, check: () => service.relayIdle(relayId, token) })).toMatchObject({ message_id: id });
        expect(Date.now() - start).toBeGreaterThanOrEqual(600);
      } finally { relayLongPollConfig.gridMs = originalGrid; }
    });

    it('answers an idle poll from memory: no statement, no connection', async () => {
      const { relayId, token } = await offlineTargetWithRelay('memory');
      const spies = [vi.spyOn(pool, 'query'), vi.spyOn(pool, 'execute'), vi.spyOn(pool, 'getConnection')];
      try {
        expect(await Promise.all(Array.from({ length: 6 }, () => service.claimForRelay(relayId, token, randomUUID())))).toEqual(Array(6).fill(null));
        for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      } finally { for (const spy of spies) spy.mockRestore(); }
    });

    it('shares only what relayIdle proves: idle exactly when a claim would be, consuming nothing', async () => {
      // Parallel daemon slots share a true answer from relayIdle; anything else must reach claimForRelay's own fences.
      const source = await register('share-source');
      const { target, relayId, token } = await offlineTargetWithRelay('share');
      const idle = () => service.relayIdle(relayId, token);
      expect(await idle()).toBe(true);
      await expect(service.relayIdle(relayId, 'wrong-token')).rejects.toMatchObject({ code: 'agent_messaging_relay_unauthorized' });
      await expect(service.relayIdle('not-a-uuid', token)).rejects.toThrow();
      const id = await send(source, target);
      expect(await idle()).toBe(false);
      expect(await messageRow(id)).toMatchObject({ status: 'queued', attempts: 0, leaseOwner: null });
      const claimId = randomUUID();
      await expect(service.claimForRelay(relayId, token, claimId)).resolves.toMatchObject({ message_id: id });
      // A leased row can still return to the queue, so it is never idle.
      expect(await idle()).toBe(false);
      await service.acknowledgeRelayDelivery(relayId, token, id, { claimId, outcome: 'completed' });
      expect(await idle()).toBe(true);
      const expiring = await send(source, target);
      await patch(expiring, { expiresAt: past(), nextAttemptAt: '2999-01-01T00:00:00Z' });
      expect(await idle()).toBe(false);
      expect(await service.claimForRelay(relayId, token, randomUUID())).toBeNull();
      await maintainOwnedMessaging(owner.runtime);
      expect(await messageRow(expiring)).toMatchObject({ status: 'expired' });
      expect(await idle()).toBe(true);

      await service.stopRelay(relayId, token);
      await expect(idle()).rejects.toMatchObject({ code: 'agent_messaging_relay_unauthorized' });
      await expect(service.claimForRelay(relayId, token, randomUUID())).rejects.toMatchObject({ code: 'agent_messaging_relay_unauthorized' });
      const other = await offlineTargetWithRelay('share-disabled');
      await owner.setting(AGENT_MESSAGING_ENABLED_KEY, '0');
      await expect(service.relayIdle(other.relayId, other.token)).rejects.toMatchObject({ code: 'agent_messaging_disabled' });
    });
  },
);

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import mysql from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { eq } from 'drizzle-orm';
import { getTestDb, isolatedDbSetupTimeoutMs, isolatedDbTeardownTimeoutMs, readDbConfig } from '../../helpers/test-db.js';
import { runMigrations } from '../../../src/db/migrator.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import * as schema from '../../../src/db/schema.js';
import type { Env } from '../../../src/env.js';
import { ControlPlaneOwnership } from '../../../src/control-plane/owner.js';
import { OwnerPersistence } from '../../../src/control-plane/persistence.js';
import { CommandExecutor } from '../../../src/control-plane/commands.js';
import { DeadlineQueue } from '../../../src/control-plane/deadlines.js';
import { ConnectionPresence, bindOwnerPresence } from '../../../src/control-plane/presence.js';
import { ConnectionCredentials } from '../../../src/control-plane/credentials.js';
import { hydrateOwnerState } from '../../../src/control-plane/state/hydrate.js';
import { bindOwnerRuntime, mutateOwnerState, type OwnerRuntime } from '../../../src/control-plane/state/runtime.js';
import { stageUpdate } from '../../../src/control-plane/state/rows.js';
import { AGENT_PORTAL_QUEUED_MESSAGE_TTL_SECONDS, AgentPortalService } from '../../../src/services/agent-portal.js';
import { decrypt } from '../../../src/security/secret-box.js';
import { sha256Hex } from '../../../src/security/hash.js';

const handle = await getTestDb();
const base = handle;
let scoped = base;
const database = 'portal_delivery_' + randomUUID().replaceAll('-', '');

/** S6 receipts and terminal reasons on the owned path, persisted by migration 0166. */
describe.skipIf(!handle)('owned portal delivery receipts with MySQL', () => {
  beforeAll(async () => {
    await base!.pool.query(`CREATE DATABASE \`${database}\``);
    const pool = mysql.createPool({ ...readDbConfig()!, database });
    scoped = { pool, db: drizzle(pool, { schema, mode: 'default' }) as NonNullable<typeof base>['db'] };
    await runMigrations(pool, { initSchema: true, appliedBy: 'portal-delivery-test' });
  }, isolatedDbSetupTimeoutMs);
  afterAll(async () => {
    await scoped?.pool.end();
    if (base) {
      await base.pool.query(`DROP DATABASE IF EXISTS \`${database}\``);
      await base.pool.end();
    }
  }, isolatedDbTeardownTimeoutMs);

  it('stamps enqueue → ack → read → processing → reply, lists deliveries and records cancel reasons', async () => {
    const keyring = testKeyring(),
      now = new Date().toISOString(),
      suffix = randomUUID();
    const env = { AGENT_PORTAL_BRIDGE_TTL_SECONDS: 3600, AGENT_PORTAL_RETENTION_HOURS: 24 } as Env;
    const owner = new ControlPlaneOwnership(scoped!.pool, database),
      deadlines = new DeadlineQueue((error) => {
        throw error;
      });
    let drain: (() => Promise<void>) | undefined,
      credentials: ConnectionCredentials | undefined,
      presence: ConnectionPresence | undefined;
    const [h] = await scoped!.db.insert(schema.hosts).values({
      fqdn: `delivery-${suffix}.test`,
      apiKey: `fixture-${suffix}`,
      apiKeyHash: sha256Hex(`fixture-${suffix}`),
      secure: 1,
      status: 'active',
      engines: 'codex',
      createdAt: now,
      updatedAt: now,
    });
    const hostId = Number(h.insertId);
    const [host] = await scoped!.db.select().from(schema.hosts).where(eq(schema.hosts.id, hostId));
    const [a] = await scoped!.db.insert(schema.adminUsers).values({
      username: `delivery-${suffix}`,
      name: 'Fixture Admin',
      email: `delivery-${suffix}@fixture.test`,
      passwordHash: 'fixture',
      accessLevel: 'owner',
      active: 1,
      createdAt: now,
      updatedAt: now,
    });
    const actor = { kind: 'admin' as const, user: { id: Number(a.insertId), displayName: 'Fixture Admin' } };
    await scoped!.db
      .insert(schema.versions)
      .values({ name: 'agent_portal_enabled', version: '1', updatedAt: now })
      .onDuplicateKeyUpdate({ set: { version: '1' } });
    const row = async (messageId: string) =>
      (await scoped!.db.select().from(schema.agentMessages).where(eq(schema.agentMessages.messageId, messageId)))[0]!;
    try {
      await owner.acquire();
      const { store } = await owner.hydrate((connection, epoch) =>
        hydrateOwnerState(drizzle(connection, { schema, mode: 'default' }), { epoch, sequence: 0n }, { keyring }),
      );
      owner.ready();
      const executor = new CommandExecutor({
        state: store,
        persistence: new OwnerPersistence(owner, keyring),
        assertOwner: () => owner.assertReady(),
        loseOwner: (error) => owner.lose(error),
        notificationError(error) {
          throw error;
        },
        committed() {},
      });
      drain = () => executor.drain();
      const runtime: OwnerRuntime = {
        state: store,
        deadlines,
        assertOwner: () => owner.assertReady(),
        execute: (command) => executor.execute(command),
      };
      bindOwnerRuntime(scoped!.db, runtime);
      presence = new ConnectionPresence((error) => {
        throw error;
      });
      bindOwnerPresence(runtime, presence);
      credentials = new ConnectionCredentials(runtime, presence, { session: 3600000, relay: 900000 });
      const portal = new AgentPortalService(scoped!.db, env, keyring);
      const id = randomUUID(),
        token = `portal-${randomUUID()}-${randomUUID()}`,
        native = randomUUID();
      await portal.registerAgent(host!, {
        engine: 'codex',
        username: 'fixture',
        cwd: '/fixture',
        invocationKind: 'interactive',
        sessionId: id,
        bridgeToken: token,
        upstreamSessionId: randomUUID(),
      });
      await mutateOwnerState(runtime, {
        kind: 'fixture.portal.native',
        payload: { id },
        prepare(ctx) {
          const control = { sessionId: id, instanceId: native, bindingGeneration: 0, requestId: null, clientMessageId: null, actorId: null, status: 'ready', updatedAt: now };
          ctx.draft.upsert('agentNativeControls', control);
          ctx.write(async (tx) => {
            await tx.insert(schema.agentNativeControls).values(control);
          });
          stageUpdate(ctx, 'agentSessions', id, { relayEnabled: 1 });
          return null;
        },
      });
      const attachment = presence.attach({
        connectionId: randomUUID(),
        hostId,
        username: 'fixture',
        scope: { topic: 'session', session_id: id, binding_generation: 0, native_instance_id: native },
      });

      const sent = await portal.enqueueMessage(actor, { sessionId: id, clientMessageId: randomUUID(), content: 'Do one thing' });
      const messageId = String(sent.message_id);
      expect(sent.delivery).toMatchObject({ state: 'queued', waiting_for_receiver: false });
      const claim = randomUUID();
      expect((await portal.claimMessage(id, token, claim))?.message_id).toBe(messageId);
      await portal.acknowledgeMessage(id, token, { messageId, leaseOwner: claim, outcome: 'accepted', upstreamId: messageId });
      const receipt = (type: 'message_read' | 'message_processing' | 'assistant_message', payload: Record<string, unknown>) =>
        portal.addAgentEvent(id, token, { clientEventId: randomUUID(), type, source: 'engine', payload });
      await receipt('message_read', { message_id: messageId });
      await receipt('message_processing', { message_id: messageId });
      expect((await portal.listAgentsSnapshot()).sessions.find((s) => s.id === id)).toMatchObject({
        liveness: 'live',
        active_turn_started_at: (await row(messageId)).acceptedAt,
        last_operator_message: { message_id: messageId, delivery: { state: 'working' } },
      });
      await receipt('assistant_message', { text: 'Done.', message_id: messageId, summary: 'Done' });
      const stamped = await row(messageId);
      expect(stamped).toMatchObject({ status: 'accepted', readAt: expect.any(String), processingAt: expect.any(String), repliedAt: expect.any(String), terminalReason: null });
      const page = await portal.listEvents(id, 0, 250, true);
      expect(page.deliveries).toEqual([
        { message_id: messageId, client_message_id: sent.client_message_id, delivery: expect.objectContaining({ state: 'replied', replied_at: stamped.repliedAt }) },
      ]);
      expect(page.events.find((e) => e.type === 'user_message')?.payload).toMatchObject({
        message_id: messageId,
        client_message_id: sent.client_message_id,
        delivery: { state: 'replied' },
      });
      // A page with no new events still carries the deliveries.
      expect((await portal.listEvents(id, page.next_cursor)).deliveries).toHaveLength(1);

      // TTL expiry at claim time: age a never-offered message past the 24 h TTL.
      const old = new Date(Date.now() - (AGENT_PORTAL_QUEUED_MESSAGE_TTL_SECONDS + 60) * 1000).toISOString();
      const stale = String((await portal.enqueueMessage(actor, { sessionId: id, clientMessageId: randomUUID(), content: 'stale' })).message_id);
      await mutateOwnerState(runtime, {
        kind: 'fixture.portal.age',
        payload: { stale },
        prepare(ctx) {
          stageUpdate(ctx, 'agentMessages', ctx.draft.table('agentMessages').by('messageId', stale)[0]!.id, { createdAt: old, nextAttemptAt: old });
          return null;
        },
      });
      expect(await portal.claimMessage(id, token, randomUUID())).toBeNull();
      expect(await row(stale)).toMatchObject({ status: 'canceled', terminalReason: 'expired' });
      const [notice] = await scoped!.db.select().from(schema.agentEvents).where(eq(schema.agentEvents.clientEventId, `server:message-dead:${stale}`));
      expect(JSON.parse(decrypt(notice!.payloadEnc, keyring))).toMatchObject({ reason: 'expired', summary: 'Not delivered within 24 h; it expired.' });

      // Offline: no owning instance answers agent_offline.
      attachment.detach();
      await expect(portal.enqueueMessage(actor, { sessionId: id, clientMessageId: randomUUID(), content: 'gone' })).rejects.toMatchObject({ status: 409, code: 'agent_offline' });

      // Session end cancels what is still queued with session_ended.
      presence.attach({
        connectionId: randomUUID(),
        hostId,
        username: 'fixture',
        scope: { topic: 'session', session_id: id, binding_generation: 0, native_instance_id: native },
      });
      const pending = await portal.enqueueMessage(actor, { sessionId: id, clientMessageId: randomUUID(), content: 'late' });
      await portal.forceClose(actor, { sessionId: id, clientMessageId: randomUUID(), note: 'Fixture finished' });
      expect(await row(String(pending.message_id))).toMatchObject({ status: 'canceled', terminalReason: 'session_ended' });
      const ended = (await portal.listAgentsSnapshot()).sessions.find((s) => s.id === id);
      expect(ended).toMatchObject({ liveness: 'ended', last_operator_message: { delivery: { state: 'failed', reason: 'session_ended' } } });

      // The receipt columns hydrate back into owner RAM.
      const rehydrated = await hydrateOwnerState(scoped!.db, { epoch: randomUUID(), sequence: 0n }, { keyring });
      expect(rehydrated.store.snapshot().table('agentMessages').by('messageId', messageId)[0]).toMatchObject({
        readAt: stamped.readAt,
        processingAt: stamped.processingAt,
        repliedAt: stamped.repliedAt,
      });
    } finally {
      await drain?.();
      credentials?.close();
      deadlines.close();
      presence?.close();
      await owner.close();
    }
  });
});

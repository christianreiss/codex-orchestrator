import { randomBytes, randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { eq, inArray, or } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { AgentMessagingService, AGENT_MESSAGING_ENABLED_KEY } from '../../../src/services/agent-messaging.js';
import { AgentReceiverService } from '../../../src/services/agent-receiver.js';
import { ENGINES, type Engine } from '../../../src/util/engine.js';
import Fastify from 'fastify';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { registerAgentMessagingRoutes } from '../../../src/routes/agent-messaging/index.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { readDbConfig } from '../../helpers/test-db.js';
import { messagingOwner, type MessagingOwner } from '../../helpers/messaging-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const config = readDbConfig();
const protocols = { codex: 'codex-queue-v1', claude: 'claude-channel-v1', grok: 'grok-acp-v1', kimi: 'kimi-hooks-v1' } as const;

describe.skipIf(!config)('requester cancels its own request on real MySQL', { timeout: 30_000 }, () => {
  const pool = mysql.createPool({ ...config, connectionLimit: 4 });
  const db = drizzle(pool, { schema, mode: 'default' });
  const env = { ...loadTestEnv(), CXX_QUEUE_DELIVERY_V1_ENABLED: true, CXX_QUEUE_DELIVERY_V1_HOST_IDS: '' };
  let owner: MessagingOwner;
  let service: AgentMessagingService;
  let receiver: AgentReceiverService;
  let host: typeof schema.hosts.$inferSelect;
  const prior = new Map<string, string | undefined>();
  const flagNames = [AGENT_MESSAGING_ENABLED_KEY, ...ENGINES.map((e) => `${e}_engine_disabled`)];

  async function flag(name: string, value: string) {
    await db
      .insert(schema.versions)
      .values({ name, version: value, updatedAt: new Date().toISOString() })
      .onDuplicateKeyUpdate({ set: { version: value } });
  }
  beforeAll(async () => {
    for (const name of flagNames)
      prior.set(
        name,
        (await db.select().from(schema.versions).where(eq(schema.versions.name, name)))[0]?.version ??
          undefined,
      );
    const fqdn = `cancel-request-${randomUUID()}.test`,
      now = new Date().toISOString();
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
  });
  beforeEach(async () => {
    env.CXX_QUEUE_DELIVERY_V1_ENABLED = true;
    env.CXX_QUEUE_DELIVERY_V1_HOST_IDS = '';
    await flag(AGENT_MESSAGING_ENABLED_KEY, '1');
    for (const engine of ENGINES) await flag(`${engine}_engine_disabled`, '0');
    await db.update(schema.hosts).set({ status: 'active' }).where(eq(schema.hosts.id, host.id));
    owner = await messagingOwner(db);
    service = owner.connect(new AgentMessagingService(owner.db, env, testKeyring()));
    receiver = owner.connect(new AgentReceiverService(owner.db, env, testKeyring()));
  });
  afterEach(() => owner.close());
  afterAll(async () => {
    if (host) {
      const addresses = await db
        .select()
        .from(schema.agentBusAddresses)
        .where(eq(schema.agentBusAddresses.hostId, host.id));
      const ids = addresses.map((a) => a.id);
      if (ids.length) {
        await db
          .delete(schema.agentBusMessages)
          .where(
            or(
              inArray(schema.agentBusMessages.targetAddressId, ids),
              inArray(schema.agentBusMessages.senderAddressId, ids),
            ),
          );
        await db
          .delete(schema.agentBusConversations)
          .where(
            or(
              inArray(schema.agentBusConversations.addressAId, ids),
              inArray(schema.agentBusConversations.addressBId, ids),
            ),
          );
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

  async function peer(engine: Engine = 'codex', capable = true, immediate = false) {
    const id = randomUUID(),
      token = randomBytes(32).toString('base64url'),
      generation = randomUUID(),
      native = randomUUID();
    const result = await service.registerSession(host, {
      engine,
      username: randomUUID(),
      cwd: '/tmp/cancel-request',
      invocationKind: 'interactive',
      sessionId: id,
      bridgeToken: token,
      upstreamSessionId: native,
      adapterCapabilities: { execution_contract_version: 2 },
    });
    const address = result.address as { id: string; address: string };
    await receiver.register(id, token, {
      generation,
      protocol: protocols[engine],
      native_session_id: native,
      capabilities: capable
        ? { queue_delivery_v1: true, ...(immediate ? { delivery_timing_v1: true, immediate_claim_notice_v1: true } : {}) }
        : undefined,
    });
    return { id, token, generation, address: address.address, addressId: address.id };
  }
  for (const engine of ENGINES) {
    it(`${engine}: agent_request conversation id cancels the queued request`, async () => {
      const source = await peer(engine),
        target = await peer(engine);
      const sent = (await service.sendMessage(source.id, source.token, {
        to: target.address,
        content: 'withdraw me',
        clientMessageId: randomUUID(),
        kind: 'request',
      })) as { message: { id: string; conversation_id: string; sequence: number } };
      const waited = (await service.waitForMessages(source.id, source.token, sent.message.conversation_id, sent.message.sequence)) as { conversation: { id: string } };
      expect(waited.conversation.id).toBe(sent.message.conversation_id);
      const got = (await service.getMessage(source.id, source.token, sent.message.id)) as { message: { status: string } };
      expect(got.message.status).toBe('queued');
      const result = (await service.cancelConversation(source.id, source.token, waited.conversation.id, 'test')) as { canceled_messages: number };
      expect(result.canceled_messages).toBe(1);
    });
  }
  it('withdraws a queued request over the session routes with the ids agent_request returns', async () => {
    const source = await peer('codex'),
      target = await peer('codex');
    const app = Fastify({ logger: false });
    await app.register(envelopePlugin);
    app.decorate('requireAdmin', async () => {});
    app.decorate('resolveAdmin', async () => null);
    await registerAgentMessagingRoutes(app, { db: owner.db, env, keyring: testKeyring() } as unknown as RouteContext);
    const post = async (op: string, payload: Record<string, unknown>) => {
      const r = await app.inject({ method: 'POST', url: `/host/agent-sessions/${source.id}/agent-messaging/${op}`, headers: { 'x-agent-bridge-token': source.token }, payload });
      return { status: r.statusCode, body: JSON.parse(r.payload) };
    };
    try {
      const sent = await post('send', { to: target.address, content: 'withdraw me', client_message_id: randomUUID(), kind: 'request' });
      expect(sent.status).toBe(200);
      const message = sent.body.message;
      const waited = await post('wait', { conversation_id: message.conversation_id, after: message.sequence, seconds: 0 });
      expect(waited.body.conversation.id).toBe(message.conversation_id);
      // A message id is not a conversation id; this is the only shape that
      // reproduces the reported not-found while the request stays queued.
      const wrongKind = await post('cancel', { conversation_id: message.id, reason: null });
      expect(wrongKind.status).toBe(404);
      expect(wrongKind.body.code).toBe('agent_messaging_conversation_not_found');
      expect((await post('message', { message_id: message.id })).body.message.status).toBe('queued');
      const canceled = await post('cancel', { conversation_id: waited.body.conversation.id, reason: null });
      expect(canceled.status).toBe(200);
      expect(canceled.body.canceled_messages).toBe(1);
      const got = await post('message', { message_id: message.id });
      expect(got.body.message.status).toBe('canceled');
    } finally {
      await app.close();
    }
  });

  // Feedback ee3a871d: the receiver kept working on a canceled request, and its
  // reply failed with agent_task_result_conflict although nothing was delivered.
  type Peer = Awaited<ReturnType<typeof peer>>;
  const REASON = 'Settled with the operator. Please check nothing further.';
  const result = { status: 'succeeded' as const, summary: 'checked everything' };

  async function acceptedWork(engine: Engine, immediate = true, kind: 'request' | 'message' = 'request') {
    const source = await peer(engine),
      target = await peer(engine, true, immediate);
    const sent = (await service.sendMessage(source.id, source.token, {
      to: target.address,
      content: 'please check this',
      clientMessageId: randomUUID(),
      kind,
    })) as { message: { id: string; conversation_id: string } };
    const claimId = randomUUID();
    expect((await service.claimForSession(target.id, target.token, claimId, target.generation))?.message_id).toBe(sent.message.id);
    await service.acknowledgeSessionDelivery(target.id, target.token, sent.message.id, { claimId, outcome: 'accepted' });
    return { source, target, claimId, id: sent.message.id, conversationId: sent.message.conversation_id };
  }
  const notices = (target: Peer) =>
    owner
      .snapshot()
      .messages.by('targetAddressId', target.addressId)
      .filter((row) => row.kind === 'presence_notice');
  const claimImmediate = (target: Peer) =>
    service.claimForSession(target.id, target.token, randomUUID(), target.generation, true, true);

  for (const engine of ENGINES) {
    it(`${engine}: tells a working receiver at once who canceled its accepted request and why`, async () => {
      const work = await acceptedWork(engine);
      await service.cancelConversation(work.source.id, work.source.token, work.conversationId, REASON);
      expect(notices(work.target)).toMatchObject([
        {
          status: 'queued',
          workKind: null,
          deliveryClass: 'coordination',
          deliveryTiming: 'immediate',
          targetSessionId: work.target.id,
        },
      ]);
      const notice = (await claimImmediate(work.target))!;
      expect(notice).toMatchObject({ kind: 'presence_notice', sender: { engine: 'server' } });
      expect(notice.content).toMatch(/^WORK-CANCELED\/1\n/);
      for (const fact of [work.id, work.source.address, REASON, 'not work authorization']) expect(notice.content).toContain(fact);
      // A repeated cancel finds no live work and announces nothing twice.
      await service.cancelConversation(work.source.id, work.source.token, work.conversationId, 'again');
      expect(notices(work.target)).toHaveLength(1);
    });

    it(`${engine}: a reply to canceled work says that nothing was delivered and keeps the result`, async () => {
      const work = await acceptedWork(engine);
      await service.cancelConversation(work.source.id, work.source.token, work.conversationId, REASON);
      const reply = await service.replyMessage(work.target.id, work.target.token, work.id, {
        claimId: work.claimId,
        clientMessageId: randomUUID(),
        content: 'Here is what I found',
        taskResult: result,
      });
      expect(reply).toMatchObject({
        delivery_suppressed: 'conversation_canceled',
        reply_stored: false,
        reply_delivered: false,
        canceled_by: work.source.address,
        cancel_reason: REASON,
        result_recorded: true,
        task_result: { message_id: work.id, status: 'succeeded' },
        message: { id: work.id },
      });
      expect(reply.delivery_note).toMatch(/not delivered.*canceled by .*Settled with the operator.*not stored.*\(succeeded\) is recorded/s);
      // Neither a receipt for a delivery that does not happen nor the reply text on the request.
      expect(reply).not.toHaveProperty('delivery_hint');
      expect(reply.message).not.toHaveProperty('content');
      // cxx confirms a stored reply with a completion that carries no result.
      await expect(
        service.acknowledgeSessionDelivery(work.target.id, work.target.token, work.id, { claimId: work.claimId, outcome: 'completed' }),
      ).resolves.toMatchObject({ message: { task_result_status: 'succeeded' } });
      const read = (await service.getMessage(work.source.id, work.source.token, work.id)) as {
        message: { task_results: { task_result: unknown }[] };
      };
      expect(read.message.task_results.map((row) => row.task_result)).toEqual([result]);
      const heard = (await service.waitForMessages(work.source.id, work.source.token, work.conversationId)) as { messages: unknown[] };
      expect(heard.messages).toEqual([]);
      // The receiver knows now: the notice it never saw must not start another turn.
      expect(notices(work.target)).toMatchObject([{ status: 'canceled', lastErrorCode: 'work_cancel_settled' }]);
      expect(await service.claimForSession(work.target.id, work.target.token, randomUUID(), work.target.generation)).toBeNull();
    });
  }

  it('records a task result of canceled work, says nobody was told, and withdraws the unread notice', async () => {
    const work = await acceptedWork('claude');
    await service.cancelConversation(work.source.id, work.source.token, work.conversationId, REASON);
    const ack = await service.acknowledgeSessionDelivery(work.target.id, work.target.token, work.id, {
      claimId: work.claimId,
      outcome: 'completed',
      taskResult: { status: 'blocked', summary: 'stopped half way' },
    });
    expect(ack).toMatchObject({ delivery_suppressed: 'conversation_canceled', cancel_reason: REASON, task_result: { status: 'blocked' } });
    expect(ack.delivery_note).toMatch(/\(blocked\) is recorded.*no message/s);
    expect(ack).not.toHaveProperty('reply_stored');
    expect(notices(work.target)).toMatchObject([{ status: 'canceled' }]);
    await expect(
      service.acknowledgeSessionDelivery(work.target.id, work.target.token, work.id, { claimId: work.claimId, outcome: 'completed', taskResult: result }),
    ).rejects.toMatchObject({ code: 'agent_task_result_conflict' });
  });

  it('waits for the end of the turn when the receiver takes no immediate notice', async () => {
    const work = await acceptedWork('kimi', false);
    await service.cancelConversation(work.source.id, work.source.token, work.conversationId, REASON);
    expect(notices(work.target)).toMatchObject([{ status: 'queued', deliveryTiming: 'after_turn' }]);
    const notice = await service.claimForSession(work.target.id, work.target.token, randomUUID(), work.target.generation);
    expect(notice?.content).toContain(REASON);
  });

  it('announces a cancel by an operator without naming a person', async () => {
    const work = await acceptedWork('codex');
    await service.adminCancelConversation(work.conversationId, REASON);
    const notice = (await claimImmediate(work.target))!;
    expect(notice.content).toContain('canceled by an operator');
    expect(notice.content).toContain(REASON);
  });

  it.each(['queued', 'finished', 'offline', 'headless relay', 'its own cancel'])('sends no notice for %s work', async (state) => {
    if (state === 'queued') {
      const source = await peer('claude'),
        target = await peer('claude', true, true);
      const sent = (await service.sendMessage(source.id, source.token, {
        to: target.address,
        content: 'withdraw me',
        clientMessageId: randomUUID(),
        kind: 'request',
      })) as { message: { conversation_id: string } };
      await service.cancelConversation(source.id, source.token, sent.message.conversation_id, REASON);
      expect(notices(target)).toEqual([]);
      return;
    }
    const work = await acceptedWork('claude');
    if (state === 'finished')
      await service.acknowledgeSessionDelivery(work.target.id, work.target.token, work.id, { claimId: work.claimId, outcome: 'completed', taskResult: result });
    if (state === 'offline') owner.detach(work.target.id);
    if (state === 'headless relay') await owner.patch('agentBusMessages', work.id, { leaseOwner: `relay:${randomUUID()}:1`, relayGeneration: 1 });
    const by = state === 'its own cancel' ? work.target : work.source;
    await service.cancelConversation(by.id, by.token, work.conversationId, REASON);
    expect(notices(work.target)).toEqual([]);
  });

  it('says in a refused work reply whether the outcome is on record', async () => {
    const refusal = async (work: Awaited<ReturnType<typeof acceptedWork>>) =>
      service
        .replyMessage(work.target.id, work.target.token, work.id, { claimId: work.claimId, clientMessageId: randomUUID(), content: 'late', taskResult: result })
        .then(() => '', (error: Error) => error.message);
    const finished = await acceptedWork('codex');
    await service.acknowledgeSessionDelivery(finished.target.id, finished.target.token, finished.id, { claimId: finished.claimId, outcome: 'completed', taskResult: result });
    await service.cancelConversation(finished.source.id, finished.source.token, finished.conversationId, REASON);
    expect(await refusal(finished)).toMatch(/not stored and not delivered/);
    expect(await refusal(finished)).not.toMatch(/No outcome was recorded/);
    // A spent conference budget closes the conversation and leaves the accepted work alone.
    const open = await acceptedWork('codex');
    await owner.patch('agentBusConversations', open.conversationId, { status: 'canceled', canceledBy: 'system:conference_budget_spent', cancelReason: 'Conference budget spent' });
    expect(await refusal(open)).toMatch(/canceled by the server.*Conference budget spent\..*No outcome was recorded either: report it once with agent_task_result/s);
    await expect(
      service.acknowledgeSessionDelivery(open.target.id, open.target.token, open.id, { claimId: open.claimId, outcome: 'completed', taskResult: result }),
    ).resolves.toMatchObject({ message: { status: 'completed', task_result_status: 'succeeded' } });
  });

  it('refuses a reply to canceled mail that was no work and says that nothing was stored', async () => {
    const mail = await acceptedWork('claude', true, 'message');
    await service.cancelConversation(mail.source.id, mail.source.token, mail.conversationId, REASON);
    expect(notices(mail.target)).toEqual([]);
    await expect(
      service.replyMessage(mail.target.id, mail.target.token, mail.id, { claimId: mail.claimId, clientMessageId: randomUUID(), content: 'answer' }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'agent_messaging_conversation_canceled',
      message: expect.stringMatching(/canceled by .*Settled with the operator.*not stored and not delivered.*agent_send without conversation_id/s),
      extra: { canceled_by: mail.source.address, cancel_reason: REASON, reply_stored: false, reply_delivered: false },
    });
  });
});

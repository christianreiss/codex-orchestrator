/**
 * The session-scoped agent messaging routes on a real MySQL schema: what a
 * bridge credential may do, what a retried request with the same
 * client_message_id returns, and the claim → renew → ack path of a delivery.
 * The header and schema refusals that need no database are in
 * `test/unit/routes/agent-messaging-refusals.test.ts`.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { registerAgentMessagingRoutes } from '../../../src/routes/agent-messaging/index.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { AGENT_MESSAGING_ENABLED_KEY, AgentMessagingService } from '../../../src/services/agent-messaging.js';
import {
  createIsolatedTestDb,
  isolatedDbSetupTimeoutMs,
  isolatedDbTeardownTimeoutMs,
  readDbConfig,
} from '../../helpers/test-db.js';
import { messagingOwner, type MessagingOwner } from '../../helpers/messaging-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

interface Agent {
  id: string;
  token: string;
  address: string;
}
type Body = Record<string, unknown> & { code?: string };

describe.skipIf(!readDbConfig())('agent messaging session routes on MySQL', () => {
  let handle: Awaited<ReturnType<typeof createIsolatedTestDb>>;
  let host: typeof schema.hosts.$inferSelect;
  let owner: MessagingOwner;
  let service: AgentMessagingService;
  let app: ReturnType<typeof Fastify>;
  const env = loadTestEnv();
  const keyring = testKeyring();

  beforeAll(async () => {
    handle = await createIsolatedTestDb('messaging');
    const now = new Date().toISOString();
    const fqdn = `session-routes-${randomUUID()}.example`;
    await handle.db.insert(schema.hosts).values({
      fqdn, apiKey: randomBytes(32).toString('hex'), status: 'active', secure: 1,
      engines: 'codex,claude,grok,kimi', createdAt: now, updatedAt: now,
    });
    host = (await handle.db.select().from(schema.hosts).where(eq(schema.hosts.fqdn, fqdn)))[0]!;
    await handle.db.insert(schema.versions).values({ name: AGENT_MESSAGING_ENABLED_KEY, version: '1', updatedAt: now })
      .onDuplicateKeyUpdate({ set: { version: '1' } });
  }, isolatedDbSetupTimeoutMs);

  beforeEach(async () => {
    owner = await messagingOwner(handle.db);
    service = owner.connect(new AgentMessagingService(owner.db, env, keyring));
    app = Fastify({ logger: false });
    await app.register(envelopePlugin);
    app.decorate('requireAdmin', async () => {});
    app.decorate('resolveAdmin', async () => null);
    await registerAgentMessagingRoutes(app, { db: owner.db, env, keyring } as unknown as RouteContext);
  });

  afterEach(async () => {
    await app.close();
    owner.close();
  });

  afterAll(async () => {
    await handle?.close();
  }, isolatedDbTeardownTimeoutMs);

  async function agent(): Promise<Agent> {
    const id = randomUUID(), token = randomBytes(32).toString('base64url');
    const registered = await service.registerSession(host, {
      engine: 'codex', username: 'route-test', cwd: '/tmp/route-test', sessionId: id, bridgeToken: token,
      invocationKind: 'interactive', upstreamSessionId: randomUUID(), continuity: 'native',
      adapterProtocol: 'cxx-agent-listen-v1', adapterCapabilities: { execution_contract_version: 2 },
    });
    return { id, token, address: (registered.address as { address: string }).address };
  }

  async function post(as: Pick<Agent, 'token'>, sessionId: string, path: string, payload: Record<string, unknown> = {}) {
    const response = await app.inject({
      method: 'POST',
      url: `/host/agent-sessions/${sessionId}/agent-messaging/${path}`,
      headers: { 'x-agent-bridge-token': as.token },
      payload,
    });
    return { status: response.statusCode, body: JSON.parse(response.payload) as Body };
  }
  const own = (a: Agent, path: string, payload?: Record<string, unknown>) => post(a, a.id, path, payload);
  const messagesFrom = async (clientMessageId: string) =>
    handle.db.select().from(schema.agentBusMessages).where(eq(schema.agentBusMessages.clientMessageId, clientMessageId));

  describe('bridge credential', () => {
    it('answers self for the right token only', async () => {
      const a = await agent();
      const self = await own(a, 'self');
      expect(self.status).toBe(200);
      expect(JSON.stringify(self.body)).toContain(a.address);
      const wrong = await post({ token: randomBytes(32).toString('base64url') }, a.id, 'self');
      expect(wrong).toMatchObject({ status: 401, body: { code: 'agent_bridge_unauthorized' } });
      expect(JSON.stringify(wrong.body)).not.toContain(a.address);
    });

    it('refuses one session acting under another session id and writes nothing', async () => {
      const a = await agent(), b = await agent(), c = await agent();
      const clientMessageId = randomUUID();
      // b's valid token on a's URL: neither a nor b may send this way.
      const forged = await post(b, a.id, 'send', { to: c.address, content: 'impersonated', client_message_id: clientMessageId });
      expect(forged).toMatchObject({ status: 401, body: { code: 'agent_bridge_unauthorized' } });
      expect(await messagesFrom(clientMessageId)).toEqual([]);
      const read = await post(b, a.id, 'mailbox');
      expect(read.status).toBe(401);
    });

    it('refuses a malformed session id like an unknown one, without naming the real session', async () => {
      const a = await agent();
      const response = await post(a, 'not-a-session', 'self');
      expect(response).toMatchObject({ status: 401, body: { code: 'agent_bridge_unauthorized' } });
      expect(JSON.stringify(response.body)).not.toContain(a.address);
    });

    it('refuses every session of a host that was deactivated', async () => {
      const a = await agent();
      await owner.patch('hosts', host.id, { status: 'disabled' });
      try {
        expect(await own(a, 'self')).toMatchObject({ status: 403, body: { code: 'agent_bridge_host_inactive' } });
      } finally {
        await owner.patch('hosts', host.id, { status: 'active' });
      }
      expect((await own(a, 'self')).status).toBe(200);
    });

    it('refuses session routes while the fleet switch is off', async () => {
      const a = await agent();
      await owner.setting(AGENT_MESSAGING_ENABLED_KEY, '0');
      try {
        // 503, not 403: wrappers back off and keep their work instead of dropping the session.
        expect(await own(a, 'self')).toMatchObject({ status: 503, body: { code: 'agent_messaging_disabled' } });
        const clientMessageId = randomUUID();
        const b = { to: a.address, content: 'while off', client_message_id: clientMessageId };
        expect((await own(a, 'send', b)).status).toBe(503);
        expect(await messagesFrom(clientMessageId)).toEqual([]);
      } finally {
        await owner.setting(AGENT_MESSAGING_ENABLED_KEY, '1');
      }
    });

    it('runs the reboot routes only after the bridge check and validates their bodies', async () => {
      const a = await agent();
      expect(await post({ token: randomBytes(32).toString('base64url') }, a.id, 'reboot/status')).toMatchObject({
        status: 401,
        body: { code: 'agent_bridge_unauthorized' },
      });
      expect(await own(a, 'reboot/arm', { request_id: 'later' })).toMatchObject({ status: 422 });
      expect(await own(a, 'reboot/disarm', {})).toMatchObject({ status: 422 });
      expect(await own(a, 'reboot/status', { verbose: true })).toMatchObject({ status: 422 });
    });
  });

  describe('idempotent retries', () => {
    it('returns the stored message for a retried send and refuses the same id with changed content or metadata', async () => {
      const a = await agent(), b = await agent();
      const clientMessageId = randomUUID();
      const body = { to: b.address, content: 'first body', client_message_id: clientMessageId };
      const first = await own(a, 'send', body);
      expect(first.status).toBe(200);
      const id = (first.body.message as { id: string }).id;

      const retry = await own(a, 'send', body);
      expect(retry.status).toBe(200);
      expect((retry.body.message as { id: string }).id).toBe(id);

      const changed = await own(a, 'send', { ...body, content: 'second body' });
      expect(changed).toMatchObject({ status: 409, body: { code: 'agent_messaging_idempotency_conflict' } });
      const reclassed = await own(a, 'send', { ...body, delivery_class: 'coordination' });
      expect(reclassed).toMatchObject({ status: 409, body: { code: 'agent_messaging_idempotency_conflict' } });
      const asRequest = await own(a, 'send', { ...body, kind: 'request' });
      expect(asRequest).toMatchObject({ status: 409, body: { code: 'agent_messaging_idempotency_conflict' } });

      expect(await messagesFrom(clientMessageId)).toHaveLength(1);
      const stored = await own(a, 'message', { message_id: id });
      expect((stored.body.message as { content: string }).content).toBe('first body');
    });

    it('refuses a message to oneself', async () => {
      const a = await agent();
      const response = await own(a, 'send', { to: a.address, content: 'me', client_message_id: randomUUID() });
      expect(response).toMatchObject({ status: 422, body: { code: 'validation_failed' } });
    });

    it('returns the stored reply for a retried reply and refuses the same id with changed content', async () => {
      const a = await agent(), b = await agent();
      const sent = await own(a, 'send', { to: b.address, content: 'question', client_message_id: randomUUID() });
      const messageId = (sent.body.message as { id: string }).id;
      const clientMessageId = randomUUID();
      const reply = { message_id: messageId, content: 'answer', client_message_id: clientMessageId };
      const first = await own(b, 'reply', reply);
      expect(first.status).toBe(200);
      const again = await own(b, 'reply', reply);
      expect(again.status).toBe(200);
      expect((again.body.message as { id: string }).id).toBe((first.body.message as { id: string }).id);
      const changed = await own(b, 'reply', { ...reply, content: 'different answer' });
      expect(changed).toMatchObject({ status: 409, body: { code: 'agent_messaging_idempotency_conflict' } });
      expect(await messagesFrom(clientMessageId)).toHaveLength(1);
      // A sender cannot reply to a message on the recipient's behalf.
      const notMine = await own(a, 'reply', { message_id: messageId, content: 'x', client_message_id: randomUUID() });
      expect(notMine).toMatchObject({ status: 404, body: { code: 'agent_messaging_message_not_found' } });
    });
  });

  describe('delivery claim and acknowledgement', () => {
    it('claims a queued message, refuses a foreign claim id and acknowledges it once', async () => {
      const a = await agent(), b = await agent();
      const sent = await own(a, 'send', { to: b.address, content: 'deliver me', client_message_id: randomUUID() });
      const messageId = (sent.body.message as { id: string }).id;

      // The sender cannot take the recipient's delivery.
      const senderClaim = await own(a, 'deliveries/claim', { claim_id: randomUUID(), wait_seconds: 0 });
      expect(senderClaim.status).toBe(200);
      expect(senderClaim.body.delivery).toBeNull();

      const claimId = randomUUID();
      const claimed = await own(b, 'deliveries/claim', { claim_id: claimId, wait_seconds: 0 });
      expect(claimed.status).toBe(200);
      expect(claimed.body.delivery).toMatchObject({ message_id: messageId });

      const foreign = randomUUID();
      const badRenew = await own(b, `deliveries/${messageId}/renew`, { claim_id: foreign });
      expect(badRenew).toMatchObject({ status: 409, body: { code: 'agent_messaging_lease_lost' } });
      const badAck = await own(b, `deliveries/${messageId}/ack`, { claim_id: foreign, outcome: 'accepted' });
      expect(badAck).toMatchObject({ status: 409, body: { code: 'agent_messaging_lease_lost' } });
      const [stillClaimed] = await handle.db.select().from(schema.agentBusMessages).where(eq(schema.agentBusMessages.id, messageId));
      expect(stillClaimed).toMatchObject({ claimId, acceptedAt: null });

      expect((await own(b, `deliveries/${messageId}/renew`, { claim_id: claimId })).status).toBe(200);
      const ack = await own(b, `deliveries/${messageId}/ack`, { claim_id: claimId, outcome: 'accepted' });
      expect(ack.status).toBe(200);
      const [accepted] = await handle.db.select().from(schema.agentBusMessages).where(eq(schema.agentBusMessages.id, messageId));
      expect(accepted!.status).toBe('accepted');

      // Nothing else is waiting; a second claim returns no delivery and no blocker.
      const empty = await own(b, 'deliveries/claim', { claim_id: randomUUID(), wait_seconds: 0 });
      expect(empty.body.delivery).toBeNull();
      expect(empty.body.blocked).toBeUndefined();
    });

    it('returns the conversation without waiting when seconds is 0', async () => {
      const a = await agent(), b = await agent();
      const sent = await own(a, 'send', { to: b.address, content: 'hello', client_message_id: randomUUID() });
      const message = sent.body.message as { conversation_id: string; sequence: number };
      const waited = await own(a, 'wait', { conversation_id: message.conversation_id, after: message.sequence, seconds: 0 });
      expect(waited.status).toBe(200);
      expect(waited.body.messages).toEqual([]);
      const outsider = await agent();
      const peek = await own(outsider, 'wait', { conversation_id: message.conversation_id, seconds: 0 });
      // A third agent cannot read a conversation it is not part of.
      expect(peek).toMatchObject({ status: 404, body: { code: 'agent_messaging_conversation_not_found' } });
    });
  });
});

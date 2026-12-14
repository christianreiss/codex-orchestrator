import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import {
  adminEvents,
  agentBusAddresses,
  agentBusConversations,
  agentBusMessages,
  agentTaskResults,
} from '../../../src/db/schema.js';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { requestIdPlugin } from '../../../src/http/plugins/request-id.js';
import { registerAgentMessagingRoutes } from '../../../src/routes/agent-messaging/index.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { ownerRuntimeFor } from '../../../src/control-plane/state/runtime.js';
import { publishOwnerStateChanges, wsPublisher } from '../../../src/ws/publisher.js';
import { createDbFake, type DbFake } from '../../helpers/db-fake.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const MESSAGE_ID = '11111111-1111-4111-8111-111111111111';
const ADDRESS_ID = '22222222-2222-4222-8222-222222222222';
const PLAINTEXT = 'private agent message';
const CONVERSATION_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_CONVERSATION_ID = '44444444-4444-4444-8444-444444444444';
const OTHER_MESSAGE_ID = '55555555-5555-4555-8555-555555555555';
const RESULT_ID = '88888888-8888-4888-8888-888888888888';
const keyring = testKeyring();
const apps: Array<ReturnType<typeof Fastify>> = [];

const UNSET_MESSAGE_COLUMNS = [
  'replyToMessageId', 'redriveOfMessageId', 'senderName', 'targetName', 'requestedTarget', 'senderSessionId',
  'targetSessionId', 'presenceNoticeKey', 'coalesceKey', 'relatedWorkId', 'forwardedMessageId', 'forwardedEnc',
  'connectorGrantId', 'eventFirstAt', 'eventLastAt', 'digestId', 'supersededById', 'presentedAt', 'workKind',
  'taskResultStatus', 'leaseOwner', 'leaseUntil', 'claimId', 'ownerInstanceId', 'relayGeneration',
  'targetBindingGeneration', 'deliverySessionId', 'deliveryUpstreamSessionId', 'quotaEmulationWait', 'lastErrorCode',
  'lastErrorEnc', 'cancelRequestedAt', 'acceptedAt', 'ambiguousAt', 'deadAt', 'expiredAt', 'canceledAt',
];
/** A delivered message as the table holds it. */
function storedMessage(row: { id: string; content: string; conversationId?: string; senderAddressId?: string; targetAddressId?: string; kind?: string; createdAt?: string; dispatchOrder?: number }) {
  const { content, createdAt = '2026-07-31T00:00:01.000Z', ...rest } = row;
  return {
    dispatchOrder: 1, conversationId: CONVERSATION_ID, sequence: 1, senderAddressId: ADDRESS_ID, targetAddressId: ADDRESS_ID,
    sourceEngine: 'codex', targetEngine: 'codex', kind: 'message', deliveryClass: 'information', deliveryTiming: 'after_turn',
    awaitingPresence: 0, eventCount: 1, executionContractVersion: 1, executionVersion: 1, ownershipMode: 'connection',
    contentEnc: encrypt(content, keyring), contentBytes: Buffer.byteLength(content), clientMessageId: row.id,
    status: 'completed', attempts: 1, nextAttemptAt: createdAt, expiresAt: '2026-08-31T00:00:00.000Z', completedAt: createdAt,
    ...Object.fromEntries(UNSET_MESSAGE_COLUMNS.map((name) => [name, null])),
    createdAt, updatedAt: createdAt, ...rest,
  };
}

function seedDb(): DbFake {
  const db = createDbFake();
  db.tables.set(agentBusMessages, [storedMessage({ id: MESSAGE_ID, content: PLAINTEXT })]);
  db.tables.set(agentBusAddresses, [
    {
      id: ADDRESS_ID,
      address: 'agent:test-address',
      launchName: null,
      displayAlias: null,
      hostId: 7,
      engine: 'codex',
      username: 'tester',
      cwd: '/tmp/test',
      cwdHash: 'a'.repeat(64),
      enabled: 1,
      currentSessionId: null,
      lastUpstreamSessionId: null,
      bindingGeneration: 1,
      continuity: 'native',
      adapterProtocol: null,
      adapterCapabilities: null,
      readiness: 'offline',
      receiveHeartbeatAt: null,
      lastSeenAt: '2026-07-31T00:00:00.000Z',
      archivedAt: null,
      createdAt: '2026-07-31T00:00:00.000Z',
      updatedAt: '2026-07-31T00:00:00.000Z',
    },
  ]);
  return db;
}

async function buildApp(db: DbFake = seedDb()) {
  const app = Fastify({ logger: false });
  apps.push(app);
  await app.register(requestIdPlugin);
  await app.register(envelopePlugin);
  app.decorate('requireAdmin', async (req: import('fastify').FastifyRequest) => {
    req.admin = {
      user: { id: 7, accessLevel: 'owner', active: 1 } as never,
      session: { id: 1 } as never,
    };
  });
  app.decorate('resolveAdmin', async () => null);
  await registerAgentMessagingRoutes(app, {
    db: db as never,
    env: loadTestEnv(),
    keyring,
  } as RouteContext);
  return { app, db };
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe('Agent Messaging admin route presentation', () => {
  it('returns revealed plaintext with no-store headers and an audit-only event', async () => {
    const { app, db } = await buildApp();
    const observed: string[] = [];
    const unsubscribe = wsPublisher.subscribe((event) => observed.push(event.type));

    try {
      const response = await app.inject({
        method: 'POST',
        url: `/admin/agent-messaging/messages/${MESSAGE_ID}/reveal`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ message_id: MESSAGE_ID, content: PLAINTEXT });
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers.pragma).toBe('no-cache');
      expect(observed).not.toContain('agent_messaging.message.revealed');
      expect(db.tables.get(adminEvents)).toEqual([
        expect.objectContaining({
          type: 'agent_messaging.message.revealed',
          payload: { message_id: MESSAGE_ID, admin_user_id: 7 },
        }),
      ]);
    } finally {
      unsubscribe();
    }
  });

  it('reads a conversation transcript with decoded bodies and one audit row per read', async () => {
    const db = seedDb();
    db.tables.set(agentBusMessages, [
      storedMessage({ id: MESSAGE_ID, conversationId: CONVERSATION_ID, senderAddressId: ADDRESS_ID, targetAddressId: ADDRESS_ID, kind: 'message', createdAt: '2026-07-31T00:00:01.000Z', content: PLAINTEXT }),
      storedMessage({ id: OTHER_MESSAGE_ID, dispatchOrder: 2, conversationId: OTHER_CONVERSATION_ID, senderAddressId: ADDRESS_ID, targetAddressId: ADDRESS_ID, kind: 'message', createdAt: '2026-07-31T00:00:02.000Z', content: 'other conversation' }),
    ]);
    db.tables.set(agentTaskResults, [
      { id: RESULT_ID, messageId: MESSAGE_ID, claimId: 'claim-1', status: 'succeeded', bodySha256: 'b'.repeat(64), createdAt: '2026-07-31T00:00:03.000Z', bodyEnc: encrypt(JSON.stringify({ status: 'succeeded', summary: 'done' }), keyring) },
    ]);
    const { app } = await buildApp(db);
    const observed: string[] = [];
    const unsubscribe = wsPublisher.subscribe((event) => observed.push(event.type));

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/admin/agent-messaging/messages/read',
        payload: { conversation_id: CONVERSATION_ID, limit: 50 },
      });

      expect(response.statusCode).toBe(200);
      const messages = response.json().messages as Array<Record<string, unknown>>;
      expect(messages).toEqual([expect.objectContaining({
        id: MESSAGE_ID,
        content: PLAINTEXT,
        task_results: [expect.objectContaining({ claim_id: 'claim-1', task_result: { status: 'succeeded', summary: 'done' } })],
      })]);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(observed).not.toContain('agent_messaging.messages.revealed');
      expect(db.tables.get(adminEvents)).toEqual([
        expect.objectContaining({
          type: 'agent_messaging.messages.revealed',
          payload: { conversation_id: CONVERSATION_ID, message_id: null, participant: null, count: 1, admin_user_id: 7 },
        }),
      ]);
    } finally {
      unsubscribe();
    }
  });

  it('keeps the listing content-free and rejects unknown read fields', async () => {
    const { app, db } = await buildApp();

    const listing = await app.inject({ method: 'GET', url: '/admin/agent-messaging/messages' });
    expect(listing.statusCode).toBe(200);
    expect(JSON.stringify(listing.json())).not.toContain(PLAINTEXT);

    const unknown = await app.inject({ method: 'POST', url: '/admin/agent-messaging/messages/read', payload: { include: 'all' } });
    expect(unknown.statusCode).toBe(422);
    expect(db.tables.get(adminEvents) ?? []).toEqual([]);
  });

  it('hides service conversations unless asked and returns nothing for an unknown participant', async () => {
    const SERVER = '00000000-0000-4000-8000-000000000001';
    const ALISSA = '66666666-6666-4666-8666-666666666666';
    const MARIETTA = '77777777-7777-4777-8777-777777777777';
    const db = seedDb();
    const address = (id: string, launchName: string | null, engine = 'claude') => ({
      ...(db.tables.get(agentBusAddresses)![0] as Record<string, unknown>),
      id, address: `agent:${id}`, launchName, displayAlias: null, engine,
    });
    db.tables.set(agentBusAddresses, [address(SERVER, null, 'server'), address(ALISSA, 'Alissa'), address(MARIETTA, 'Marietta', 'codex')]);
    const conversation = (id: string, a: string, b: string, at: string) => ({
      id, addressAId: a, addressBId: b, createdByAddressId: a, status: 'open', nextSequence: 2, createdAt: at, lastActivityAt: at, canceledAt: null, canceledBy: null, cancelReason: null, updatedAt: at,
    });
    db.tables.set(agentBusConversations, [
      conversation(CONVERSATION_ID, ALISSA, MARIETTA, '2026-07-31T00:00:03.000Z'),
      conversation(OTHER_CONVERSATION_ID, SERVER, MARIETTA, '2026-07-31T00:00:02.000Z'),
    ]);
    db.tables.set(agentBusMessages, [
      storedMessage({ id: MESSAGE_ID, conversationId: CONVERSATION_ID, senderAddressId: MARIETTA, targetAddressId: ALISSA, kind: 'message', createdAt: '2026-07-31T00:00:03.000Z', content: PLAINTEXT }),
      storedMessage({ id: OTHER_MESSAGE_ID, dispatchOrder: 2, conversationId: OTHER_CONVERSATION_ID, senderAddressId: SERVER, targetAddressId: MARIETTA, kind: 'notice', createdAt: '2026-07-31T00:00:02.000Z', content: 'lease expired' }),
    ]);
    const { app } = await buildApp(db);
    const ids = async (url: string) => ((await app.inject({ method: 'GET', url })).json().conversations as Array<{ id: string }>).map((c) => c.id);

    expect(await ids('/admin/agent-messaging/conversations')).toEqual([CONVERSATION_ID]);
    expect(await ids('/admin/agent-messaging/conversations?include_service=1')).toEqual([CONVERSATION_ID, OTHER_CONVERSATION_ID]);
    // Either side of a conversation matches the filter.
    expect(await ids('/admin/agent-messaging/conversations?participant=alissa')).toEqual([CONVERSATION_ID]);
    expect(await ids('/admin/agent-messaging/conversations?participant=marietta&include_service=1')).toEqual([CONVERSATION_ID, OTHER_CONVERSATION_ID]);
    expect(await ids('/admin/agent-messaging/conversations?participant=nobody')).toEqual([]);

    const read = async (payload: Record<string, unknown>) =>
      ((await app.inject({ method: 'POST', url: '/admin/agent-messaging/messages/read', payload })).json().messages as Array<{ id: string }>).map((m) => m.id);
    expect(await read({ participant: 'nobody' })).toEqual([]);
    expect(await read({})).toEqual([MESSAGE_ID]);
    expect(await read({ include_service: true })).toEqual([MESSAGE_ID, OTHER_MESSAGE_ID]);
    expect(await read({ conversation_id: OTHER_CONVERSATION_ID })).toEqual([OTHER_MESSAGE_ID]);
  });

  it("lists a wake-up conversation ('active') under the open filter", async () => {
    const db = seedDb();
    const at = '2026-07-31T00:00:01.000Z';
    db.tables.set(agentBusConversations, [{ id: CONVERSATION_ID, addressAId: ADDRESS_ID, addressBId: ADDRESS_ID, createdByAddressId: ADDRESS_ID, status: 'active', nextSequence: 2, createdAt: at, lastActivityAt: at, canceledAt: null, canceledBy: null, cancelReason: null, updatedAt: at }]);
    const { app } = await buildApp(db);
    const list = async (url: string) => (await app.inject({ method: 'GET', url })).json().conversations as Array<{ id: string }>;
    expect((await list('/admin/agent-messaging/conversations?status=open')).map((c) => c.id)).toEqual([CONVERSATION_ID]);
    expect(await list('/admin/agent-messaging/conversations?status=canceled')).toEqual([]);
  });

  it('tells the console which operator actions the server would accept', async () => {
    const CANCELED_CONVERSATION = '99999999-9999-4999-8999-999999999999';
    const db = seedDb();
    const conversation = (id: string, status: string) => ({
      id, addressAId: ADDRESS_ID, addressBId: ADDRESS_ID, createdByAddressId: ADDRESS_ID, status, nextSequence: 2,
      createdAt: '2026-07-31T00:00:01.000Z', lastActivityAt: '2026-07-31T00:00:01.000Z', canceledAt: null, canceledBy: null, cancelReason: null, updatedAt: '2026-07-31T00:00:01.000Z',
    });
    db.tables.set(agentBusConversations, [conversation(CONVERSATION_ID, 'open'), conversation(CANCELED_CONVERSATION, 'canceled')]);
    const dead = (id: string, extra: Record<string, unknown> = {}) => ({
      ...storedMessage({ id, content: 'x' }), status: 'dead', kind: 'request', workKind: 'request', lastErrorCode: 'native_transcript_missing', ...extra,
    });
    const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', D = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    db.tables.set(agentBusMessages, [
      dead(A, { dispatchOrder: 1 }),
      dead(B, { dispatchOrder: 2, conversationId: CANCELED_CONVERSATION }),
      dead(C, { dispatchOrder: 3, connectorGrantId: 'grant' }),
      dead(D, { dispatchOrder: 4, kind: 'schedule', workKind: null, lastErrorCode: 'relay_instance_lost' }),
    ]);
    const { app } = await buildApp(db);
    const listed = (await app.inject({ method: 'GET', url: '/admin/agent-messaging/messages' })).json().messages as Array<{ id: string; redrivable: boolean; needs_fresh_start: boolean }>;
    const by = (id: string) => listed.find((m) => m.id === id)!;
    expect([by(A).redrivable, by(A).needs_fresh_start]).toEqual([true, true]);
    expect(by(B).redrivable).toBe(false);
    expect(by(C).redrivable).toBe(false);
    expect([by(D).redrivable, by(D).needs_fresh_start]).toEqual([false, false]);
  });

  it('announces an alias once, as a state change of the owner, while persisting the route audit', async () => {
    const { app, db } = await buildApp();
    const observed: unknown[] = [];
    const unsubscribe = wsPublisher.subscribe((event) => observed.push([event.type, event.payload]));
    const stopOwnerEvents = publishOwnerStateChanges(ownerRuntimeFor(db as never)!);

    try {
      const response = await app.inject({
        method: 'PATCH',
        url: `/admin/agent-messaging/addresses/${ADDRESS_ID}`,
        payload: { alias: 'build' },
      });

      expect(response.statusCode).toBe(200);
      // The console rereads by table (frontend/src/lib/ws/events.ts), so the route's audit must not go out as well.
      expect(observed).toEqual([
        ['control_state.changed', { tables: ['agentBusAddresses'], authorization_mode_changed: false }],
      ]);
      expect(db.tables.get(agentBusAddresses)![0]).toMatchObject({ displayAlias: 'agent:build' });
      expect(db.tables.get(adminEvents)).toEqual([
        expect.objectContaining({
          type: 'agent_messaging.address.changed',
          payload: { address_id: ADDRESS_ID, alias: 'build', admin_user_id: 7 },
        }),
      ]);
    } finally {
      stopOwnerEvents();
      unsubscribe();
    }
  });
});

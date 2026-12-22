/**
 * The external client REST surface (`/external/v1`, docs/external-clients.md)
 * over the real ExternalClientsService and the in-memory control-plane owner.
 * Focus: who gets in, what a refusal looks like on the wire, and that a refused
 * call changes nothing. `buildRouteApp` lets every admin call through, so the
 * admin routes here only set up clients; their guard is tested elsewhere.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { externalErrorCode, registerExternalClientRoutes } from '../../../src/routes/external/index.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { clearExternalRoomIndex } from '../../../src/services/external-clients/room-index.js';
import { ExternalBridge } from '../../../src/services/external-clients/bridge.js';
import { adminEvents, externalClients } from '../../../src/db/schema.js';
import { ForbiddenError, ValidationError } from '../../../src/http/errors.js';
import { buildRouteApp } from '../../helpers/build-route-app.js';
import { memoryOwner, persisted, type MemoryOwner } from '../../helpers/memory-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const at = '2026-12-01T00:00:00.000Z';
const open: Array<{ app: FastifyInstance; owner: MemoryOwner }> = [];
afterEach(async () => {
  for (const { app, owner } of open.splice(0)) {
    await app.close();
    owner.close();
  }
  clearExternalRoomIndex();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function host(id: number, fqdn: string, internalRole: string | null, engines: string) {
  return {
    id,
    fqdn,
    status: 'active',
    secure: 1,
    engines,
    apiKey: `fixture-${id}`,
    apiKeyHash: `fixture-hash-${id}`,
    expiresAt: null,
    insecureEnabledUntil: null,
    wrapperVersion: '0.9.129',
    internalRole,
    createdAt: at,
    updatedAt: at,
  };
}

interface ClientView {
  id: string;
  name: string;
  address: string | null;
  enabled: boolean;
  key_prefix: string;
}
type Method = 'GET' | 'POST';
type Injected = Awaited<ReturnType<FastifyInstance['inject']>>;

async function harness(options: { messaging?: boolean; externalHost?: boolean } = {}) {
  const owner = memoryOwner({
    versions: [{ name: 'agent_messaging_enabled', version: options.messaging === false ? '0' : '1', updatedAt: at }],
    hosts: [
      host(1, 'fixture', null, 'claude'),
      ...(options.externalHost === false ? [] : [host(2, 'external.internal', 'external', 'external')]),
    ],
  });
  const app = await buildRouteApp();
  open.push({ app, owner });
  const ctx: RouteContext = { db: owner.db, env: loadTestEnv(), keyring: testKeyring() };
  await registerExternalClientRoutes(app, ctx);
  await app.ready();

  /** Admin routes answer in the standard envelope; `data` carries the body. */
  const admin = async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
    const res = await app.inject({ method, url, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, raw: res.body, body: (res.json() as { data: Record<string, unknown> }).data };
  };
  const create = async (name: string, extra: object = {}) => {
    const { status, body } = await admin('POST', '/admin/external-clients', { name, ...extra });
    expect(status).toBe(200);
    return body as unknown as { client: ClientView; key: string };
  };
  const call = (authorization: string | null, method: Method, url: string, payload?: unknown): Promise<Injected> =>
    app.inject({
      method,
      url,
      headers: authorization === null ? {} : { authorization },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  const as = (key: string) => (method: Method, url: string, payload?: unknown) => call(`Bearer ${key}`, method, url, payload);
  /** Registers the client's session (first authenticated call) and returns its bus address. */
  const addressOf = async (key: string, name: string) => {
    expect((await as(key)('POST', '/external/v1/heartbeat', {})).statusCode).toBe(200);
    const clients = (await admin('GET', '/admin/external-clients')).body.clients as ClientView[];
    return clients.find((c) => c.name === name)!.address!;
  };
  return { app, owner, admin, create, call, as, addressOf };
}

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const errorOf = (res: Injected) => ({ status: res.statusCode, ...(res.json() as { error: { code: string; message: string } }).error });

describe('external client authentication', () => {
  it('answers every unusable key with the same 401 key_invalid body', async () => {
    const h = await harness();
    const { key } = await h.create('Ruth');
    const attempts = [
      null,
      'Bearer ',
      'Bearer sk-not-an-external-key',
      `Bearer cxe_${'A'.repeat(43)}`,
      `Bearer ${key}x`,
      `Basic ${Buffer.from(`user:${key}`).toString('base64')}`,
    ];
    for (const authorization of attempts) {
      const res = await h.call(authorization, 'POST', '/external/v1/heartbeat', {});
      expect(errorOf(res)).toEqual({ status: 401, code: 'key_invalid', message: 'Unknown client key' });
    }
    // None of them registered a session or a poll for the client.
    const [row] = persisted(h.owner.fake, externalClients);
    expect([row!.sessionId ?? null, row!.addressId ?? null, row!.lastPollAt ?? null]).toEqual([null, null, null]);
    expect(h.owner.state.snapshot().sessions.all().filter((s) => s.hostId === 2)).toEqual([]);
  });

  it('accepts the bare key without the Bearer scheme, as parseBearer allows', async () => {
    const h = await harness();
    const { key } = await h.create('Ruth');
    expect((await h.call(key, 'POST', '/external/v1/heartbeat', {})).statusCode).toBe(200);
  });

  it('shuts a client out on its very next call once disabled, and lets it back when enabled', async () => {
    const h = await harness();
    const { key, client } = await h.create('Ruth');
    const ruth = h.as(key);
    expect((await ruth('POST', '/external/v1/heartbeat', {})).statusCode).toBe(200);
    expect((await h.admin('PATCH', `/admin/external-clients/${client.id}`, { enabled: false })).status).toBe(200);
    for (const [method, url] of [
      ['GET', '/external/v1/inbox?wait=0'],
      ['POST', '/external/v1/heartbeat'],
      ['GET', '/external/v1/rooms'],
    ] as const) {
      expect(errorOf(await ruth(method, url, method === 'POST' ? {} : undefined))).toEqual({
        status: 403,
        code: 'client_disabled',
        message: 'This client is disabled',
      });
    }
    await h.admin('PATCH', `/admin/external-clients/${client.id}`, { enabled: true });
    expect((await ruth('POST', '/external/v1/heartbeat', {})).statusCode).toBe(200);
  });

  it('ends the old key at once when the key is rotated', async () => {
    const h = await harness();
    const { key: oldKey, client } = await h.create('Ruth');
    expect((await h.as(oldKey)('POST', '/external/v1/heartbeat', {})).statusCode).toBe(200);
    const rotated = await h.admin('POST', `/admin/external-clients/${client.id}/rotate-key`);
    const newKey = rotated.body.key as string;
    expect(newKey).toMatch(/^cxe_/);
    expect(newKey).not.toBe(oldKey);
    expect(errorOf(await h.as(oldKey)('POST', '/external/v1/heartbeat', {})).code).toBe('key_invalid');
    expect((await h.as(newKey)('POST', '/external/v1/heartbeat', {})).statusCode).toBe(200);
  });

  it('refuses the key of a deleted client', async () => {
    const h = await harness();
    const { key, client } = await h.create('Ruth');
    expect((await h.as(key)('POST', '/external/v1/heartbeat', {})).statusCode).toBe(200);
    expect((await h.admin('DELETE', `/admin/external-clients/${client.id}`)).status).toBe(200);
    expect(errorOf(await h.as(key)('POST', '/external/v1/heartbeat', {})).code).toBe('key_invalid');
    expect(persisted(h.owner.fake, externalClients)).toEqual([]);
  });

  it('never exposes the key hash or bridge secret, and records the key in no admin event', async () => {
    const h = await harness();
    const created = await h.admin('POST', '/admin/external-clients', { name: 'Ruth', trust: 'operator' });
    const key = created.body.key as string;
    const clientId = (created.body.client as ClientView).id;
    await h.admin('PATCH', `/admin/external-clients/${clientId}`, { description: 'Tower' });
    const rotated = await h.admin('POST', `/admin/external-clients/${clientId}/rotate-key`);
    const listed = await h.admin('GET', '/admin/external-clients');
    const [row] = persisted(h.owner.fake, externalClients);
    const secrets = [String(row!.keyHash), String(row!.bridgeSecret)];
    for (const body of [created.raw, rotated.raw, listed.raw]) for (const secret of secrets) expect(body).not.toContain(secret);
    expect(listed.raw).not.toContain(key);
    expect(listed.raw).not.toContain(rotated.body.key as string);
    const events = JSON.stringify(persisted(h.owner.fake, adminEvents));
    expect(events).toContain('external_client.key_rotated');
    for (const secret of [key, rotated.body.key as string, ...secrets]) expect(events).not.toContain(secret);
  });
});

describe('external client provisioning failures', () => {
  it('reports a server without the external host as 503, not as a crash', async () => {
    const h = await harness({ externalHost: false });
    const { key } = await h.create('Ruth');
    expect(errorOf(await h.as(key)('POST', '/external/v1/heartbeat', {}))).toMatchObject({
      status: 503,
      code: 'external_host_missing',
    });
  });

  it('reports disabled agent messaging as 503 messaging_disabled', async () => {
    const h = await harness({ messaging: false });
    const { key } = await h.create('Ruth');
    expect(errorOf(await h.as(key)('GET', '/external/v1/inbox?wait=0'))).toMatchObject({
      status: 503,
      code: 'messaging_disabled',
    });
  });

  it('hides an unexpected failure behind a generic 500 body', async () => {
    const h = await harness();
    const { key } = await h.create('Ruth');
    vi.spyOn(ExternalBridge.prototype, 'heartbeat').mockRejectedValueOnce(
      new Error('connect ECONNREFUSED 10.0.0.7:3306 user=orchestrator'),
    );
    const res = await h.as(key)('POST', '/external/v1/heartbeat', {});
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'server_error', message: 'Internal error' } });
    expect(res.body).not.toContain('ECONNREFUSED');
  });

  it('reports a service validation error as 400 and an undocumented 403 as call_forbidden', async () => {
    const h = await harness();
    const { key } = await h.create('Ruth');
    vi.spyOn(ExternalBridge.prototype, 'heartbeat')
      .mockRejectedValueOnce(new ValidationError('content: too long'))
      .mockRejectedValueOnce(new ForbiddenError('Host is not allowed', 'host_forbidden'));
    expect(errorOf(await h.as(key)('POST', '/external/v1/heartbeat', {}))).toEqual({
      status: 400,
      code: 'validation_failed',
      message: 'content: too long',
    });
    expect(errorOf(await h.as(key)('POST', '/external/v1/heartbeat', {}))).toEqual({
      status: 403,
      code: 'call_forbidden',
      message: 'Host is not allowed',
    });
  });

  it('maps internal error codes to the documented external ones', () => {
    expect(externalErrorCode(404, 'agent_messaging_address_not_found')).toBe('recipient_not_found');
    expect(externalErrorCode(404, 'agent_messaging_message_not_found')).toBe('message_not_found');
    expect(externalErrorCode(409, 'agent_messaging_idempotency_conflict')).toBe('idempotency_conflict');
    for (const code of ['client_disabled', 'call_forbidden', 'scope_not_granted']) expect(externalErrorCode(403, code)).toBe(code);
    expect(externalErrorCode(403, 'agent_messaging_scope_denied')).toBe('call_forbidden');
    expect(externalErrorCode(409, 'work_not_delivered')).toBe('work_not_delivered');
  });
});

describe('external client rate limit', () => {
  it('allows 120 calls a minute per client, answers the next with 429 and Retry-After, and resets', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T10:00:00Z'));
    const h = await harness();
    const ruth = h.as((await h.create('Ruth')).key);
    const vera = h.as((await h.create('Vera')).key);
    // Malformed calls count too: the limit protects the server, not the bus.
    for (let i = 0; i < 120; i++) expect((await ruth('POST', '/external/v1/inbox/ack', {})).statusCode).toBe(400);
    vi.setSystemTime(new Date('2026-12-01T10:00:20Z'));
    const limited = await ruth('POST', '/external/v1/inbox/ack', {});
    expect(errorOf(limited)).toEqual({ status: 429, code: 'rate_limited', message: 'Too many requests' });
    expect(limited.headers['retry-after']).toBe('40');
    // Polls are not counted (a bad room poll still gets its own 400, not 429),
    // and another client has its own window.
    expect((await ruth('GET', '/external/v1/inbox?wait=0')).statusCode).toBe(200);
    expect(errorOf(await ruth('GET', '/external/v1/rooms/changes?after=-1')).code).toBe('validation_failed');
    expect((await vera('POST', '/external/v1/heartbeat', {})).statusCode).toBe(200);
    vi.setSystemTime(new Date('2026-12-01T10:01:00Z'));
    expect((await ruth('POST', '/external/v1/heartbeat', {})).statusCode).toBe(200);
  });
});

describe('external client request validation', () => {
  it('answers malformed bodies with 400 validation_failed naming the field', async () => {
    const h = await harness();
    const ruth = h.as((await h.create('Ruth')).key);
    const cases: Array<[string, unknown, RegExp]> = [
      ['/external/v1/send', { client_message_id: 'nope', to: 'agent:x', content: 'hi' }, /^client_message_id: /],
      ['/external/v1/send', { client_message_id: id(1), to: '', content: 'hi' }, /^to: /],
      ['/external/v1/send', { client_message_id: id(1), to: 'agent:x', content: 'hi', ttl_seconds: 59 }, /^ttl_seconds: /],
      ['/external/v1/send', { client_message_id: id(1), to: 'agent:x', content: 'hi', delivery_class: 'urgent' }, /^delivery_class: /],
      ['/external/v1/reply', { client_message_id: id(1), content: 'hi' }, /^reply_to: /],
      ['/external/v1/result', { work_id: id(1), status: 'done' }, /^status: /],
      ['/external/v1/result', { work_id: id(1), status: 'failed', content: 'x'.repeat(4097) }, /^content: /],
      ['/external/v1/inbox/ack', { message_ids: [] }, /^message_ids: /],
      ['/external/v1/inbox/ack', { message_ids: Array.from({ length: 21 }, (_, n) => id(n)) }, /^message_ids: /],
      ['/external/v1/heartbeat', { claim_id: 7 }, /^claim_id: /],
      ['/external/v1/rooms/send', { client_request_id: id(1), room_id: id(2), content: 'hi', extra: 1 }, /Unrecognized key/],
      ['/external/v1/rooms/send', { client_request_id: id(1), room_id: 'room', content: 'hi' }, /^room_id: /],
    ];
    for (const [url, body, message] of cases) {
      const error = errorOf(await ruth('POST', url, body));
      expect(error, url).toMatchObject({ status: 400, code: 'validation_failed' });
      expect(error.message, `${url} ${JSON.stringify(body).slice(0, 80)}`).toMatch(message);
    }
  });

  it('validates query and path parameters before reaching the bus', async () => {
    const h = await harness();
    const ruth = h.as((await h.create('Ruth')).key);
    const refused: Array<[string, string]> = [
      ['/external/v1/agents?scope=host', 'scope must be fleet or project'],
      ['/external/v1/rooms/changes?after=-1', 'after must be a non-negative integer'],
      ['/external/v1/rooms/changes?after=1.5', 'after must be a non-negative integer'],
      [`/external/v1/rooms/${id(9)}/events?limit=0`, 'limit must be 1-100'],
      [`/external/v1/rooms/${id(9)}/events?limit=101`, 'limit must be 1-100'],
      [`/external/v1/rooms/${id(9)}/events?limit=ten`, 'limit must be 1-100'],
    ];
    for (const [url, message] of refused) expect(errorOf(await ruth('GET', url)), url).toEqual({ status: 400, code: 'validation_failed', message });
    expect(errorOf(await ruth('GET', '/external/v1/rooms/not-a-room/events'))).toMatchObject({ status: 400, code: 'validation_failed' });
  });

  it('refuses oversized and empty room posts before reaching the room', async () => {
    const h = await harness();
    const ruth = h.as((await h.create('Ruth')).key);
    const post = (content: string) => ruth('POST', '/external/v1/rooms/send', { client_request_id: id(1), room_id: id(2), content });
    expect(errorOf(await post('   '))).toEqual({ status: 400, code: 'validation_failed', message: 'content must not be empty' });
    expect(errorOf(await post('x'.repeat(30_000)))).toMatchObject({ status: 413, code: 'content_too_large' });
  });
});

describe('external client messaging', () => {
  it('delivers a message once per client_message_id and refuses a changed retry', async () => {
    const h = await harness();
    const ruth = h.as((await h.create('Ruth')).key);
    const veraKey = (await h.create('Vera')).key;
    const vera = h.as(veraKey);
    const to = await h.addressOf(veraKey, 'Vera');
    const body = { client_message_id: id(11), to, content: 'Status of plan 33?', delivery_class: 'coordination' };

    const first = await ruth('POST', '/external/v1/send', body);
    expect(first.statusCode).toBe(200);
    const sent = (first.json() as { ok: boolean; message: { id: string } }).message;
    const again = await ruth('POST', '/external/v1/send', body);
    expect((again.json() as { message: { id: string } }).message.id).toBe(sent.id);
    expect(h.owner.state.snapshot().messages.all().filter((m) => m.targetAddressId === to.slice('agent:'.length))).toHaveLength(1);

    expect(errorOf(await ruth('POST', '/external/v1/send', { ...body, content: 'Something else' }))).toMatchObject({
      status: 409,
      code: 'idempotency_conflict',
    });

    const inbox = (await vera('GET', '/external/v1/inbox?wait=0')).json() as {
      messages: Array<{ message_id: string; content: string; expects_reply: boolean; sender: { name: string; trust: string } }>;
      claim_id: string | null;
    };
    expect(inbox.messages).toHaveLength(1);
    expect(inbox.messages[0]).toMatchObject({
      message_id: sent.id,
      content: 'Status of plan 33?',
      expects_reply: true,
      sender: { name: 'Ruth', trust: 'untrusted' },
    });
    expect(inbox.claim_id).toEqual(expect.any(String));
  });

  it('names the conversation a second send could have continued', async () => {
    const h = await harness();
    const ruth = h.as((await h.create('Ruth')).key);
    const veraKey = (await h.create('Vera')).key;
    const to = await h.addressOf(veraKey, 'Vera');
    const send = async (n: number, extra: object = {}) =>
      (await ruth('POST', '/external/v1/send', { client_message_id: id(n), to, content: `Message ${n}`, ...extra })).json() as {
        message: { conversation_id: string };
        open_conversation?: { conversation_id: string };
        conversation_hint?: string;
      };

    const first = await send(51);
    expect(first).not.toHaveProperty('open_conversation');
    const second = await send(52);
    expect(second.message.conversation_id).not.toBe(first.message.conversation_id);
    expect(second.open_conversation?.conversation_id).toBe(first.message.conversation_id);
    expect(second.conversation_hint).toContain(first.message.conversation_id);
    const third = await send(53, { conversation_id: first.message.conversation_id });
    expect(third.message.conversation_id).toBe(first.message.conversation_id);
    expect(third).not.toHaveProperty('open_conversation');
  });

  it("does not let a client acknowledge or answer another client's message", async () => {
    const h = await harness();
    const ruthKey = (await h.create('Ruth')).key;
    const ruth = h.as(ruthKey);
    const veraKey = (await h.create('Vera')).key;
    const vera = h.as(veraKey);
    const mallory = h.as((await h.create('Mallory')).key);
    await h.addressOf(ruthKey, 'Ruth');
    const to = await h.addressOf(veraKey, 'Vera');
    const sent = (await ruth('POST', '/external/v1/send', { client_message_id: id(21), to, content: 'For Vera only' })).json() as {
      message: { id: string };
    };
    const messageId = sent.message.id;
    // Vera holds the delivery.
    expect(((await vera('GET', '/external/v1/inbox?wait=0')).json() as { messages: unknown[] }).messages).toHaveLength(1);
    const before = h.owner.state.snapshot().messages.get(messageId)!;
    expect(before.status).toBe('leased');

    const ack = (await mallory('POST', '/external/v1/inbox/ack', { message_ids: [messageId] })).json() as {
      acked: string[];
      unknown: string[];
    };
    expect(ack).toMatchObject({ acked: [], unknown: [messageId] });
    expect(h.owner.state.snapshot().messages.get(messageId)).toMatchObject({ status: 'leased', claimId: before.claimId });

    const reply = await mallory('POST', '/external/v1/reply', { client_message_id: id(22), reply_to: messageId, content: 'Gotcha' });
    expect(errorOf(reply)).toEqual({ status: 404, code: 'message_not_found', message: 'Message not found' });
    const work = await mallory('POST', '/external/v1/result', { work_id: messageId, status: 'succeeded' });
    // The same answer as for a message that does not exist: nothing tells Mallory it is there.
    expect(errorOf(work)).toEqual({ status: 404, code: 'message_not_found', message: 'Work message not found' });
    expect(h.owner.state.snapshot().messages.get(messageId)).toMatchObject({ status: 'leased', claimId: before.claimId });

    // Vera's own acknowledgement still works and is idempotent.
    const own = (await vera('POST', '/external/v1/inbox/ack', { message_ids: [messageId] })).json() as { acked: string[] };
    expect(own.acked).toEqual([messageId]);
    expect(((await vera('POST', '/external/v1/inbox/ack', { message_ids: [messageId] })).json() as { acked: string[] }).acked).toEqual([
      messageId,
    ]);
  });

  it('reports an unknown recipient as recipient_not_found', async () => {
    const h = await harness();
    const ruth = h.as((await h.create('Ruth')).key);
    expect(
      errorOf(await ruth('POST', '/external/v1/send', { client_message_id: id(31), to: `agent:${id(404)}`, content: 'hello' })),
    ).toMatchObject({ status: 404, code: 'recipient_not_found' });
  });

  it('reports a result for unknown work as message_not_found', async () => {
    const h = await harness();
    const ruth = h.as((await h.create('Ruth')).key);
    expect(errorOf(await ruth('POST', '/external/v1/result', { work_id: id(41), status: 'succeeded' }))).toMatchObject({
      status: 404,
      code: 'message_not_found',
    });
  });

  it('refuses the project agent list to a client without a project view', async () => {
    const h = await harness();
    const ruth = h.as((await h.create('Ruth')).key);
    expect(errorOf(await ruth('GET', '/external/v1/agents?scope=project'))).toEqual({
      status: 403,
      code: 'scope_not_granted',
      message: 'This client has no project view',
    });
    expect((await ruth('GET', '/external/v1/agents?scope=fleet&limit=5&offset=0&include_offline=false')).statusCode).toBe(200);
  });

  it('gives a client without a seat no rooms, 404 for an unknown room and no way to post there', async () => {
    const h = await harness();
    const ruth = h.as((await h.create('Ruth')).key);
    expect((await ruth('GET', '/external/v1/rooms?offset=x')).json()).toMatchObject({ rooms: [], next_offset: null });
    expect(errorOf(await ruth('GET', `/external/v1/rooms/${id(51)}/events`))).toMatchObject({ status: 404, code: 'room_not_found' });
    expect(
      errorOf(await ruth('POST', '/external/v1/rooms/send', { client_request_id: id(52), room_id: id(51), content: 'hello' })),
    ).toMatchObject({ status: 404, code: 'room_not_found' });
  });
});

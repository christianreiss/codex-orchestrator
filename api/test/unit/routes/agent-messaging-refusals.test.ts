/**
 * Agent messaging routes refuse a request before the service sees it when the
 * scoped credential header is missing or the body does not match its strict
 * schema. Those refusals must not depend on database state, so this suite runs
 * on the in-memory fake. Bridge credentials that are present but wrong are
 * the service's decision; `test/integration/agent-messaging/session-routes.test.ts`
 * checks those on MySQL.
 */
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { registerAgentMessagingRoutes } from '../../../src/routes/agent-messaging/index.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { createDbFake, type DbFake } from '../../helpers/db-fake.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const SESSION = '11111111-1111-4111-8111-111111111111';
const MESSAGE = '22222222-2222-4222-8222-222222222222';
const RELAY = '33333333-3333-4333-8333-333333333333';
const GUID = '44444444-4444-4444-8444-444444444444';
const BRIDGE = 'x-agent-bridge-token';
const RELAY_TOKEN = 'x-agent-relay-token';
/** A value that must never come back in an error message. */
const SECRET = 'do-not-echo-this-value';

let app: ReturnType<typeof Fastify>;
let db: DbFake;

beforeAll(async () => {
  db = createDbFake();
  app = Fastify({ logger: false });
  await app.register(envelopePlugin);
  app.decorate('requireAdmin', async () => {});
  app.decorate('resolveAdmin', async () => null);
  await registerAgentMessagingRoutes(app, { db, env: loadTestEnv(), keyring: testKeyring() } as unknown as RouteContext);
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

async function call(method: 'GET' | 'POST', url: string, payload?: unknown, headers: Record<string, string> = {}) {
  const response = await app.inject({ method, url, payload: payload as Record<string, unknown> | undefined, headers });
  return { status: response.statusCode, body: JSON.parse(response.payload) as { code?: string; message?: string } };
}

const session = (path: string) => `/host/agent-sessions/${SESSION}/agent-messaging/${path}`;
const relay = (path: string) => `/host/agent-relays/${RELAY}/${path}`;
const writes = () => db.inserts.length + db.updates.length + db.deletes.length;

describe('scoped credential headers', () => {
  const sessionRoutes = [
    'self', 'translate', 'list', 'send', 'reply', 'wait', 'digest', 'message', 'cancel', 'mailbox',
    'conf/open', 'conf/invite', 'conf/join', 'conf/list', 'conf/roster', 'conf/say', 'conf/dispatch', 'conf/adjourn',
    'bind', 'deliveries/claim', `deliveries/${MESSAGE}/renew`, `deliveries/${MESSAGE}/ack`,
    'reboot/prepare', 'reboot/arm', 'reboot/status', 'reboot/restore', 'reboot/disarm',
  ];

  it.each(sessionRoutes)('session route %s refuses a missing or blank bridge token before touching state', async (path) => {
    const before = writes();
    for (const headers of [{}, { [BRIDGE]: '   ' }, { [RELAY_TOKEN]: 'a-relay-token-is-not-a-bridge-token' }] as Array<Record<string, string>>) {
      const response = await call('POST', session(path), {}, headers);
      expect(response.status).toBe(403);
      expect(response.body.code).toBe('agent_bridge_token_required');
    }
    expect(writes()).toBe(before);
  });

  it.each(['heartbeat', 'stop', 'deliveries/claim', `deliveries/${MESSAGE}/renew`, `deliveries/${MESSAGE}/reply`, `deliveries/${MESSAGE}/ack`])(
    'relay route %s refuses a missing relay token, and a bridge token does not stand in for it',
    async (path) => {
      for (const headers of [{}, { [BRIDGE]: 'a-bridge-token-is-not-a-relay-token' }] as Array<Record<string, string>>) {
        const response = await call('POST', relay(path), {}, headers);
        expect(response.status).toBe(403);
        expect(response.body.code).toBe('agent_relay_token_required');
      }
    },
  );

  it.each(['/host/agent-messaging/translate', '/host/agent-messaging/list', '/host/agent-relays/register'])(
    'host route %s needs the host API key',
    async (url) => {
      const missing = await call('POST', url, {});
      expect(missing).toMatchObject({ status: 401, body: { code: 'missing_api_key' } });
      const unknown = await call('POST', url, {}, { authorization: `Bearer ${'f'.repeat(64)}` });
      expect(unknown).toMatchObject({ status: 401, body: { code: 'invalid_api_key' } });
    },
  );
});

describe('strict request bodies', () => {
  // A token is present, so the route reaches its schema; the schema refuses
  // before the service could check the token.
  const headers = { [BRIDGE]: 'any-token-the-schema-runs-first' };
  const cases: Array<[string, Record<string, unknown>]> = [
    ['self', { extra: true }],
    ['translate', { value: '' }],
    ['translate', { value: 'x'.repeat(97) }],
    ['list', { scope: 'galaxy' }],
    ['list', { limit: 51 }],
    ['list', { fqdn: [] }],
    ['list', { engine: 'gpt' }],
    ['send', { to: 'agent:x', content: 'hi', client_message_id: 'retry-1' }],
    ['send', { to: 'agent:x', content: 'hi', client_message_id: GUID, kind: 'broadcast' }],
    ['send', { to: 'agent:x', content: 'hi', client_message_id: GUID, sender: 'agent:someone-else' }],
    ['reply', { message_id: MESSAGE, content: 'ok', client_message_id: GUID, task_result: { status: 'done-ish' } }],
    ['wait', { conversation_id: GUID, seconds: 26 }],
    ['wait', { conversation_id: GUID, after: -1 }],
    ['digest', { digest_id: GUID, limit: 21 }],
    ['message', { message_id: 'not-a-guid' }],
    ['cancel', { conversation_id: GUID, reason: 5 }],
    ['mailbox', { since: 0 }],
    ['conf/open', { ttl_seconds: 60 }],
    ['conf/open', { max_members: 9 }],
    ['conf/invite', { conference_id: GUID, to: [] }],
    // A PIN is a string so that leading zeros survive.
    ['conf/join', { pin: 42 }],
    ['conf/join', { pin: '12345' }],
    ['conf/list', { all: true }],
    ['conf/roster', {}],
    ['conf/say', { conference_id: GUID }],
    ['conf/dispatch', { conference_id: GUID, to: 'agent:x', task: 't', eta_seconds: 14401 }],
    ['conf/adjourn', { conference_id: GUID, force: 'yes' }],
    ['bind', {}],
    ['bind', { receive_capable: true, continuity: 'forked' }],
    ['bind', { receive_capable: true, adapter_capabilities: ['not', 'an', 'object'] }],
    ['deliveries/claim', { claim_id: GUID, wait_seconds: 26 }],
    ['deliveries/claim', { claim_id: 'claim-1' }],
    [`deliveries/${MESSAGE}/renew`, {}],
    [`deliveries/${MESSAGE}/ack`, { claim_id: GUID, outcome: 'done' }],
    [`deliveries/${MESSAGE}/ack`, { claim_id: GUID, outcome: 'completed', delivery_session_id: GUID }],
  ];

  it.each(cases)('%s refuses %j with 422', async (path, payload) => {
    const before = writes();
    const response = await call('POST', session(path), payload, headers);
    expect(response.status).toBe(422);
    expect(response.body.code).toBe('validation_failed');
    expect(writes()).toBe(before);
  });

  it('does not echo submitted values in a validation error', async () => {
    const response = await call('POST', session('send'), { to: SECRET, content: SECRET, client_message_id: SECRET }, headers);
    expect(response.status).toBe(422);
    expect(JSON.stringify(response.body)).not.toContain(SECRET);
  });

  it.each([
    ['deliveries/claim', { wait_seconds: 0 }],
    [`deliveries/${MESSAGE}/renew`, { claim_id: 'x' }],
    [`deliveries/${MESSAGE}/reply`, { claim_id: GUID, content: 'c', client_message_id: GUID, extra: 1 }],
    [`deliveries/${MESSAGE}/ack`, { claim_id: GUID, outcome: 'finished' }],
  ])('relay route %s refuses %j with 422', async (path, payload) => {
    const response = await call('POST', relay(path), payload, { [RELAY_TOKEN]: 'any-relay-token' });
    expect(response).toMatchObject({ status: 422, body: { code: 'validation_failed' } });
  });
});

describe('admin query and body validation', () => {
  it.each([
    '/admin/agent-messaging/conversations?limit=0',
    '/admin/agent-messaging/conversations?limit=1.5',
    '/admin/agent-messaging/messages?limit=-3',
    '/admin/agent-messaging/messages?needs=everything',
  ])('GET %s is refused with 422', async (url) => {
    const response = await call('GET', url);
    expect(response).toMatchObject({ status: 422, body: { code: 'validation_failed' } });
  });

  it.each<[string, Record<string, unknown>]>([
    ['/admin/agent-messaging/state', { enabled: 'yes' }],
    [`/admin/agent-messaging/addresses/${GUID}/enabled`, {}],
    [`/admin/agent-messaging/conversations/${GUID}/cancel`, { reason: 1 }],
    ['/admin/agent-messaging/messages/read', { needs: 'other' }],
    ['/admin/agent-messaging/messages/read', { limit: 0 }],
    [`/admin/agent-messaging/messages/${MESSAGE}/fresh-start`, { version: 0, reason: 'r' }],
    [`/admin/agent-messaging/messages/${MESSAGE}/fresh-start`, { version: 1, reason: '   ' }],
    [`/admin/agent-messaging/messages/${MESSAGE}/discard`, { version: 0, reason: 'r' }],
    [`/admin/agent-messaging/messages/${MESSAGE}/discard`, { version: 1, reason: '   ' }],
    ['/admin/agent-messaging/messages/not-a-guid/quota-retry', {}],
  ])('POST %s refuses %j and records no admin event', async (url, payload) => {
    const before = writes();
    const response = await call('POST', url, payload);
    expect(response).toMatchObject({ status: 422, body: { code: 'validation_failed' } });
    expect(writes()).toBe(before);
  });
});

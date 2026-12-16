/**
 * The skill-read gate on the two REST entry calls (card #7, M6): reboot/prepare
 * and conf/open refuse with `skill_read_required` for a session seen on `/mcp`
 * until it read the Skill, and reach the service afterwards. Authentication is
 * stubbed: the bridge check is the service's and is covered on MySQL elsewhere.
 */
import Fastify from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const calls: string[] = [];
vi.mock('../../../src/services/agent-messaging.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  return {
    ...original,
    createAgentMessagingService: () => new Proxy({
      self: async () => ({ ok: true }),
      openConference: async () => { calls.push('openConference'); return { conference_id: 'c1' }; },
    } as Record<string, unknown>, { get: (target, key) => target[key as string] ?? (async () => ({})) }),
  };
});
vi.mock('../../../src/services/reboot-handoffs.js', () => ({
  RebootHandoffs: class { async prepare() { calls.push('prepare'); return { id: 'r1' }; } },
}));

const { envelopePlugin } = await import('../../../src/http/plugins/envelope.js');
const { registerAgentMessagingRoutes } = await import('../../../src/routes/agent-messaging/index.js');
const { skillReadGate } = await import('../../../src/services/skill-read-gate.js');
const { createDbFake } = await import('../../helpers/db-fake.js');
const { loadTestEnv, testKeyring } = await import('../../helpers/test-keyring.js');

const SESSION = '11111111-1111-4111-8111-111111111111';
let app: ReturnType<typeof Fastify>;

beforeAll(async () => {
  app = Fastify({ logger: false });
  await app.register(envelopePlugin);
  app.decorate('requireAdmin', async () => {});
  app.decorate('resolveAdmin', async () => null);
  await registerAgentMessagingRoutes(app, { db: createDbFake(), env: loadTestEnv(), keyring: testKeyring() } as never);
  await app.ready();
});
afterAll(async () => { await app.close(); });
beforeEach(() => { skillReadGate.reset(); calls.length = 0; });

async function post(path: string, payload: Record<string, unknown>) {
  const res = await app.inject({ method: 'POST', url: `/host/agent-sessions/${SESSION}/agent-messaging/${path}`, payload, headers: { 'x-agent-bridge-token': 'tok' } });
  return { status: res.statusCode, body: JSON.parse(res.payload) as Record<string, unknown> };
}
const prepareBody = { request_id: '44444444-4444-4444-8444-444444444444', reason: 'r', continuation: 'c', boot_id: 'b' };

describe.each([
  ['reboot/prepare', prepareBody, 'reboot-safe', 'agent_reboot', 'prepare'],
  ['conf/open', { topic: 't', purpose: 'p' }, 'conference', 'agent_conf_open', 'openConference'],
] as const)('%s', (path, body, slug, tool, serviceCall) => {
  it('refuses a session seen on /mcp until it read the Skill, then reaches the service', async () => {
    skillReadGate.markSeen(SESSION);
    const refused = await post(path, body);
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain('skill_read_required');
    expect(JSON.stringify(refused.body)).toContain(`skill://${slug}`);
    expect(JSON.stringify(refused.body)).toContain(tool);
    expect(calls).toEqual([]);

    skillReadGate.recordRead(SESSION, slug);
    const ok = await post(path, body);
    expect(ok.status).toBe(200);
    expect(calls).toEqual([serviceCall]);
  });

  it('does not gate a session never seen on /mcp', async () => {
    expect((await post(path, body)).status).toBe(200);
    expect(calls).toEqual([serviceCall]);
  });
});

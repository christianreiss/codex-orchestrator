import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { makeAuthHostPlugin } from '../../../src/http/plugins/auth-host.js';
import { makeClientIpPlugin } from '../../../src/http/plugins/client-ip.js';
import { installOwnerResponseBoundary } from '../../../src/http/plugins/owner-response.js';
import { withOwnerRequestScope } from '../../../src/control-plane/state/runtime.js';
import { registerWatchdogRoutes } from '../../../src/routes/watchdogs.js';
import { agentSchedules, agentWatchdogs, type Host } from '../../../src/db/schema.js';
import { hashApiKey } from '../../../src/util/api-key-helpers.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { memoryOwner, type MemoryOwner } from '../../helpers/memory-owner.js';
import { busAddress, storedRow } from '../../helpers/owner-rows.js';
import type { Env } from '../../../src/env.js';
import type { RouteContext } from '../../../src/routes/index.js';

/**
 * S-03: `/host/watchdogs/*` authenticate one host by its key, so they act on
 * that host's agents only and hold an insecure host to its access window, as
 * `/mcp` does. Another host's watchdog answers like a missing one.
 */

const KEY_A = 'sk-codex-watchdog-a';
const KEY_B = 'sk-codex-watchdog-b';
const HOME = '192.0.2.10';
const AGENT_A = '11111111-1111-4111-8111-111111111111';
const AGENT_B = '22222222-2222-4222-8222-222222222222';
const WATCHDOG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const WATCHDOG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const HOUR = 3_600_000;
const iso = (offset = 0) => new Date(Date.now() + offset).toISOString();

function hostRow(id: number, key: string, over: Partial<Host> = {}): Host {
  return {
    id, fqdn: `box-${id}.example.test`, apiKeyHash: hashApiKey(key), credentialLookupHash: hashApiKey(key),
    authFingerprint: hashApiKey(key), status: 'active', engines: 'codex,claude,grok,kimi',
    secure: 1, allowRoamingIps: 0, reverseDnsMode: 0, ip4: HOME, ip6: null, expiresAt: null,
    insecureEnabledUntil: null, insecureGraceUntil: null, insecureWindowMinutes: 10,
    lastContactAt: iso(), createdAt: iso(-HOUR), updatedAt: iso(-HOUR), ...over,
  } as unknown as Host;
}

function watchdog(id: string, target: string) {
  return storedRow(agentWatchdogs, {
    id, targetAddressId: target, nativeSessionId: `native-${id}`, sessionId: target, taskKey: 'task',
    scheduleId: `${id.slice(0, 35)}s`, continuationSha: 'c'.repeat(64), deadlineAt: iso(HOUR),
    progressTimeoutSeconds: 600, lastProgressAt: iso(), createdBy: 'test', createdAt: iso(), updatedAt: iso(),
  });
}

function schedule(id: string, target: string) {
  return storedRow(agentSchedules, {
    id: `${id.slice(0, 35)}s`, name: 'Watchdog task', targetAddressId: target, promptEnc: 'sealed', kind: 'once',
    timezone: 'Europe/Berlin', createdBy: 'test', updatedBy: 'test',
  });
}

let app: FastifyInstance | undefined;
let memory: MemoryOwner | undefined;

async function build(hostA: Partial<Host> = {}) {
  memory = memoryOwner({
    hosts: [hostRow(7, KEY_A, hostA), hostRow(8, KEY_B)] as unknown as Record<string, unknown>[],
    agentBusAddresses: [busAddress(AGENT_A, 7), busAddress(AGENT_B, 8)] as unknown as Record<string, unknown>[],
    agentWatchdogs: [watchdog(WATCHDOG_A, AGENT_A), watchdog(WATCHDOG_B, AGENT_B)],
    agentSchedules: [schedule(WATCHDOG_A, AGENT_A), schedule(WATCHDOG_B, AGENT_B)],
  });
  const env = loadTestEnv() as Env;
  app = Fastify({ logger: false });
  app.addHook('onRequest', (_req, _reply, done) => withOwnerRequestScope(done));
  installOwnerResponseBoundary(app, memory.owner);
  await app.register(envelopePlugin);
  await app.register(makeClientIpPlugin(env));
  await app.register(makeAuthHostPlugin(memory.db, env));
  app.decorate('requireAdmin', async () => {});
  await registerWatchdogRoutes(app, { db: memory.db, env, keyring: testKeyring() } as unknown as RouteContext);
  await app.ready();
}

async function call(action: 'get' | 'enable' | 'disable', payload: object, key = KEY_A) {
  const response = await app!.inject({
    method: 'POST', url: `/host/watchdogs/${action}`, remoteAddress: HOME, headers: { 'x-api-key': key }, payload,
  });
  const body = response.json() as { code?: string; data?: unknown; watchdogs?: Array<{ id: string }> };
  return { status: response.statusCode, code: body.code ?? null, body };
}

afterEach(async () => {
  await app?.close();
  memory?.close();
  app = memory = undefined;
});

describe('host-key watchdog routes', () => {
  it('list only the watchdogs of the caller host', async () => {
    await build();
    const listed = await call('get', {});
    expect(listed.status).toBe(200);
    expect(JSON.stringify(listed.body)).toContain(WATCHDOG_A);
    expect(JSON.stringify(listed.body)).not.toContain(WATCHDOG_B);
    const other = JSON.stringify((await call('get', {}, KEY_B)).body);
    expect(other).toContain(WATCHDOG_B);
    expect(other).not.toContain(WATCHDOG_A);
  });

  it('answer another host watchdog like a missing one', async () => {
    await build();
    expect((await call('get', { id: WATCHDOG_A })).status).toBe(200);
    expect(await call('get', { id: WATCHDOG_B })).toMatchObject({ status: 404, code: 'watchdog_not_found' });
    expect(await call('get', { target: `agent:${AGENT_B}` })).toMatchObject({ status: 403, code: 'watchdog_other_host' });
  });

  it('refuse to arm or stop a watchdog on another host', async () => {
    await build();
    const enable = { target: `agent:${AGENT_B}`, task_key: 'planted', continuation: 'do something else' };
    expect(await call('enable', enable)).toMatchObject({ status: 403, code: 'watchdog_other_host' });
    expect(await call('disable', { id: WATCHDOG_B, version: 1 })).toMatchObject({ status: 404, code: 'watchdog_not_found' });
    expect(memory!.state.snapshot().table('agentWatchdogs').get(WATCHDOG_B)?.status).toBe('watching');
    // Its own still stops.
    const stopped = await call('disable', { id: WATCHDOG_A, version: 1 });
    expect(stopped.status).toBe(200);
    expect(JSON.stringify(stopped.body)).toContain('"status":"disabled"');
  });

  it('hold an untrusted host to its access window', async () => {
    await build({ secure: 0, insecureEnabledUntil: null });
    expect(await call('get', {})).toMatchObject({ status: 423, code: 'insecure_window_closed' });
    expect(await call('disable', { id: WATCHDOG_A, version: 1 })).toMatchObject({ status: 423, code: 'insecure_window_closed' });
  });
});

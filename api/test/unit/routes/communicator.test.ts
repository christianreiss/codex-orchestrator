import { hashApiKey } from '../../../src/util/api-key-helpers.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { OwnerStateSnapshot, OwnerStateStore } from '../../../src/control-plane/state/store.js';
import { bindOwnerRuntime } from '../../../src/control-plane/state/runtime.js';
import { DeadlineQueue } from '../../../src/control-plane/deadlines.js';
import { ControlStateStreams } from '../../../src/control-plane/protocol.js';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { communicatorRegistry, connections } from '../../../src/services/topology/communicator-registry.js';
import { apiLevelTracker } from '../../../src/services/communicator-api-version.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { registerCommunicatorRoutes, communicatorPathAllowed, communicatorResponseMayRepeat, legacyBinaryRedirect } from '../../../src/routes/communicator.js';
import { buildRouteApp } from '../../helpers/build-route-app.js';
import { createMockDb } from '../../helpers/in-memory-db.js';

const auth = vi.hoisted(() => ({ allowed: true, policies: [] as unknown[] }));
const transferHits = vi.hoisted(() => ({ count: 0 }));
vi.mock('../../../src/services/mcp-session.js', () => ({
  McpSessionService: class {
    async verify(token: string) {
      return token === 'own-session' ? { id: 1 } : { id: 2 };
    }
  },
}));
vi.mock('../../../src/services/host-auth.js', () => ({
  createHostAuthService: () => ({
    authenticate: async (req: {
      headers: Record<string, string>;
      authHost?: { id: number; secure: number; apiKey: string };
    }, policy?: unknown) => {
      auth.policies.push(policy);
      const key = req.headers['x-api-key'];
      if (!auth.allowed || (key !== 'host-one' && key !== 'host-two')) throw new Error('denied');
      req.authHost = { id: key === 'host-two' ? 2 : 1, secure: 1, apiKey: key };
      return req.authHost;
    },
  }),
}));
let app: FastifyInstance;
afterEach(async () => {
  auth.allowed = true;
  auth.policies.length = 0;
  await app?.close();
});
async function setup(enabled = true, update = false, owned = false, ownerHost: Record<string, unknown> = {}) {
  app = await buildRouteApp();
  app.decorateRequest('clientIp', '192.0.2.1');
  const { db } = createMockDb();
  if (owned) {
    const deadlines = new DeadlineQueue(() => {});
    app.addHook('onClose', async () => deadlines.close());
    bindOwnerRuntime(db, { state: new OwnerStateStore(new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, { hosts: [{ id: 1, status: 'active', secure: 1, apiKeyHash: hashApiKey('host-one'), ...ownerHost } as never] })), deadlines, assertOwner() {}, async execute() { return null; } });
  }
  await registerCommunicatorRoutes(app, {
    db,
    env: { CXX_COMMUNICATOR_ENABLED: enabled, CXX_COMMUNICATOR_UPDATE_ENABLED: update, DATA_ROOT: update ? '/nonexistent-cxx-test-root' : undefined } as never,
    keyring: {} as never,
  });
  app.post('/host/echo', (req) => ({ headers: req.headers, body: req.body, ip: req.socket.remoteAddress }));
  app.post('/mcp', () => ({ accepted: true }));
  for (const path of ['/auth/sessions', '/auth/sessions/heartbeat', '/auth/sessions/release']) {
    app.post(path, (req) => ({ body: req.body, hostKey: req.headers['x-api-key'] }));
  }
  app.post('/auth', () => ({ verification_state: 'verified', engine: 'claude', account_id: 7 }));
  app.get('/host/big', () => ({ blob: 'x'.repeat(12 * 1024 * 1024) }));
  app.post('/host/big', () => ({ blob: 'x'.repeat(12 * 1024 * 1024) }));
  app.get('/wrapper/v2/download/:name', () => {
    transferHits.count++;
    return { blob: 'x'.repeat(1024) };
  });
  app.get('/host/agent-sessions/:id/agent-messaging/attachments/get', () => {
    transferHits.count++;
    return { blob: 'x'.repeat(1024) };
  });
  app.get('/host/wide', (_req, reply) => reply.header('x-wide', 'h'.repeat(15.5 * 1024 * 1024)).send({ ok: true }));
  await app.ready();
  return app;
}
// Real loopback sockets exercise close/unregister; injectWS's paired streams
// can report the client close before the server half has finished closing.
async function openTcpSocket() {
  if (!app.server.listening) await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('No test listener');
  const WebSocket = createRequire(import.meta.url)('ws') as new (url: string, options: { headers: Record<string, string> }) => Awaited<ReturnType<FastifyInstance['injectWS']>>;
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/host/communicator/connect`, { headers: { 'x-api-key': 'host-one' } });
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return ws;
}
async function open(realSocket = false, control = ['terminate', 'owner_identity', 'resident_runtime']) {
  const ws = realSocket ? await openTcpSocket() : await app.injectWS('/host/communicator/connect', { headers: { 'x-api-key': 'host-one' } });
  const ready = new Promise<string>((resolve) =>
    ws.once('message', (data: unknown) => resolve(String(data))),
  );
  ws.send(JSON.stringify({ type: 'hello', protocol: 1, username: 'tester', version: '0.9.71' }));
  expect(JSON.parse(await ready)).toEqual({ type: 'ready', protocol: 1, api_version: 1, min_api: 1, control });
  return ws;
}
describe('communicator transport', () => {
  it('keeps an insecure host transport open past its data access window', async () => {
    await setup(true, false, true, { secure: 0, insecureEnabledUntil: '2000-01-01T00:00:00Z' });
    const ws = await open(false, ['terminate', 'owner_identity', 'resident_runtime', 'control_state_v1', 'communicator_state_liveness_v1']);
    ws.close();
  });

  it('refuses a stale hello before opening a transport for a rotated credential', async () => {
    await setup(true, false, true, { apiKeyHash: hashApiKey('replacement') });
    const ws = await app.injectWS('/host/communicator/connect', { headers: { 'x-api-key': 'host-one' } });
    const gone = new Promise<number>(resolve => ws.once('close', resolve));
    ws.send(JSON.stringify({ type: 'hello', protocol: 1, username: 'test', version: 'test' }));
    expect(await gone).toBe(1008);
  });

  it('delegates local state liveness only after authenticated capability acceptance', async () => {
    await setup(true, false, true);
    const delegated = vi.spyOn(ControlStateStreams.prototype, 'delegateTransportLiveness');
    try {
      const ws = await open(false, ['terminate', 'owner_identity', 'resident_runtime', 'control_state_v1', 'communicator_state_liveness_v1']);
      expect(delegated).not.toHaveBeenCalled();
      const accepted = new Promise<string>(resolve => ws.once('message', (data: unknown) => resolve(String(data))));
      ws.send(JSON.stringify({ type: 'capabilities', terminate: false, pid: 1234, started_at: '2026-10-24T00:00:00Z', state_liveness: 'communicator' }));
      expect(JSON.parse(await accepted)).toEqual({ type: 'state_liveness_ready', protocol: 1 });
      expect(delegated).toHaveBeenCalledOnce(); ws.close();
    } finally { delegated.mockRestore(); }
  });

  it('requires fresh combined kill-switch admission for every request frame', async () => {
    await setup();
    const ws = await open();
    const before = auth.policies.length;
    for (let i = 0; i < 2; i++) {
      const reply = new Promise<string>(resolve => ws.once('message', (data: unknown) => resolve(String(data))));
      ws.send(JSON.stringify({ id: randomUUID(), type: 'request', method: 'POST', path: '/host/echo', headers: {}, body: '' }));
      expect(JSON.parse(await reply).status).toBe(200);
    }
    expect(auth.policies).toHaveLength(before + 2);
    expect(auth.policies.every(policy => JSON.stringify(policy) === '{"checkApiDisabled":true}')).toBe(true);
    ws.close();
  });
  it('accepts the empty state field from cxx 0.9.125 without accepting arbitrary stream IDs', async () => {
    await setup();
    const ws = await open();
    for (const [streamId, expected] of [['', 200], ['not-an-http-stream', 400]] as const) {
      const reply = new Promise<string>(resolve => ws.once('message', (data: unknown) => resolve(String(data))));
      ws.send(JSON.stringify({ id: randomUUID(), type: 'request', method: 'POST', path: '/host/echo', headers: {}, body: '', stream_id: streamId }));
      expect(JSON.parse(await reply).status).toBe(expected);
    }
    ws.close();
  });
  it('restricts oversized reply retries to known content reads', () => {
    const request = (path: string, body: string) => ({method:'POST', path, body:Buffer.from(body).toString('base64')});
    expect(communicatorResponseMayRepeat(request('/sync/bootstrap/', '{"include_auth":false}'))).toBe(true);
    expect(communicatorResponseMayRepeat(request('/agents/retrieve', '{}'))).toBe(true);
    expect(communicatorResponseMayRepeat(request('/config/retrieve', '{}'))).toBe(true);
    expect(communicatorResponseMayRepeat({method:'GET',path:'/skills',body:''})).toBe(true);
    for (const body of ['{}', '{"include_auth":true}', '{"include_auth":false,"auth_candidate":{}}', '{"include_auth":false,"session_id":"session"}', '{"include_auth":false,"auth_candidate":null}', 'invalid JSON']) {
      expect(communicatorResponseMayRepeat(request('/sync/bootstrap',body))).toBe(false);
    }
    for (const path of ['/auth','/mcp','/sync/status','/cron/check']) {
      expect(communicatorResponseMayRepeat(request(path, '{}'))).toBe(false);
    }
  });
  it('reports a completed oversized write as unknown without inviting a retry', async () => {
    await setup();
    const ws = await open();
    const id = randomUUID();
    const reply = new Promise<string>((resolve) => ws.once('message', (data: unknown) => resolve(String(data))));
    ws.send(JSON.stringify({id, type:'request', method:'POST', path:'/host/big', headers:{}, body:''}));
    const response = JSON.parse(await reply);
    expect(response).toMatchObject({id, status:409});
    expect(JSON.parse(Buffer.from(response.body, 'base64').toString())).toMatchObject({code:'communicator_outcome_unknown'});
    const next = new Promise<string>((resolve) => ws.once('message', (data: unknown) => resolve(String(data))));
    ws.send(JSON.stringify({id:randomUUID(),type:'request',method:'POST',path:'/host/echo',headers:{},body:''}));
    expect(JSON.parse(await next).status).toBe(200);
    ws.close();
  });
  it('rejects admin/provider URLs, traversal and recursive connections', () => {
    for (const path of [
      '/admin/users',
      '/auth/sessions/admin',
      '/v1/responses',
      '//evil/host/a',
      '/host/../admin/users',
      '/host/%2e%2e/admin',
      '/host/daemon/connect',
      '/host/communicator/connect',
      // The router ignores trailing slashes; the deny-list must too.
      '/host/agent-sessions/abc/watchdog/stream/',
      '/host/agent-sessions/abc/watchdog/stream//',
      '/host/daemon/connect/',
      '/host/communicator/connect/',
      '/admin/users/',
    ])
      expect(communicatorPathAllowed(path)).toBe(false);
    for (const path of [
      '/auth',
      '/auth/sessions',
      '/auth/sessions/heartbeat',
      '/auth/sessions/release',
      '/auth/sessions/switch',
      '/auth/sessions/switch-request',
      '/auth/accounts?engine=claude&session_id=abc',
      '/sync/bootstrap',
      '/sync/status',
      '/cron/check',
      '/cron/report',
      '/mcp',
      '/host/agent-sessions/abc/receiver/claim',
      '/wrapper/v2/config?engine=grok',
    ])
      expect(communicatorPathAllowed(path)).toBe(true);
    for (const path of ['/auth/accounts/1', '/auth/sessions/switchx', '/admin/accounts'])
      expect(communicatorPathAllowed(path), path).toBe(false);
  });

  it('keeps the route inventory identical to the wrapper communicator', () => {
    // A route the server tunnels but the wrapper refuses (or the reverse) fails
    // only on a live host: the live account switch shipped with exactly that gap.
    const go = readFileSync(resolve(import.meta.dirname, '../../../../wrappers/cxx/internal/communicator/routes.go'), 'utf8');
    const ts = readFileSync(resolve(import.meta.dirname, '../../../src/routes/communicator.ts'), 'utf8');
    const goRoutes = /managedRoutes = regexp\.MustCompile\(`([^`]+)`\)/.exec(go)?.[1];
    const tsRoutes = /return \/(\^\(\?:\\\/auth[^\n]+\$)\/\.test\(/.exec(ts)?.[1]?.replaceAll('\\/', '/');
    expect(goRoutes).toBeTruthy();
    expect(tsRoutes).toBe(goRoutes);
  });
  it('retains route contracts and IP while stripping authority-changing headers', async () => {
    await setup();
    const ws = await open();
    const reply = new Promise<string>((resolve) =>
      ws.once('message', (data: unknown) => resolve(String(data))),
    );
    const id = randomUUID();
    ws.send(
      JSON.stringify({
        id,
        type: 'request',
        method: 'POST',
        path: '/host/echo',
        headers: {
          'content-type': 'application/json',
          'x-api-key': 'another-host',
          'x-forwarded-for': '127.0.0.1',
          cookie: 'admin=1',
          'x-engine': 'grok',
        },
        body: Buffer.from(JSON.stringify({ hello: true })).toString('base64'),
      }),
    );
    const response = JSON.parse(await reply);
    expect(response).toMatchObject({ id, status: 200 });
    const body = JSON.parse(Buffer.from(response.body, 'base64').toString());
    const result = body.data ?? body;
    expect(result.body).toEqual({ hello: true });
    expect(result.ip).toBe('192.0.2.1');
    expect(result.headers['x-api-key']).toBe('host-one');
    expect(result.headers['x-engine']).toBe('grok');
    expect(result.headers.cookie).toBeUndefined();
    expect(result.headers['x-forwarded-for']).toBeUndefined();
    ws.close();
  });
  it('binds MCP session credentials to the authenticated host', async () => {
    await setup();
    const ws = await open();
    for (const [token, status] of [
      ['foreign-session', 401],
      ['own-session', 200],
      ['host-one', 200],
    ] as const) {
      const reply = new Promise<string>((resolve) =>
        ws.once('message', (data: unknown) => resolve(String(data))),
      );
      ws.send(
        JSON.stringify({
          id: randomUUID(),
          type: 'request',
          method: 'POST',
          path: '/mcp',
          headers: { authorization: `Bearer ${token}` },
          body: '',
        }),
      );
      expect(JSON.parse(await reply).status).toBe(status);
    }
    ws.close();
  });
  it('pins MCP credentials on a trailing-slash path too', async () => {
    await setup();
    const ws = await open();
    const reply = new Promise<string>((resolve) =>
      ws.once('message', (data: unknown) => resolve(String(data))),
    );
    ws.send(
      JSON.stringify({
        id: randomUUID(),
        type: 'request',
        method: 'POST',
        path: '/mcp/',
        headers: { authorization: 'Bearer foreign-session' },
        body: '',
      }),
    );
    expect(JSON.parse(await reply).status).toBe(401);
    ws.close();
  });
  it('rejects one invalid request frame without closing the shared connection', async () => {
    await setup();
    const ws = await open();
    let closed = false;
    ws.once('close', () => {
      closed = true;
    });
    const next = () =>
      new Promise<{ id: string; status: number }>((resolve) =>
        ws.once('message', (data: unknown) => resolve(JSON.parse(String(data)))),
      );
    for (const frame of [
      { method: 'GET', path: '/admin/users' },
      { method: 'GET', path: '/host/agent-sessions/abc/watchdog/stream/' },
      { method: 'TRACE', path: '/host/echo' },
    ]) {
      const id = randomUUID();
      const reply = next();
      ws.send(JSON.stringify({ id, type: 'request', headers: {}, body: '', ...frame }));
      expect(await reply).toMatchObject({ id, status: 400 });
    }
    const id = randomUUID();
    const reply = next();
    ws.send(
      JSON.stringify({ id, type: 'request', method: 'POST', path: '/host/echo', headers: {}, body: '' }),
    );
    expect(await reply).toMatchObject({ id, status: 200 });
    expect(closed).toBe(false);
    auth.allowed = false;
    const revoked = new Promise<number>((resolve) => ws.once('close', resolve));
    ws.send(
      JSON.stringify({
        id: randomUUID(),
        type: 'request',
        method: 'POST',
        path: '/host/echo',
        headers: {},
        body: '',
      }),
    );
    expect(await revoked).toBe(1008);
  });
  it('pushes content invalidations without admin payloads or sync feedback', async () => {
    await setup();
    const ws = await open();
    const messages: string[] = [];
    ws.on('message', (data: unknown) => messages.push(String(data)));
    wsPublisher.publish('host.updated', { config_version: '123', host_id: 1 });
    wsPublisher.publish('host.updated', { source: 'cron_report', id: 1 });
    wsPublisher.publish('host.updated', { source: 'daemon_window', id: 1 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(messages).toEqual([]);
    wsPublisher.publish('skill.updated', { slug: 'private-test', secret: 'never-forward' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(messages).toHaveLength(1);
    expect(JSON.parse(messages[0]!)).toMatchObject({ type: 'invalidate' });
    expect(messages[0]).not.toContain('private-test');
    expect(messages[0]).not.toContain('never-forward');
    ws.close();
  });
  it('offers payload-free update triggers only with the update capability', async () => {
    await setup(true, true);
    const ws = await open(false, ['terminate', 'owner_identity', 'resident_runtime', 'wrapper_update']);
    const frames: Record<string, unknown>[] = [];
    ws.on('message', (data: unknown) => frames.push(JSON.parse(String(data))));
    wsPublisher.publish('skill.updated', { slug: 'x' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(frames.map((f) => f.type)).toEqual(['invalidate']);
    frames.length = 0;
    wsPublisher.publish('version.wrapper_rollout_advanced', { wave: 2, secret: 'never-forward' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(frames.map((f) => f.type).sort()).toEqual(['invalidate', 'update_available']);
    expect(frames.find((f) => f.type === 'update_available')).toEqual({ type: 'update_available' });
    frames.length = 0;
    wsPublisher.publish('host.updated', { id: 2, fqdn: 'another-host' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(frames).toEqual([]);
    ws.close();
  });
  it('never sends update triggers without the update capability', async () => {
    await setup();
    const ws = await open();
    const frames: Record<string, unknown>[] = [];
    ws.on('message', (data: unknown) => frames.push(JSON.parse(String(data))));
    wsPublisher.publish('version.wrapper_published', {});
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(frames.map((f) => f.type)).toEqual(['invalidate']);
    ws.close();
  });
  it('ignores host events for other hosts and still follows its own', async () => {
    await setup();
    const ws = await open();
    const frames: Record<string, unknown>[] = [];
    ws.on('message', (data: unknown) => frames.push(JSON.parse(String(data))));
    wsPublisher.publish('host.updated', { id: 2, fqdn: 'another-host' });
    wsPublisher.publish('host.pruned', { id: 2, fqdn: 'another-host' });
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(frames).toEqual([]);
    wsPublisher.publish('host.updated', { id: 1, fqdn: 'this-host' });
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ type: 'invalidate' });
    wsPublisher.publish('host.updated', { fqdn: 'unattributed' });
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(frames).toHaveLength(2);
    ws.close();
  });
  it('answers an oversized reply with 502 and keeps the shared connection open', async () => {
    await setup();
    const ws = await open();
    const closed = vi.fn();
    ws.on('close', closed);
    const id = randomUUID();
    const big = new Promise<Record<string, unknown>>((resolve) =>
      ws.once('message', (data: unknown) => resolve(JSON.parse(String(data)))),
    );
    ws.send(JSON.stringify({ id, type: 'request', method: 'GET', path: '/host/big', headers: {}, body: '' }));
    const reply = await big;
    expect(reply.status).toBe(502);
    expect(JSON.parse(Buffer.from(String(reply.body), 'base64').toString())).toMatchObject({
      code: 'communicator_response_too_large',
    });
    const next = new Promise<Record<string, unknown>>((resolve) =>
      ws.once('message', (data: unknown) => resolve(JSON.parse(String(data)))),
    );
    const follow = randomUUID();
    ws.send(JSON.stringify({ id: follow, type: 'request', method: 'POST', path: '/host/echo', headers: {}, body: '' }));
    expect(await next).toMatchObject({ id: follow, status: 200 });
    expect(closed).not.toHaveBeenCalled();
    ws.close();
  });
  it('rechecks revoked credentials on an established connection', async () => {
    await setup();
    const ws = await open();
    auth.allowed = false;
    const closed = new Promise<number>((resolve) => ws.once('close', resolve));
    ws.send(JSON.stringify({ type: 'heartbeat', sessions: 1, synced_at: null }));
    expect(await closed).toBe(1008);
  });
  // 2026-10-24 to 2026-11-04 every refusal closed the socket with no log line.
  it('logs why it closes a connection with 1008, by code and host id only', async () => {
    await setup();
    const warn = vi.spyOn(app.log, 'warn');
    const ws = await app.injectWS('/host/communicator/connect', { headers: { 'x-api-key': 'host-one' } });
    const closed = new Promise<number>((resolve) => ws.once('close', resolve));
    ws.send(JSON.stringify({ type: 'hello', protocol: 2, username: 'tester', version: '0.9.71' }));
    expect(await closed).toBe(1008);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'invalid_frame', host_id: 1, greeted: false }),
      'Communicator connection closed (1008): Invalid or unauthorized communicator request',
    );
    const revoked = await open();
    auth.allowed = false;
    const gone = new Promise<number>((resolve) => revoked.once('close', resolve));
    revoked.send(JSON.stringify({ type: 'heartbeat', sessions: 1, synced_at: null }));
    expect(await gone).toBe(1008);
    expect(warn).toHaveBeenLastCalledWith(
      expect.objectContaining({ host_id: 1, greeted: true }),
      expect.stringContaining('Communicator connection closed (1008)'),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('host-one');
  });
  it('leaves the legacy API available when the communicator switch is off', async () => {
    await setup(false);
    await expect(
      app.injectWS('/host/communicator/connect', { headers: { 'x-api-key': 'host-one' } }),
    ).rejects.toThrow();
    expect((await app.inject({ method: 'POST', url: '/host/echo', payload: {} })).statusCode).toBe(200);
  });
});

it('separates credential invalidations from content and never broadcasts credential metadata', async () => {
  await setup();
  const ws = await open();
  const frames: Record<string, unknown>[] = [];
  ws.on('message', (data: unknown) => frames.push(JSON.parse(String(data))));
  wsPublisher.publish('auth.canonical', {
    engine: 'codex',
    account_id: 99,
    generation: 7,
    auth: 'must-not-leak',
  });
  await new Promise((resolve) => setTimeout(resolve, 350));
  expect(frames).toContainEqual({ type: 'auth_changed' });
  expect(frames.some((frame) => frame.type === 'invalidate')).toBe(false);
  expect(JSON.stringify(frames)).not.toContain('must-not-leak');
  expect(JSON.stringify(frames)).not.toContain('account_id');
  ws.close();
});

it('targets only previously authorized account metadata', async () => {
  await setup();
  const ws = await open();
  const response = new Promise(resolve => ws.once('message', resolve));
  ws.send(JSON.stringify({ id: randomUUID(), type: 'request', method: 'POST', path: '/auth', headers: {}, body: '' }));
  await response;
  const frames: unknown[] = [];
  ws.on('message', (data: unknown) => frames.push(JSON.parse(String(data))));
  wsPublisher.publish('auth.canonical', { engine: 'claude', account_id: 7, generation: 9, auth: 'never-forward' });
  wsPublisher.publish('auth.canonical', { engine: 'claude', account_id: 8, generation: 10, auth: 'never-forward' });
  await new Promise(resolve => setTimeout(resolve, 350));
  expect(frames).toContainEqual({ type: 'auth_changed', engine: 'claude', account_id: 7, generation: 9 });
  expect(frames).toContainEqual({ type: 'auth_changed' });
  expect(frames).toHaveLength(2);
  expect(JSON.stringify(frames)).not.toContain('never-forward');
  ws.close();
});

it('preserves account acquisition, heartbeat and release for all native engines', async () => {
  await setup();
  const ws = await open();
  for (const engine of ['codex', 'claude', 'grok', 'kimi']) {
    for (const path of ['/auth/sessions', '/auth/sessions/heartbeat', '/auth/sessions/release']) {
      const id = randomUUID();
      const body = { engine, session_id: randomUUID(), scope_id: 'isolated-native-home' };
      const reply = new Promise<string>(resolve => ws.once('message', (data: unknown) => resolve(String(data))));
      ws.send(JSON.stringify({ id, type: 'request', method: 'POST', path, headers: {'content-type':'application/json'}, body: Buffer.from(JSON.stringify(body)).toString('base64') }));
      const response = JSON.parse(await reply);
      expect(response).toMatchObject({ id, status: 200 });
      const decoded = JSON.parse(Buffer.from(response.body, 'base64').toString());
      expect(decoded.data ?? decoded).toEqual({ body, hostKey: 'host-one' });
    }
  }
  ws.close();
});

describe('communicator effects that may already have happened', () => {
  async function frameReply(ws: Awaited<ReturnType<typeof open>>, frame: Record<string, unknown>) {
    const id = randomUUID();
    const reply = new Promise<{ id: string; status: number; body: string }>((resolve) => {
      const on = (data: unknown) => {
        const parsed = JSON.parse(String(data));
        if (parsed.id !== id) return;
        ws.off('message', on);
        resolve(parsed);
      };
      ws.on('message', on);
    });
    ws.send(JSON.stringify({ id, type: 'request', headers: {}, body: '', ...frame }));
    return reply;
  }
  const code = (reply: { body: string }) => JSON.parse(Buffer.from(reply.body, 'base64').toString()).code;

  it('never answers a throw after dispatch with a retryable status for a write', async () => {
    await setup();
    const ws = await open();
    let dispatched = 0;
    const real = app.inject.bind(app) as (...args: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(app, 'inject').mockImplementation(((...args: unknown[]) => {
      const options = args[0] as { url?: string };
      if (options.url === '/host/echo') {
        dispatched++;
        return new Promise((_, reject) => setTimeout(() => reject(new Error('transport fault after the handler ran')), 120));
      }
      return real(...args);
    }) as never);
    // A concurrent unrelated request must be served while the write is in doubt.
    const doubtful = frameReply(ws, { method: 'POST', path: '/host/echo' });
    const unrelated = await frameReply(ws, { method: 'POST', path: '/auth/sessions' });
    expect(unrelated.status).toBe(200);
    const write = await doubtful;
    expect(write.status).toBe(409);
    expect(code(write)).toBe('communicator_outcome_unknown');
    expect(dispatched).toBe(1);
    spy.mockRestore();
    expect((await frameReply(ws, { method: 'POST', path: '/host/echo' })).status).toBe(200);
    ws.close();
  });

  it('keeps a repeatable read retryable when the same fault hits it', async () => {
    await setup();
    const ws = await open();
    const spy = vi.spyOn(app, 'inject').mockImplementation((() => Promise.reject(new Error('fault'))) as never);
    const read = await frameReply(ws, { method: 'GET', path: '/versions' });
    expect(read.status).toBeGreaterThanOrEqual(500);
    expect(code(read)).not.toBe('communicator_outcome_unknown');
    spy.mockRestore();
    ws.close();
  });

  it('keeps a committed write\'s reply when only the topology bookkeeping fails', async () => {
    await setup();
    const { communicatorRegistry } = await import('../../../src/services/topology/communicator-registry.js');
    const ws = await open();
    const spy = vi.spyOn(communicatorRegistry, 'observeDispatch').mockImplementation(() => {
      throw new Error('bookkeeping failure');
    });
    const reply = await frameReply(ws, { method: 'POST', path: '/auth/sessions' });
    expect(reply.status).toBe(200);
    spy.mockRestore();
    ws.close();
  });

  it('measures the whole encoded frame, not only the payload', async () => {
    await setup();
    const ws = await open();
    const read = await frameReply(ws, { method: 'GET', path: '/host/wide' });
    expect(read.status).toBe(502);
    expect(code(read)).toBe('communicator_response_too_large');
    ws.close();
  });

  it('measures UTF-8 wire bytes for a frame with non-ASCII headers', async () => {
    await setup();
    const ws = await open();
    const real = app.inject.bind(app) as (...args: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(app, 'inject').mockImplementation(((...args: unknown[]) => {
      if ((args[0] as { url?: string }).url === '/host/utf8-wide') {
        return Promise.resolve({ statusCode: 200, headers: { 'x-wide': 'é'.repeat(8 * 1024 * 1024) }, rawPayload: Buffer.from('ok') });
      }
      return real(...args);
    }) as never);
    const read = await frameReply(ws, { method: 'GET', path: '/host/utf8-wide' });
    expect(read.status).toBe(502);
    expect(code(read)).toBe('communicator_response_too_large');
    spy.mockRestore();
    expect((await frameReply(ws, { method: 'POST', path: '/auth/sessions' })).status).toBe(200);
    ws.close();
  });

  it('scopes host events for two distinct hosts and still broadcasts a fleet-wide one', async () => {
    await setup();
    const open2 = async (key: string) => {
      const ws = await app.injectWS('/host/communicator/connect', { headers: { 'x-api-key': key } });
      const ready = new Promise((resolve) => ws.once('message', resolve));
      ws.send(JSON.stringify({ type: 'hello', protocol: 1, username: key, version: '0.9.76' }));
      await ready;
      const frames: Record<string, unknown>[] = [];
      ws.on('message', (data: unknown) => frames.push(JSON.parse(String(data))));
      return { ws, frames };
    };
    const one = await open2('host-one');
    const two = await open2('host-two');
    for (const [type, payload] of [
      ['host.updated', { id: 1 }],
      ['host.deleted', { id: 2, fqdn: 'two' }],
      ['host.pruned', { id: 2, fqdn: 'two', reason: 'inactive' }],
      ['host.created', { id: 1, fqdn: 'one' }],
      ['host.force_delete_ip_mismatch', { id: 2, fqdn: 'two', ip: '192.0.2.9' }],
    ] as const)
      wsPublisher.publish(type, payload);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(one.frames.filter((f) => f.type === 'invalidate')).toHaveLength(1);
    expect(two.frames.filter((f) => f.type === 'invalidate')).toHaveLength(1);
    one.frames.length = 0;
    two.frames.length = 0;
    wsPublisher.publish('host.updated', { fqdn: 'fleet-wide, names no host' });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(one.frames.filter((f) => f.type === 'invalidate')).toHaveLength(1);
    expect(two.frames.filter((f) => f.type === 'invalidate')).toHaveLength(1);
    one.ws.close();
    two.ws.close();
  });
});

describe('communicator transfer routes stay off the control socket', () => {
  it('refuses downloads, attachments, streams and connect on every equivalent path form', () => {
    for (const path of [
      '/wrapper/v2/download/cdx-linux-amd64',
      '/wrapper/v2/download/cdx-linux-amd64/',
      '/wrapper/v2/download',
      '/wrapper/download',
      '/wrapper/download///',
      '/wrapper/v2/bin/cxx/linux-amd64/v0.9.76/cxx',
      '/host/agent-sessions/abc/agent-messaging/attachments/get',
      '/host/agent-sessions/abc/watchdog/stream',
      '/host/agent-sessions/abc/watchdog/stream/',
      '/host/agent-sessions/abc/watchdog/stream//',
      '/host/agent-sessions/abc/watchdog/stream/?after=1',
      '/host/daemon/connect/',
      '/host/communicator/connect//',
    ])
      expect(communicatorPathAllowed(path), path).toBe(false);
    for (const path of [
      '/mcp',
      '/mcp/',
      '/mcp///',
      '/mcp?x=/stream',
      '/wrapper/v2/config?engine=codex',
      '/wrapper/v2/meta',
      '/host/agent-sessions/abc/agent-messaging/send',
    ])
      expect(communicatorPathAllowed(path), path).toBe(true);
  });

  it('refuses a frame over the in-flight cap before dispatch with a retryable busy body', async () => {
    await setup();
    const ws = await open();
    let held = 0;
    const releases: Array<() => void> = [];
    const real = app.inject.bind(app) as (...args: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(app, 'inject').mockImplementation(((...args: unknown[]) => {
      const options = args[0] as { url?: string };
      if (options.url === '/host/echo') {
        held++;
        return new Promise((resolve) => releases.push(() => resolve(real(...args))));
      }
      return real(...args);
    }) as never);
    const replies: Array<{ id: string; status: number; headers: Record<string, string>; body: string; error?: string }> = [];
    ws.on('message', (data: unknown) => replies.push(JSON.parse(String(data))));
    for (let i = 0; i < 128; i++)
      ws.send(JSON.stringify({ id: randomUUID(), type: 'request', method: 'POST', path: '/host/echo', headers: {}, body: '' }));
    await vi.waitFor(() => expect(held).toBe(128));
    const refused = randomUUID();
    ws.send(JSON.stringify({ id: refused, type: 'request', method: 'POST', path: '/host/echo', headers: {}, body: '' }));
    await vi.waitFor(() => expect(replies.some((r) => r.id === refused)).toBe(true));
    const busy = replies.find((r) => r.id === refused)!;
    expect(held).toBe(128);
    expect(busy.status).toBe(429);
    expect(busy.error).toBe('communicator_busy');
    expect(busy.headers['retry-after']).toBe('1');
    expect(busy.headers['content-type']).toBe('application/json');
    expect(JSON.parse(Buffer.from(busy.body, 'base64').toString())).toMatchObject({ code: 'communicator_busy' });
    for (const release of releases) release();
    await vi.waitFor(() => expect(replies.filter((r) => r.status === 200)).toHaveLength(128));
    spy.mockRestore();
    const followUp = randomUUID();
    ws.send(JSON.stringify({ id: followUp, type: 'request', method: 'POST', path: '/host/echo', headers: {}, body: '' }));
    await vi.waitFor(() => expect(replies.find((r) => r.id === followUp)?.status).toBe(200));
    ws.close();
  });

  it('never dispatches a transfer route, and the socket keeps serving after many refusals', async () => {
    await setup();
    transferHits.count = 0;
    const ws = await open();
    const closed = vi.fn();
    ws.on('close', closed);
    const replies: Array<{ status: number; body: string }> = [];
    ws.on('message', (data: unknown) => replies.push(JSON.parse(String(data))));
    // More refusals than the in-flight budget: a leaked slot would starve the follow-up.
    for (let i = 0; i < 150; i++)
      ws.send(
        JSON.stringify({
          id: randomUUID(),
          type: 'request',
          method: 'GET',
          path: i % 2 ? '/wrapper/v2/download/cdx-linux-amd64/' : '/host/agent-sessions/abc/agent-messaging/attachments/get',
          headers: {},
          body: '',
        }),
      );
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(transferHits.count).toBe(0);
    expect(replies).toHaveLength(150);
    expect(replies.every((r) => r.status === 400)).toBe(true);
    replies.length = 0;
    ws.send(JSON.stringify({ id: randomUUID(), type: 'request', method: 'POST', path: '/host/echo', headers: {}, body: '' }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(replies).toHaveLength(1);
    expect(replies[0]!.status).toBe(200);
    expect(closed).not.toHaveBeenCalled();
    ws.close();
  });
});

describe('legacy owner self-update redirect', () => {
  const bin = '/wrapper/v2/bin/cxx/linux-amd64/v0.9.80/cxx';
  it('points the canonical bakery GET at the exact /download alias on the same origin and prefix', () => {
    const location = legacyBinaryRedirect({ method: 'GET', path: bin })!;
    for (const base of ['https://orch.example', 'https://orch.example/prefix'])
      expect(new URL(location, base + bin).href).toBe(base + '/wrapper/v2/download/cxx/linux-amd64/v0.9.80/cxx');
    // The owner sends any path containing /download over direct HTTPS, and the
    // control socket keeps refusing it.
    expect(communicatorPathAllowed('/wrapper/v2/download/cxx/linux-amd64/v0.9.80/cxx')).toBe(false);
  });
  it('redirects nothing else', () => {
    for (const [method, path] of [
      ['HEAD', bin],
      ['POST', bin],
      ['GET', bin + '?x=1'],
      ['GET', bin + '/'],
      ['GET', '/wrapper/v2/bin/cxx/linux-amd64/v0.9.80/..'],
      ['GET', '/wrapper/v2/bin/cxx/linux-amd64/0.9.80/cxx'],
      ['GET', '/wrapper/v2/bin/cxx/linux_amd64/v0.9.80/cxx'],
      ['GET', '/wrapper/v2/bin/../linux-amd64/v0.9.80/cxx'],
      ['GET', '/wrapper/v2/download/cxx/linux-amd64/v0.9.80/cxx'],
      ['GET', '/wrapper/v2/meta'],
    ])
      expect(legacyBinaryRedirect({ method, path }), `${method} ${path}`).toBeNull();
  });
  it('answers the 0.9.72 owner frame with a 307; other forms still get 400', async () => {
    await setup();
    const ws = await open();
    const replies = new Map<string, { status: number; headers: Record<string, string>; body: string }>();
    ws.on('message', (data: unknown) => {
      const r = JSON.parse(String(data));
      replies.set(r.id, r);
    });
    const frame = (method: string, path: string) => {
      const id = randomUUID();
      ws.send(JSON.stringify({ id, type: 'request', method, path, headers: { 'user-agent': 'cxx-update/0.9.80' }, body: '' }));
      return id;
    };
    const ok = frame('GET', bin);
    const post = frame('POST', bin);
    const head = frame('HEAD', bin);
    const query = frame('GET', bin + '?x=1');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(replies.get(ok)).toEqual({ id: ok, status: 307, headers: { location: '../../../../download/cxx/linux-amd64/v0.9.80/cxx' }, body: '' });
    for (const id of [post, head, query]) {
      expect(replies.get(id)?.status).toBe(400);
      expect(JSON.parse(Buffer.from(replies.get(id)!.body, 'base64').toString())).toMatchObject({ code: 'communicator_invalid_request' });
    }
    ws.close();
  });
  it('requires the connection to stay authorized', async () => {
    await setup();
    const ws = await open();
    const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()));
    auth.allowed = false;
    ws.send(JSON.stringify({ id: randomUUID(), type: 'request', method: 'GET', path: bin, headers: {}, body: '' }));
    const reply = await Promise.race([
      new Promise<string>((resolve) => ws.once('message', (data: unknown) => resolve(String(data)))),
      closed.then(() => 'closed'),
    ]);
    if (reply !== 'closed') expect(JSON.parse(reply).status).not.toBe(307);
    ws.close();
  });
});

const ownerReport = (owner: string) => ({
  type: 'resident_status', sequence: 1, owner_instance_id: owner, runtime_protocol: 1,
  mode: 'resident', managed: true, resident_enabled: true, execution_enabled: false,
  binary_sha256: 'a'.repeat(64), draining: true, local_requests: 2, legacy_clients: 1,
  execution: { running: true, fenced: true, verified: false, workload: {
    accepted: 1, peer_claims: 2, children: 3, receipts: 4, writes: 5, requests: 6, legacy_clients: 7,
  } },
});

describe('negotiated resident owner reports', () => {
  it('stores exact-instance reports, updates them and forgets them on reconnect', async () => {
    await setup();
    const before = new Set(communicatorRegistry.snapshot().map(c => c.view.id));
    const ws = await open(true);
    const id = communicatorRegistry.snapshot().find(c => !before.has(c.view.id))!.view.id;
    const owner = randomUUID();
    ws.send(JSON.stringify({ type: 'capabilities', terminate: true, pid: 1234, started_at: '2026-10-14T00:00:00Z', instance_id: owner, runtime_id: 'fixture-runtime' }));
    ws.send(JSON.stringify(ownerReport(owner)));
    await vi.waitFor(() => expect(communicatorRegistry.get(id)?.resident).toMatchObject({ owner_instance_id: owner, mode: 'resident', draining: true, execution: { verified: false } }));
    ws.send(JSON.stringify({ ...ownerReport(owner), sequence: 2, mode: 'on_demand', draining: false }));
    await vi.waitFor(() => expect(communicatorRegistry.get(id)?.resident?.mode).toBe('on_demand'));
    // A future diagnostic cannot erase a previously accepted report or publish
    // misleading freshness. A request reply supplies a wire-processing barrier.
    const published = vi.spyOn(wsPublisher, 'publish');
    const requestID = randomUUID();
    const barrier = new Promise<Record<string, unknown>>(resolve => ws.once('message', (data: unknown) => resolve(JSON.parse(String(data)))));
    ws.send(JSON.stringify({ ...ownerReport(owner), sequence: 3, mode: 'future' }));
    ws.send(JSON.stringify({ type: 'request', id: requestID, method: 'POST', path: '/host/echo', headers: {}, body: '' }));
    expect(await barrier).toMatchObject({ id: requestID, status: 200 });
    expect(communicatorRegistry.get(id)?.resident).toMatchObject({ sequence: 2, mode: 'on_demand' });
    expect(published).not.toHaveBeenCalled();
    published.mockRestore();
    const closed = new Promise(resolve => ws.once('close', resolve));
    ws.close(); await closed;
    await vi.waitFor(() => expect(communicatorRegistry.get(id)).toBeNull());
    const again = await open(true);
    const replacement = communicatorRegistry.snapshot().find(c => c.view.host_id === 1)!;
    expect(replacement.resident).toBeNull();
    again.close();
  });

  it.each(['no_identity', 'wrong_owner', 'bad_count', 'bad_hash', 'future_protocol', 'future_mode'])(
    'ignores %s while preserving capabilities, heartbeat, request relay and targeted control', async (fault) => {
      await setup();
      const before = new Set(communicatorRegistry.snapshot().map(c => c.view.id));
      const ws = await open(true);
      const id = communicatorRegistry.snapshot().find(c => !before.has(c.view.id))!.view.id;
      const owner = randomUUID();
      const caps = { type: 'capabilities', terminate: true, pid: 1234, started_at: '2026-10-14T00:00:00Z', instance_id: owner, runtime_id: 'fixture-runtime' };
      if (fault !== 'no_identity') {
        ws.send(JSON.stringify(caps));
        await vi.waitFor(() => expect(communicatorRegistry.get(id)?.capabilities.instance_id).toBe(owner));
      }
      const report: Record<string, unknown> = ownerReport(owner);
      if (fault === 'wrong_owner') report.owner_instance_id = randomUUID();
      if (fault === 'bad_count') report.local_requests = -1;
      if (fault === 'bad_hash') report.binary_sha256 = 'arbitrary';
      if (fault === 'future_protocol') report.runtime_protocol = 2;
      if (fault === 'future_mode') report.mode = 'future';
      let closed = false;
      ws.on('close', () => { closed = true; });
      const next = () => new Promise<Record<string, unknown>>((resolve) => ws.once('message', (data: unknown) => resolve(JSON.parse(String(data)))));
      ws.send(JSON.stringify(report));
      if (fault === 'no_identity') ws.send(JSON.stringify(caps));
      let response = next();
      ws.send(JSON.stringify({ type: 'heartbeat', sessions: 0 }));
      expect(await response).toEqual({ type: 'heartbeat', api_version: 1, min_api: 1 });
      expect(communicatorRegistry.get(id)?.resident).toBeNull();
      expect(communicatorRegistry.get(id)?.capabilities.instance_id).toBe(owner);
      response = next();
      const requestID = randomUUID();
      ws.send(JSON.stringify({ type: 'request', id: requestID, method: 'POST', path: '/host/echo', headers: {}, body: '' }));
      expect(await response).toMatchObject({ id: requestID, status: 200 });
      response = next();
      const terminate = communicatorRegistry.terminate(id, 'diagnostic-regression', { ackMs: 1000, closeMs: 0 });
      const command = await response;
      expect(command).toMatchObject({ type: 'terminate', owner_instance_id: owner });
      ws.send(JSON.stringify({ type: 'terminate_ack', request_id: command.request_id, instance_id: owner, accepted: false, reason: 'busy' }));
      expect((await terminate).outcome).toBe('refused');
      expect(closed).toBe(false);
      ws.close();
    },
  );

  // Regression (2026-10-14): a 0.9.81 owner's heartbeat carries `primed` for every
  // scope. The strict schema rejected it and closed the socket with 1008 after the
  // first heartbeat, so every such owner redialled about every 17 s.
  it('keeps a 0.9.81 owner connected when its heartbeat reports primed scopes', async () => {
    await setup();
    const ws = await open(true);
    let closed = false;
    ws.on('close', () => { closed = true; });
    const scope = 'a'.repeat(64);
    const heartbeat = {
      type: 'heartbeat',
      sessions: 0,
      synced_at: '2026-10-14T12:36:05Z',
      sync_scopes: [{ auth: { type: 'auth_state', scope, engine: 'codex', state: 'pending', native_adoption: 'unknown' }, content_error: '', primed: true, running: false, scope }],
    };
    for (const primed of [true, false]) {
      const response = new Promise<Record<string, unknown>>((resolve) => ws.once('message', (data: unknown) => resolve(JSON.parse(String(data)))));
      ws.send(JSON.stringify({ ...heartbeat, sync_scopes: [{ ...heartbeat.sync_scopes[0], primed }] }));
      expect(await response).toEqual({ type: 'heartbeat', api_version: 1, min_api: 1 });
    }
    expect(closed).toBe(false);
    ws.close();
  });

  // Regression (2026-11-26): cxx 0.9.208 adds `switch_signal` once an
  // account_switch frame arrived; the strict schema closed those owners with 1008.
  it('accepts every auth_state field the wrapper communicator reports', async () => {
    await setup();
    const ws = await open(true);
    let closed = false;
    ws.on('close', () => { closed = true; });
    const source = readFileSync(resolve(import.meta.dirname, '../../../../wrappers/cxx/internal/communicator/sync.go'), 'utf8');
    const struct = /type AuthStatus struct \{([\s\S]*?)\n\}/.exec(source)?.[1] ?? '';
    const auth: Record<string, unknown> = {};
    for (const m of struct.matchAll(/^\s*\w+\s+(\*?\w+)\s+`json:"([a-z_]+)/gm)) {
      const [, type, name] = m;
      auth[name!] = type === 'string' ? '' : type === 'int64' ? 3 : true;
    }
    Object.assign(auth, { type: 'auth_state', scope: 'b'.repeat(64), engine: 'claude', state: 'checked', native_adoption: 'unconfirmed', updated_at: '2026-11-26T11:23:24Z' });
    expect(Object.keys(auth)).toContain('switch_signal');
    const response = new Promise<Record<string, unknown>>((done) => ws.once('message', (data: unknown) => done(JSON.parse(String(data)))));
    ws.send(JSON.stringify({ type: 'heartbeat', sessions: 1, synced_at: '2026-11-26T11:23:24Z', sync_scopes: [{ auth, content_error: '', running: false, scope: 'b'.repeat(64) }] }));
    expect(await response).toEqual({ type: 'heartbeat', api_version: 1, min_api: 1 });
    expect(closed).toBe(false);
    ws.close();
  });

  it('keeps a newer owner connected that sends unknown fields at every level of every frame', async () => {
    await setup();
    const ws = await openTcpSocket();
    let closed = false;
    ws.on('close', () => { closed = true; });
    const next = () => new Promise<Record<string, unknown>>((done) => ws.once('message', (data: unknown) => done(JSON.parse(String(data)))));
    let reply = next();
    ws.send(JSON.stringify({ type: 'hello', protocol: 1, username: 'newer', version: '9.9.9', future: { a: 1 } }));
    expect(await reply).toMatchObject({ type: 'ready' });
    const owner = randomUUID();
    ws.send(JSON.stringify({ type: 'capabilities', terminate: true, pid: 1234, started_at: '2026-12-12T00:00:00Z', instance_id: owner, runtime_id: 'r', future: true }));
    ws.send(JSON.stringify({ type: 'terminate_ack', request_id: randomUUID(), accepted: false, future: 1 }));
    const resident = ownerReport(owner);
    ws.send(JSON.stringify({ ...resident, future: 1, execution: { ...resident.execution, future: 1, workload: { ...resident.execution.workload, future: 1 } } }));
    const scope = 'c'.repeat(64);
    const auth = { type: 'auth_state', scope, engine: 'codex', state: 'checked', native_adoption: 'unknown', future: 'x' };
    const heartbeat = { type: 'heartbeat', sessions: 1, synced_at: null, future: [1], sync_scopes: [{ scope, running: false, content_error: '', auth, future: {} }] };
    reply = next();
    ws.send(JSON.stringify(heartbeat));
    expect(await reply).toMatchObject({ type: 'heartbeat' });
    reply = next();
    ws.send(JSON.stringify({ id: randomUUID(), type: 'request', method: 'POST', path: '/host/echo', headers: {}, body: '', future: 1 }));
    expect(await reply).toMatchObject({ status: 200 });
    const view = [...connections.values()].find((c) => c.username === 'newer');
    expect(view?.sync_scopes).toHaveLength(1);
    // Dropped, not stored: console readers never see a field the server does not know.
    expect(JSON.stringify(view)).not.toContain('future');
    const reported = communicatorRegistry.snapshot().find((c) => c.capabilities.instance_id === owner)?.resident;
    expect(reported?.owner_instance_id).toBe(owner);
    expect(JSON.stringify(reported)).not.toContain('future');
    expect(closed).toBe(false);
    // Known fields keep their checks.
    const gone = new Promise<number>((done) => ws.once('close', done));
    ws.send(JSON.stringify({ ...heartbeat, sync_scopes: [{ ...heartbeat.sync_scopes[0], auth: { ...auth, engine: 'other' } }] }));
    expect(await gone).toBe(1008);
  });

  it('uses the existing heartbeat authorization after diagnostic reports', async () => {
    await setup();
    const ws = await open(true);
    const owner = randomUUID();
    ws.send(JSON.stringify({ type: 'capabilities', terminate: true, pid: 1234, started_at: '2026-10-14T00:00:00Z', instance_id: owner, runtime_id: 'fixture-runtime' }));
    await vi.waitFor(() => expect(communicatorRegistry.snapshot().some(c => c.capabilities.instance_id === owner)).toBe(true));
    auth.allowed = false;
    let closed = false;
    ws.on('close', () => { closed = true; });
    ws.send(JSON.stringify(ownerReport(owner)));
    await vi.waitFor(() => expect(communicatorRegistry.snapshot().some(c => c.resident?.owner_instance_id === owner)).toBe(true));
    expect(closed).toBe(false);
    const revoked = new Promise<number>(resolve => ws.once('close', resolve));
    ws.send(JSON.stringify({ type: 'heartbeat', sessions: 0 }));
    expect(await revoked).toBe(1008);
  });
});

describe('communicator API level', () => {
  async function hello(payload: Record<string, unknown>) {
    const ws = await app.injectWS('/host/communicator/connect', { headers: { 'x-api-key': 'host-one' } });
    const ready = new Promise<Record<string, unknown>>((resolve) =>
      ws.once('message', (data: unknown) => resolve(JSON.parse(String(data)))),
    );
    const username = `api-level-${randomUUID()}`;
    ws.send(JSON.stringify({ type: 'hello', protocol: 1, username, version: '0.9.145', ...payload }));
    const frame = await ready;
    return { ws, ready: frame, view: () => [...connections.values()].find((c) => c.username === username) };
  }

  it('advertises api_version and min_api on ready, and records the level the owner states', async () => {
    apiLevelTracker.clear();
    await setup();
    const { ws, ready, view } = await hello({ api_version: 1 });
    expect(ready).toMatchObject({ type: 'ready', protocol: 1, api_version: 1, min_api: 1 });
    expect(Number.isInteger(ready.api_version) && Number.isInteger(ready.min_api)).toBe(true);
    expect(view()?.api_version).toBe(1);
    expect(apiLevelTracker.levelOf(1)).toBe(1);
    apiLevelTracker.clear();
    ws.close();
  });

  it('still greets an old owner that states no level, and records it as unstated', async () => {
    await setup();
    const { ws, ready, view } = await hello({});
    expect(ready).toMatchObject({ type: 'ready', api_version: 1, min_api: 1 });
    expect(view()?.api_version).toBeNull();
    ws.close();
  });

  it.each([['abc'], [0], [-4], [1.5], [{ x: 1 }], [null], [true], [10_000_000]])(
    'never refuses a handshake over an unreadable level %j',
    async (value) => {
      await setup();
      const { ws, ready, view } = await hello({ api_version: value });
      expect(ready).toMatchObject({ type: 'ready', api_version: 1, min_api: 1 });
      expect(view()?.api_version).toBeNull();
      ws.close();
    },
  );

  it('carries both integers on pong and heartbeat replies and accepts a repeated level', async () => {
    await setup();
    const { ws } = await hello({ api_version: 1 });
    const next = () =>
      new Promise<Record<string, unknown>>((resolve) =>
        ws.once('message', (data: unknown) => resolve(JSON.parse(String(data)))),
      );
    let reply = next();
    ws.send(JSON.stringify({ type: 'ping' }));
    expect(await reply).toEqual({ type: 'pong', api_version: 1, min_api: 1 });
    reply = next();
    ws.send(JSON.stringify({ type: 'heartbeat', sessions: 0, api_version: 1 }));
    expect(await reply).toEqual({ type: 'heartbeat', api_version: 1, min_api: 1 });
    ws.close();
  });

  it('forwards X-Cxx-Api on tunnelled requests so the host-auth path can record it', async () => {
    await setup();
    const { ws } = await hello({ api_version: 1 });
    const reply = new Promise<Record<string, unknown>>((resolve) =>
      ws.once('message', (data: unknown) => resolve(JSON.parse(String(data)))),
    );
    ws.send(
      JSON.stringify({
        id: randomUUID(),
        type: 'request',
        method: 'POST',
        path: '/host/echo',
        headers: { 'X-Cxx-Api': '1' },
        body: '',
      }),
    );
    const frame = await reply;
    expect(frame.status).toBe(200);
    const body = JSON.parse(Buffer.from(String(frame.body), 'base64').toString()) as { headers: Record<string, string> };
    expect(body.headers['x-cxx-api']).toBe('1');
    ws.close();
  });
});

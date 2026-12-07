import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { LookupAddress } from 'node:dns';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Agent, request } from 'undici';
import Fastify from 'fastify';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { installOwnerResponseBoundary } from '../../../src/http/plugins/owner-response.js';
import { withOwnerRequestScope } from '../../../src/control-plane/state/runtime.js';
import { createGatewayUpstream } from '../../../src/services/gateway-upstream/index.js';
import { UpstreamNotSentError } from '../../../src/services/gateway-upstream/not-sent.js';
import { memoryOwner } from '../../helpers/memory-owner.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import {
  createGuardedConnector,
  createGuardedLookup,
  isBlockedAddress,
  ownHostsFrom,
  parseBaseUrl,
  parseHostList,
  type UpstreamNetworkPolicy,
} from '../../../src/services/gateway-upstream/base-url.js';
import { clientResponseHeaders, upstreamRequestHeaders } from '../../../src/services/gateway-upstream/headers.js';
import {
  KeyCooldowns,
  classifyStatus,
  orderCandidates,
  requestOrder,
  retryAfterSeconds,
} from '../../../src/services/gateway-upstream/failover.js';
import { describeReason, safeReason } from '../../../src/services/gateway-upstream/telemetry.js';
import { classifyVerification, verifyProviderKey } from '../../../src/services/gateway-upstream/verify.js';
import { createUpstreamAgent, upstreamConfigFromEnv } from '../../../src/services/gateway-upstream/client.js';
import { keyHint } from '../../../src/services/provider-api-keys.js';

const NONE: UpstreamNetworkPolicy = { privateHosts: new Set(), ownHosts: new Set() };

describe('isBlockedAddress', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
    '198.18.0.1',
    '::1',
    '::',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:10.0.0.1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fe80::1%eth0',
    'ff02::1',
    '64:ff9b::7f00:1',
    '64:ff9b::a00:1',
    '2002:7f00:1::1',
    '2001::1',
    '2001:db8::1',
    'not-an-ip',
  ])('blocks %s', (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each(['8.8.8.8', '1.1.1.1', '104.18.6.192', '2606:4700::6810:84e5', '2a00:1450:4001:80b::200e', '64:ff9b::808:808'])(
    'allows %s',
    (address) => {
      expect(isBlockedAddress(address)).toBe(false);
    },
  );
});

describe('parseBaseUrl', () => {
  const policy: UpstreamNetworkPolicy = {
    privateHosts: parseHostList('proxy.internal, 127.0.0.1'),
    ownHosts: ownHostsFrom('https://orchestrator.example.org'),
  };

  it('canonicalises an https URL and drops a trailing slash', () => {
    expect(parseBaseUrl('https://API.Example.com/openai/v1/', policy)).toBe('https://api.example.com/openai/v1');
    expect(parseBaseUrl('https://example.com:8443', policy)).toBe('https://example.com:8443');
  });

  it.each([
    ['http://api.example.com/v1', 'https'],
    ['ftp://api.example.com/v1', 'https'],
    ['https://user:pass@api.example.com/v1', 'credentials'],
    ['https://sk-secret@api.example.com/v1', 'credentials'],
    ['https://api.example.com/v1?x=1', 'query'],
    ['https://api.example.com/v1#frag', 'fragment'],
    ['https://orchestrator.example.org/v1', 'this orchestrator'],
    // 127.0.0.1 itself is a listed private host here; these spell 127.0.0.2.
    ['https://127.2/v1', 'private'],
    ['https://2130706434/v1', 'private'],
    ['https://0x7f000002/v1', 'private'],
    ['https://0177.0.0.2/v1', 'private'],
    ['https://[::1]/v1', 'private'],
    ['https://[::ffff:127.0.0.1]/v1', 'private'],
    ['https://169.254.169.254/latest', 'private'],
    ['https://10.0.0.5/v1', 'private'],
    ['https://localhost/v1', 'private'],
    ['https://foo.localhost/v1', 'private'],
    ['https://api.example.com/v1 x', 'whitespace'],
    ['not a url', 'whitespace'],
    ['/relative', 'absolute'],
    [`https://example.com/${'a'.repeat(520)}`, '512'],
    ['', 'empty'],
  ])('refuses %s', (value, fragment) => {
    expect(() => parseBaseUrl(value, policy)).toThrow(fragment);
  });

  it('never echoes the submitted URL in its error', () => {
    try {
      parseBaseUrl('https://sk-live-secretvalue:x@api.example.com/v1', policy);
      expect.unreachable();
    } catch (err) {
      expect(String((err as Error).message)).not.toContain('secretvalue');
    }
  });

  it('allows plain http and a private address only for listed private hosts', () => {
    expect(parseBaseUrl('http://proxy.internal:8080/v1', policy)).toBe('http://proxy.internal:8080/v1');
    expect(parseBaseUrl('http://127.0.0.1:9000/v1', policy)).toBe('http://127.0.0.1:9000/v1');
    expect(() => parseBaseUrl('http://127.0.0.2:9000/v1', policy)).toThrow('https');
  });
});

describe('createGuardedLookup', () => {
  const resolveTo = (addresses: LookupAddress[]) => (_host: string, _opts: unknown, cb: (err: null, a: LookupAddress[]) => void) =>
    cb(null, addresses);

  function run(policy: UpstreamNetworkPolicy, addresses: LookupAddress[], all: boolean) {
    return new Promise<{ err: unknown; address: unknown; family?: number }>((resolve) =>
      createGuardedLookup(policy, resolveTo(addresses) as never)('upstream.test', { all }, (err, address, family) =>
        resolve({ err, address, family }),
      ),
    );
  }

  it('refuses a name when any resolved address is private (DNS rebinding)', async () => {
    const out = await run(NONE, [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }], true);
    expect((out.err as { code?: string }).code).toBe('EGATEWAYBLOCKED');
  });

  it('refuses a name that resolves to an IPv4-mapped loopback', async () => {
    const out = await run(NONE, [{ address: '::ffff:127.0.0.1', family: 6 }], false);
    expect((out.err as { code?: string }).code).toBe('EGATEWAYBLOCKED');
  });

  it('answers in the shape the caller asked for', async () => {
    const all = await run(NONE, [{ address: '93.184.216.34', family: 4 }], true);
    expect(all).toEqual({ err: null, address: [{ address: '93.184.216.34', family: 4 }], family: undefined });
    const one = await run(NONE, [{ address: '93.184.216.34', family: 4 }], false);
    expect(one).toEqual({ err: null, address: '93.184.216.34', family: 4 });
  });

  it('exempts a listed private host', async () => {
    const out = await run({ privateHosts: new Set(['upstream.test']), ownHosts: new Set() }, [{ address: '127.0.0.1', family: 4 }], false);
    expect(out.err).toBeNull();
  });
});

describe('guarded connector', () => {
  let server: Server | undefined;
  const agents: Agent[] = [];
  afterEach(async () => {
    await Promise.all(agents.splice(0).map((agent) => agent.close()));
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  async function listen(): Promise<number> {
    server = createServer((_req, res) => res.end('reached'));
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  }

  function agentFor(policy: UpstreamNetworkPolicy, resolve?: never) {
    const agent = new Agent({ connect: createGuardedConnector(policy, { connectTimeoutMs: 2000, resolve }) });
    agents.push(agent);
    return agent;
  }

  it('refuses a loopback IP literal unless it is a listed private host', async () => {
    const port = await listen();
    await expect(request(`http://127.0.0.1:${port}/`, { dispatcher: agentFor(NONE) })).rejects.toMatchObject({ code: 'EGATEWAYBLOCKED' });
    const ok = await request(`http://127.0.0.1:${port}/`, {
      dispatcher: agentFor({ privateHosts: new Set(['127.0.0.1']), ownHosts: new Set() }),
    });
    expect(await ok.body.text()).toBe('reached');
  });

  it('refuses plain http to a public host', async () => {
    await expect(request('http://93.184.216.34:1/', { dispatcher: agentFor(NONE) })).rejects.toMatchObject({ code: 'EGATEWAYBLOCKED' });
  });

  it('refuses a name that resolves to loopback before connecting', async () => {
    const port = await listen();
    const resolve = ((_h: string, _o: unknown, cb: (e: null, a: LookupAddress[]) => void) => cb(null, [{ address: '127.0.0.1', family: 4 }])) as never;
    // https so the protocol rule does not decide it: the address check must.
    await expect(request(`https://rebind.test:${port}/`, { dispatcher: agentFor(NONE, resolve) })).rejects.toMatchObject({
      code: 'EGATEWAYBLOCKED',
    });
  });
});

describe('header policy', () => {
  it('forwards SDK request headers and replaces the client credential', () => {
    const out = upstreamRequestHeaders(
      {
        authorization: 'Bearer sk-cdx-client',
        'x-api-key': 'client-key',
        cookie: 'session=1',
        'openai-organization': 'org-other',
        'openai-project': 'proj-other',
        'content-type': 'application/json',
        accept: 'text/event-stream',
        'accept-encoding': 'gzip',
        'user-agent': 'OpenAI/Python 1.0',
        'idempotency-key': 'abc',
        'x-stainless-retry-count': '0',
        'openai-beta': 'assistants=v2',
        'anthropic-beta': 'x',
        'x-forwarded-for': '1.2.3.4',
        host: 'orchestrator.example.org',
        connection: 'keep-alive',
        'content-length': '12',
      },
      'openai',
      'sk-upstream',
    );
    expect(out).toEqual({
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'accept-encoding': 'gzip',
      'user-agent': 'OpenAI/Python 1.0',
      'idempotency-key': 'abc',
      'x-stainless-retry-count': '0',
      'openai-beta': 'assistants=v2',
      authorization: 'Bearer sk-upstream',
    });
  });

  it('uses x-api-key and a default anthropic-version for Anthropic', () => {
    const out = upstreamRequestHeaders({ authorization: 'Bearer client', 'anthropic-beta': 'tools-2024' }, 'anthropic', 'sk-ant-api03-up', {
      contentLength: 10,
    });
    expect(out).toEqual({
      'anthropic-beta': 'tools-2024',
      'anthropic-version': '2023-06-01',
      'content-length': '10',
      'x-api-key': 'sk-ant-api03-up',
    });
    expect(out.authorization).toBeUndefined();
  });

  it('keeps our CORS headers, strips account headers and replaces the request id', () => {
    const out = clientResponseHeaders(
      {
        'content-type': 'text/event-stream',
        'x-request-id': 'req_upstream',
        'openai-organization': 'org-ours',
        'openai-project': 'proj-ours',
        'set-cookie': ['__cf_bm=1'],
        server: 'cloudflare',
        'cf-ray': 'abc',
        'x-ratelimit-remaining-requests': '99',
        'anthropic-ratelimit-tokens-remaining': '5',
        'retry-after': '3',
        'transfer-encoding': 'chunked',
      },
      { 'access-control-allow-origin': '*', 'x-request-id': 'ours-1', 'content-type': 'application/json' },
      'ours-1',
    );
    expect(out).toEqual({
      'access-control-allow-origin': '*',
      'content-type': 'text/event-stream',
      'x-request-id': 'req_upstream',
      'x-ratelimit-remaining-requests': '99',
      'anthropic-ratelimit-tokens-remaining': '5',
      'retry-after': '3',
      'x-gateway-request-id': 'ours-1',
    });
  });
});

describe('failover policy', () => {
  it('classifies only key-specific statuses as failover', () => {
    expect([401, 403, 429, 400, 404, 500, 529, 200].map(classifyStatus)).toEqual([
      'unauthorized',
      'forbidden',
      'rate_limited',
      'commit',
      'commit',
      'commit',
      'commit',
      'commit',
    ]);
  });

  it('clamps retry-after to 1-300 s with a 30 s default', () => {
    expect(retryAfterSeconds({})).toBe(30);
    expect(retryAfterSeconds({ 'retry-after': '0' })).toBe(1);
    expect(retryAfterSeconds({ 'retry-after': '12' })).toBe(12);
    expect(retryAfterSeconds({ 'retry-after': '86400' })).toBe(300);
    expect(retryAfterSeconds({ 'retry-after-ms': '1500' })).toBe(2);
    expect(retryAfterSeconds({ 'retry-after': 'garbage' })).toBe(30);
    const now = Date.parse('2026-11-26T12:00:00Z');
    expect(retryAfterSeconds({ 'retry-after': 'Thu, 26 Nov 2026 12:00:45 GMT' }, now)).toBe(45);
  });

  it('orders by sort_order and id and moves cooling keys to the end', () => {
    const cooldowns = new KeyCooldowns();
    const now = 1_000_000;
    const keys = [
      { id: 3, sortOrder: 1 },
      { id: 1, sortOrder: 0 },
      { id: 2, sortOrder: 0 },
      { id: 4, sortOrder: 2 },
    ];
    expect(orderCandidates(keys, cooldowns, now).map((k) => k.id)).toEqual([1, 2, 3, 4]);
    cooldowns.set(1, 60, now);
    cooldowns.set(2, 30, now);
    expect(orderCandidates(keys, cooldowns, now).map((k) => k.id)).toEqual([3, 4, 2, 1]);
    expect(orderCandidates(keys, cooldowns, now + 61_000).map((k) => k.id)).toEqual([1, 2, 3, 4]);
  });

  it('starts at the current key, wraps around, and falls back to the top for an unknown current key', () => {
    const cooldowns = new KeyCooldowns();
    const now = 1_000_000;
    const keys = [
      { id: 1, sortOrder: 0 },
      { id: 2, sortOrder: 1 },
      { id: 3, sortOrder: 2 },
    ];
    expect(orderCandidates(keys, cooldowns, now, 2).map((k) => k.id)).toEqual([2, 3, 1]);
    expect(orderCandidates(keys, cooldowns, now, 3).map((k) => k.id)).toEqual([3, 1, 2]);
    expect(orderCandidates(keys, cooldowns, now, 99).map((k) => k.id)).toEqual([1, 2, 3]);
    expect(orderCandidates(keys, cooldowns, now, null).map((k) => k.id)).toEqual([1, 2, 3]);
    // A cooling current key still moves last; the rotation order holds for the rest.
    cooldowns.set(3, 30, now);
    expect(orderCandidates(keys, cooldowns, now, 3).map((k) => k.id)).toEqual([1, 2, 3]);
    cooldowns.set(1, 10, now);
    expect(orderCandidates(keys, cooldowns, now, 2).map((k) => k.id)).toEqual([2, 1, 3]);
  });
});

describe('provider key pin', () => {
  it('leads with the pinned key ahead of every tier and keeps the rest in order', () => {
    const cooldowns = new KeyCooldowns();
    const now = 1_000_000;
    const keys = [
      { id: 1, sortOrder: 0, credit: { resetAt: 10, exhausted: false } },
      { id: 2, sortOrder: 1 },
      { id: 3, sortOrder: 2 },
      { id: 4, sortOrder: 3, credit: { resetAt: 5, exhausted: true } },
    ];
    expect(requestOrder(keys, 3).map((k) => k.id)).toEqual([1, 3, 2, 4]);
    // A pin outranks the credit tier, and a used-up credit too.
    expect(requestOrder(keys, 3, 2).map((k) => k.id)).toEqual([2, 1, 3, 4]);
    expect(requestOrder(keys, null, 4).map((k) => k.id)).toEqual([4, 1, 2, 3]);
    // A pin that is not a candidate changes nothing.
    expect(requestOrder(keys, 3, 99).map((k) => k.id)).toEqual([1, 3, 2, 4]);
    // A cooling pinned key waits behind the ready ones.
    expect(orderCandidates(keys, cooldowns, now, null, 3).map((k) => k.id)).toEqual([3, 1, 2, 4]);
    cooldowns.set(3, 30, now);
    expect(orderCandidates(keys, cooldowns, now, null, 3).map((k) => k.id)).toEqual([1, 2, 4, 3]);
  });
});

describe('preferred provider key', () => {
  const keys = [
    { id: 1, sortOrder: 0, credit: { resetAt: 10, exhausted: false } },
    { id: 2, sortOrder: 1 },
    { id: 3, sortOrder: 2 },
    { id: 4, sortOrder: 3, credit: { resetAt: 20, exhausted: false } },
    { id: 5, sortOrder: 4, credit: { resetAt: 5, exhausted: true } },
  ];

  it('leads ahead of the credit tier while its credit lasts', () => {
    expect(requestOrder(keys, 3).map((k) => k.id)).toEqual([1, 4, 3, 2, 5]);
    expect(requestOrder(keys, 3, null, 4).map((k) => k.id)).toEqual([4, 1, 3, 2, 5]);
    // A key without a credit can be preferred too.
    expect(requestOrder(keys, 3, null, 2).map((k) => k.id)).toEqual([2, 1, 4, 3, 5]);
  });

  it('falls back to the normal order while its credit is used up, and when it is no candidate', () => {
    expect(requestOrder(keys, 3, null, 5).map((k) => k.id)).toEqual([1, 4, 3, 2, 5]);
    expect(requestOrder(keys, 3, null, 99).map((k) => k.id)).toEqual([1, 4, 3, 2, 5]);
  });

  it('yields to a route pin, and a cooling preferred key waits behind the ready ones', () => {
    expect(requestOrder(keys, 3, 2, 4).map((k) => k.id)).toEqual([2, 4, 1, 3, 5]);
    const cooldowns = new KeyCooldowns();
    const now = 1_000_000;
    cooldowns.set(4, 30, now);
    expect(orderCandidates(keys, cooldowns, now, 3, null, 4).map((k) => k.id)).toEqual([1, 3, 2, 5, 4]);
  });
});

describe('reason vocabulary', () => {
  it('redacts key-like tokens and caps at 255 characters', () => {
    expect(safeReason('failed for sk-proj-abcdefghijklmnop and xai-ABCDEFGHIJ')).toBe('failed for [redacted] and [redacted]');
    expect(safeReason('x'.repeat(10) + ' ' + 'y '.repeat(300)).length).toBe(255);
    expect(describeReason('unauthorized', 401)).toBe('unauthorized (HTTP 401)');
    expect(describeReason('unreachable')).toBe('unreachable');
  });
});

describe('keyHint', () => {
  it('keeps the type prefix and the last four characters', () => {
    expect(keyHint('sk-proj-abcdefghijklmnopqrstuvwx1234')).toBe('sk-proj-…1234');
    expect(keyHint('sk-ant-api03-abcdefghijklmnop9876')).toBe('sk-ant-…9876');
    expect(keyHint('xai-abcdefghijklmnopqrstu5678')).toBe('xai-…5678');
    expect(keyHint('abcdefghijklmnopqrst4321')).toBe('…4321');
  });
});

describe('verifyProviderKey', () => {
  let server: Server | undefined;
  let agent: Agent | undefined;
  afterEach(async () => {
    await agent?.close();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = agent = undefined;
  });

  async function upstream(status: number, seen: Array<Record<string, unknown>>): Promise<string> {
    server = createServer((req, res) => {
      seen.push({ path: req.url, ...req.headers });
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'leaked body sk-should-never-appear-anywhere' } }));
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    agent = createUpstreamAgent(upstreamConfigFromEnv({ GATEWAY_UPSTREAM_PRIVATE_HOSTS: '127.0.0.1' } as never));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  }

  it.each([
    [200, 'valid', 'ok (HTTP 200)'],
    [401, 'invalid', 'unauthorized (HTTP 401)'],
    [403, 'invalid', 'forbidden (HTTP 403)'],
    [429, 'error', 'rate_limited (HTTP 429)'],
    [500, 'error', 'upstream_error (HTTP 500)'],
  ])('maps HTTP %i to %s without echoing the body', async (status, state, reason) => {
    const seen: Array<Record<string, unknown>> = [];
    const base = await upstream(status, seen);
    const result = await verifyProviderKey(agent!, 'anthropic', base, 'sk-ant-api03-verifyme');
    expect(result).toEqual({ state, reason, status });
    expect(JSON.stringify(result)).not.toContain('should-never-appear');
    expect(seen[0]).toMatchObject({ path: '/v1/models', 'x-api-key': 'sk-ant-api03-verifyme', 'anthropic-version': '2023-06-01' });
  });

  it('keeps a key that authenticated but lacks a scope, and reads xAI\'s 400 for a wrong key', () => {
    const restricted = classifyVerification(
      'openai',
      401,
      JSON.stringify({ error: { message: 'You have insufficient permissions for this operation. Missing scopes: api.model.read.' } }),
    );
    expect(restricted).toEqual({ state: 'valid', reason: 'restricted (HTTP 401)', status: 401 });
    expect(
      classifyVerification('anthropic', 403, '{"type":"error","error":{"type":"permission_error","message":"no access"}}'),
    ).toEqual({ state: 'valid', reason: 'restricted (HTTP 403)', status: 403 });
    expect(classifyVerification('openai', 401, '{"error":{"code":"invalid_api_key","message":"Incorrect API key provided"}}')).toEqual({
      state: 'invalid',
      reason: 'unauthorized (HTTP 401)',
      status: 401,
    });
    expect(classifyVerification('xai', 400, '{"error":"Incorrect API key provided: xa***"}')).toEqual({
      state: 'invalid',
      reason: 'unauthorized (HTTP 400)',
      status: 400,
    });
    expect(classifyVerification('openai', 400, '{"error":"Incorrect API key provided"}').state).toBe('error');
    expect(classifyVerification('xai', 400, '{"error":"bad request"}').state).toBe('error');
  });

  it('classifies a real error answer from its first bytes only', async () => {
    server = createServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.write('{"error":{"message":"Missing scopes: api.model.read"},"pad":"');
      res.end(`${'x'.repeat(64 * 1024)}"}`);
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    agent = createUpstreamAgent(upstreamConfigFromEnv({ GATEWAY_UPSTREAM_PRIVATE_HOSTS: '127.0.0.1' } as never));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    expect(await verifyProviderKey(agent, 'openai', base, 'sk-proj-verifyme1234')).toEqual({
      state: 'valid',
      reason: 'restricted (HTTP 401)',
      status: 401,
    });
  });

  it('uses the guarded agent: a loopback base is refused when not a private host', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const base = await upstream(200, seen);
    const guarded = createUpstreamAgent(upstreamConfigFromEnv({} as never));
    try {
      const result = await verifyProviderKey(guarded, 'openai', base, 'sk-proj-verifyme1234');
      expect(result).toEqual({ state: 'error', reason: 'blocked_address', status: null });
      expect(seen).toHaveLength(0);
    } finally {
      await guarded.close();
    }
  });
});

describe('forward exits that sent nothing', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  /** One route that forwards like the dispatch does and reports what the forward threw. */
  async function harness(answer: (res: import('node:http').ServerResponse) => void, settings: Array<[string, string]> = []) {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      // Forwards only; a 401 also starts a background GET /models re-verification.
      if (req.method === 'POST') seen.push(String(req.headers.authorization));
      answer(res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const owner = memoryOwner({ versions: settings.map(([name, version]) => ({ name, version, updatedAt: '2026-01-01T00:00:00Z' })) });
    cleanups.push(() => owner.close());
    const ctx = { db: owner.db, keyring: testKeyring(), env: {} as never };
    const upstream = createGatewayUpstream(ctx, { config: upstreamConfigFromEnv({ GATEWAY_UPSTREAM_PRIVATE_HOSTS: '127.0.0.1' } as never) });
    cleanups.push(() => upstream.close());
    const app = Fastify({ logger: false });
    app.addHook('onRequest', (_req, _reply, done) => withOwnerRequestScope(done));
    installOwnerResponseBoundary(app, owner.owner);
    await app.register(envelopePlugin);
    app.post('/v1/chat/completions', async (req, reply) => {
      const exhaustible = req.headers['x-test-exhaustible'] === '1';
      try {
        await upstream.forward(req, reply, 'openai', new AbortController().signal, { exhaustible });
        return reply;
      } catch (err) {
        // What the dispatch does on a not-sent error: answer from elsewhere.
        if (exhaustible && err instanceof UpstreamNotSentError) return { fell_back: err.reason, status: err.status, code: err.code };
        throw err;
      }
    });
    await app.ready();
    cleanups.push(() => app.close());
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const send = (exhaustible: boolean) =>
      app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        headers: { 'content-type': 'application/json', ...(exhaustible ? { 'x-test-exhaustible': '1' } : {}) },
        payload: '{}',
      });
    return { upstream, seen, base, send };
  }

  const answer = (status: number) => (res: import('node:http').ServerResponse) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(`{"status":${status}}`);
  };

  it.each([401, 403, 429])('throws the last key\'s %i as upstream_refused only when exhaustible, after recording it', async (status) => {
    const h = await harness(answer(status));
    const id = (await h.upstream.keys.create({ provider: 'openai', label: 'a', key: 'sk-proj-AAAAAAAAAAAAAAAAAAAAAAAA', base_url: h.base })).id;
    expect((await h.send(true)).json()).toEqual({ fell_back: 'upstream_refused', status: 503, code: 'upstream_refused' });
    await vi.waitFor(async () => expect((await h.upstream.keys.get(id))?.lastErrorStatus).toBe(status));
    // Without a fallback the same answer passes through unchanged, cooling or not.
    const passed = await h.send(false);
    expect(passed.statusCode).toBe(status);
    expect(passed.payload).toBe(`{"status":${status}}`);
    expect(h.seen).toHaveLength(2);
    // 429 cools the key, so a fallback route does not ask it at all; 403 does not cool;
    // 401's background re-verification (also 401 here) marks the key invalid.
    if (status === 401) await vi.waitFor(async () => expect((await h.upstream.keys.get(id))?.verificationState).toBe('invalid'));
    const again = (await h.send(true)).json();
    expect(again.fell_back).toBe({ 401: 'upstream_unconfigured', 403: 'upstream_refused', 429: 'upstream_cooling' }[status]);
    expect(h.seen).toHaveLength(status === 403 ? 3 : 2);
  });

  it('keeps status, code and body of every not-sent exit, and never marks a committed answer', async () => {
    const none = await harness(answer(200));
    expect((await none.send(true)).json()).toEqual({ fell_back: 'upstream_unconfigured', status: 503, code: 'upstream_unconfigured' });
    const plain = await none.send(false);
    expect(plain.statusCode).toBe(503);
    expect(JSON.parse(plain.payload).error.code).toBe('upstream_unconfigured');

    const off = await harness(answer(200), [['codex_engine_disabled', '1']]);
    expect((await off.send(true)).json()).toEqual({ fell_back: 'provider_engine_disabled', status: 503, code: 'api_disabled' });

    const failing = await harness(answer(500));
    await failing.upstream.keys.create({ provider: 'openai', label: 'a', key: 'sk-proj-AAAAAAAAAAAAAAAAAAAAAAAA', base_url: failing.base });
    const committed = await failing.send(true);
    expect(committed.statusCode).toBe(500);
    expect(committed.payload).toBe('{"status":500}');
  });

  it('marks a request no key could connect for as upstream_unreachable', async () => {
    const h = await harness(answer(200));
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    await h.upstream.keys.create({ provider: 'openai', label: 'a', key: 'sk-proj-AAAAAAAAAAAAAAAAAAAAAAAA', base_url: `http://127.0.0.1:${port}/v1` });
    expect((await h.send(true)).json()).toEqual({ fell_back: 'upstream_unreachable', status: 502, code: 'upstream_unreachable' });
  });
});

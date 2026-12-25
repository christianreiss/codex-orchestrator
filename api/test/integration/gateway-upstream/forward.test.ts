/**
 * The `upstream` source end to end: real routes, real key resolvers, real
 * owner state and owner response boundary, real undici agent, against a local
 * `node:http` fake provider on 127.0.0.1 (listed as a private host).
 */
import http from 'node:http';
import zlib from 'node:zlib';
import net, { type AddressInfo } from 'node:net';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { request } from 'undici';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { requestIdPlugin } from '../../../src/http/plugins/request-id.js';
import { installOwnerResponseBoundary } from '../../../src/http/plugins/owner-response.js';
import { withOwnerRequestScope } from '../../../src/control-plane/state/runtime.js';
import { registerOpenAiCompatRoutes } from '../../../src/routes/v1/index.js';
import { registerAnthropicCompatRoutes } from '../../../src/routes/anthropic-v1/index.js';
import { registerGrokCompatRoutes } from '../../../src/routes/grok-v1/index.js';
import { registerKimiCompatRoutes } from '../../../src/routes/kimi-v1/index.js';
import { OpenAiKeyService } from '../../../src/services/openai-keys.js';
import { createGatewayBackends, type GatewayWiring } from '../../../src/services/gateway-backends.js';
import { createSurfaceRouting } from '../../../src/services/api-surfaces.js';
import { createGatewayUpstream, type GatewayUpstream } from '../../../src/services/gateway-upstream/index.js';
import { upstreamConfigFromEnv, type UpstreamConfig } from '../../../src/services/gateway-upstream/client.js';
import type { ProviderId } from '../../../src/services/gateway-upstream/providers.js';
import { SettingsService } from '../../../src/services/settings.js';
import { memoryOwner, type MemoryOwner } from '../../helpers/memory-owner.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { flushProviderKeyTelemetry } from '../../../src/services/gateway-upstream/telemetry.js';
import { CREDIT_PROBE_MODELS } from '../../../src/services/gateway-upstream/credit-probe.js';
import { createCreditProbeRunner, creditProbeObligations } from '../../../src/ops/provider-credit-probe-worker.js';
import { adminEvents } from '../../../src/db/schema.js';
import { sha256Hex } from '../../../src/security/hash.js';

const GW = `sk-cdx-${'1'.repeat(64)}`; // unpinned: follows the surface default
const GW_UP = `sk-cdx-${'2'.repeat(64)}`; // pinned upstream
const GW_EMU = `sk-cdx-${'3'.repeat(64)}`; // pinned emulated
const GW_ANT = `sk-ant-${'4'.repeat(64)}`; // Anthropic namespace, pinned upstream
const GW_GROK = `sk-cgx-${'5'.repeat(64)}`;
const GW_KIMI = `sk-ckx-${'6'.repeat(64)}`;
const KEY_A = 'sk-proj-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const KEY_B = 'sk-proj-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

function gatewayKey(id: number, key: string, engine: string, source: string | null) {
  return {
    id,
    name: `key-${id}`,
    keyPrefix: `${key.slice(0, 16)}...`,
    keyHash: sha256Hex(key),
    adminUserId: null,
    isActive: 1,
    useCount: 0,
    lastUsedAt: null,
    expiresAt: null,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    engine,
    backendEngine: null,
    source,
  };
}

const GATEWAY_KEYS = [
  gatewayKey(1, GW, 'codex', null),
  gatewayKey(2, GW_UP, 'codex', 'upstream'),
  gatewayKey(3, GW_EMU, 'codex', 'emulated'),
  gatewayKey(4, GW_ANT, 'claude', 'upstream'),
  gatewayKey(5, GW_GROK, 'grok', 'upstream'),
  gatewayKey(6, GW_KIMI, 'kimi', 'upstream'),
];

function setting(name: string, version: string) {
  return { name, version, updatedAt: '2026-01-01T00:00:00Z' };
}

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

interface FakeProvider {
  base: string;
  seen: Seen[];
  close(): Promise<void>;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fakeProvider(handler: (seen: Seen, res: http.ServerResponse) => void | Promise<void>): Promise<FakeProvider> {
  const seen: Seen[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const entry = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) };
    seen.push(entry);
    try {
      await handler(entry, res);
    } catch {
      res.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  cleanups.push(close);
  return { base: `http://127.0.0.1:${port}/v1`, seen, close };
}

/** A port nothing listens on. */
async function closedPort(): Promise<number> {
  const server = http.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function keyOf(seen: Seen): string | undefined {
  const auth = seen.headers.authorization;
  return typeof auth === 'string' ? auth.replace(/^Bearer /, '') : (seen.headers['x-api-key'] as string | undefined);
}

interface Harness extends MemoryOwner {
  app: FastifyInstance;
  upstream: GatewayUpstream;
  gatewayKeys: OpenAiKeyService;
  addKey(provider: ProviderId, key: string, baseUrl: string): Promise<number>;
}

async function harness(options: { settings?: Array<[string, string]>; config?: Partial<UpstreamConfig> } = {}): Promise<Harness> {
  const owner = memoryOwner({
    openaiApiKeys: GATEWAY_KEYS,
    versions: [setting('kimi_api_disabled', '0'), ...(options.settings ?? []).map(([name, value]) => setting(name, value))],
  });
  cleanups.push(() => owner.close());
  const keyring = testKeyring();
  const ctx = { db: owner.db, env: {} as never, keyring };
  const config = { ...upstreamConfigFromEnv({ GATEWAY_UPSTREAM_PRIVATE_HOSTS: '127.0.0.1' } as never), ...options.config };
  const upstream = createGatewayUpstream(ctx, { config });
  cleanups.push(() => upstream.close());
  const gateway: GatewayWiring = { backends: createGatewayBackends(ctx), routing: createSurfaceRouting(owner.db), upstream };

  const app = Fastify({ logger: false });
  app.decorateRequest('clientIp', '127.0.0.1');
  app.addHook('onRequest', (_req, _reply, done) => withOwnerRequestScope(done));
  installOwnerResponseBoundary(app, owner.owner);
  await app.register(cookie);
  await app.register(requestIdPlugin);
  await app.register(envelopePlugin);
  await registerOpenAiCompatRoutes(app, ctx, { gateway });
  await registerAnthropicCompatRoutes(app, ctx, { gateway });
  await registerGrokCompatRoutes(app, ctx, { gateway });
  await registerKimiCompatRoutes(app, ctx, { gateway });
  await app.ready();
  cleanups.push(() => app.close());

  return {
    ...owner,
    app,
    upstream,
    gatewayKeys: new OpenAiKeyService({ db: owner.db }),
    async addKey(provider, key, baseUrl) {
      return (await upstream.keys.create({ provider, label: `${provider} key`, key, base_url: baseUrl })).id;
    },
  };
}

const ok = (body = '{"ok":true}') => (_seen: Seen, res: http.ServerResponse) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(body);
};

describe('gateway upstream source', () => {
  it('forwards the exact bytes with the provider key and applies the header policy both ways', async () => {
    const answer = '{"id":"chatcmpl-1",   "weird":"spacing ✓"}';
    const provider = await fakeProvider((_seen, res) => {
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-request-id': 'req_up_1',
        'openai-organization': 'org-secret',
        'openai-project': 'proj_secret',
        'set-cookie': '__cf_bm=abc',
        server: 'cloudflare',
        'cf-ray': '123-FRA',
        'x-ratelimit-remaining-requests': '99',
        'openai-processing-ms': '12',
      });
      res.end(answer);
    });
    const h = await harness();
    await h.addKey('openai', KEY_A, provider.base);
    const body = '{"model":"gpt-x",\n  "messages":[{"role":"user","content":"héllo"}], "extra_field": 1}';

    const r = await h.app.inject({
      method: 'POST',
      url: '/v1/chat/completions?trace=1',
      headers: {
        authorization: `Bearer ${GW_UP}`,
        'content-type': 'application/json',
        'openai-organization': 'org-client',
        'openai-project': 'proj-client',
        cookie: 'session=1',
        'x-forwarded-for': '203.0.113.9',
        'x-stainless-lang': 'js',
        'idempotency-key': 'idem-1',
      },
      payload: body,
    });

    expect(r.statusCode).toBe(200);
    expect(r.payload).toBe(answer);
    expect(r.headers['x-request-id']).toBe('req_up_1');
    expect(r.headers['x-gateway-request-id']).toEqual(expect.any(String));
    expect(r.headers['x-gateway-request-id']).not.toBe('req_up_1');
    expect(r.headers['x-ratelimit-remaining-requests']).toBe('99');
    expect(r.headers['openai-processing-ms']).toBe('12');
    for (const stripped of ['openai-organization', 'openai-project', 'set-cookie', 'server', 'cf-ray']) {
      expect(r.headers[stripped]).toBeUndefined();
    }

    expect(provider.seen).toHaveLength(1);
    const seen = provider.seen[0]!;
    expect(seen.method).toBe('POST');
    expect(seen.url).toBe('/v1/chat/completions?trace=1');
    expect(seen.body.equals(Buffer.from(body))).toBe(true);
    expect(seen.headers.authorization).toBe(`Bearer ${KEY_A}`);
    expect(seen.headers['x-stainless-lang']).toBe('js');
    expect(seen.headers['idempotency-key']).toBe('idem-1');
    for (const dropped of ['openai-organization', 'openai-project', 'cookie', 'x-forwarded-for', 'x-api-key']) {
      expect(seen.headers[dropped]).toBeUndefined();
    }
  });

  it('follows the surface default for unpinned keys and honours an emulated pin', async () => {
    const provider = await fakeProvider(ok());
    const emulated = await harness();
    await emulated.addKey('openai', KEY_A, provider.base);
    const asEmulated = await emulated.app.inject({
      method: 'POST',
      url: '/v1/embeddings',
      headers: { authorization: `Bearer ${GW}`, 'content-type': 'application/json' },
      payload: '{}',
    });
    expect(asEmulated.statusCode).toBe(400);
    expect(JSON.parse(asEmulated.payload).error.code).toBe('unsupported_endpoint');
    expect(provider.seen).toHaveLength(0);

    const upstream = await harness({ settings: [['api_surface_source_openai', 'upstream']] });
    await upstream.addKey('openai', KEY_A, provider.base);
    const forwarded = await upstream.app.inject({
      method: 'POST',
      url: '/v1/embeddings',
      headers: { authorization: `Bearer ${GW}`, 'content-type': 'application/json' },
      payload: '{"input":"x"}',
    });
    expect(forwarded.statusCode).toBe(200);
    expect(provider.seen.map((s) => s.url)).toEqual(['/v1/embeddings']);

    const pinned = await upstream.app.inject({
      method: 'POST',
      url: '/v1/embeddings',
      headers: { authorization: `Bearer ${GW_EMU}`, 'content-type': 'application/json' },
      payload: '{}',
    });
    expect(pinned.statusCode).toBe(400);
    expect(provider.seen).toHaveLength(1);
  });

  it('fails over on 401, cools the key, and only a re-verification marks it invalid', async () => {
    const provider = await fakeProvider((seen, res) => {
      if (keyOf(seen) === KEY_A) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"error":{"message":"Incorrect API key provided: sk-proj-AAAA"}}');
        return;
      }
      ok('{"from":"b"}')(seen, res);
    });
    const h = await harness();
    const a = await h.addKey('openai', KEY_A, provider.base);
    await h.addKey('openai', KEY_B, provider.base);

    const first = await h.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${GW_UP}`, 'content-type': 'application/json' },
      payload: '{"model":"m"}',
    });
    expect(first.statusCode).toBe(200);
    expect(first.payload).toBe('{"from":"b"}');

    await vi.waitFor(async () => expect((await h.upstream.keys.get(a))?.verificationState).toBe('invalid'));
    const verify = provider.seen.find((s) => s.method === 'GET' && s.url === '/v1/models');
    expect(verify && keyOf(verify)).toBe(KEY_A);
    const invalid = await h.upstream.keys.get(a);
    expect(invalid?.verificationReason).toBe('unauthorized (HTTP 401)');
    expect(JSON.stringify(invalid)).not.toContain('Incorrect API key');

    provider.seen.length = 0;
    const second = await h.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${GW_UP}`, 'content-type': 'application/json' },
      payload: '{"model":"m"}',
    });
    expect(second.statusCode).toBe(200);
    expect(provider.seen.map(keyOf)).toEqual([KEY_B]);
  });

  it('passes the last key\'s 429 through and tries a rate-limited key last next time', async () => {
    const provider = await fakeProvider((seen, res) => {
      if (keyOf(seen) === KEY_A) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '7' });
        res.end('{"error":{"type":"rate_limit"}}');
        return;
      }
      ok()(seen, res);
    });
    const single = await harness();
    await single.addKey('openai', KEY_A, provider.base);
    const limited = await single.app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: { authorization: `Bearer ${GW_UP}`, 'content-type': 'application/json' },
      payload: '{}',
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBe('7');
    expect(limited.payload).toBe('{"error":{"type":"rate_limit"}}');

    provider.seen.length = 0;
    const two = await harness();
    await two.addKey('openai', KEY_A, provider.base);
    await two.addKey('openai', KEY_B, provider.base);
    const send = () =>
      two.app.inject({
        method: 'POST',
        url: '/v1/responses',
        headers: { authorization: `Bearer ${GW_UP}`, 'content-type': 'application/json' },
        payload: '{}',
      });
    expect((await send()).statusCode).toBe(200);
    expect((await send()).statusCode).toBe(200);
    expect(provider.seen.map(keyOf)).toEqual([KEY_A, KEY_B, KEY_B]);
  });

  it('stays on the key that answered (sticky round robin), wraps around, and leaves the pointer on a pass-through', async () => {
    const KEY_C = 'sk-proj-CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
    const failing = new Set<string>([KEY_A]);
    const provider = await fakeProvider((seen, res) => {
      if (failing.has(keyOf(seen) ?? '')) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end('{"error":{"type":"forbidden"}}');
        return;
      }
      ok(`{"from":"${keyOf(seen)?.slice(8, 9)}"}`)(seen, res);
    });
    const h = await harness();
    const a = await h.addKey('openai', KEY_A, provider.base);
    const b = await h.addKey('openai', KEY_B, provider.base);
    const c = await h.addKey('openai', KEY_C, provider.base);
    const send = () =>
      h.app.inject({
        method: 'POST',
        url: '/v1/responses',
        headers: { authorization: `Bearer ${GW_UP}`, 'content-type': 'application/json' },
        payload: '{}',
      });

    // Key A fails, B answers and becomes current.
    expect((await send()).payload).toBe('{"from":"B"}');
    await vi.waitFor(async () => expect(await h.upstream.keys.currentKeyId('openai')).toBe(b));
    // A recovers, but the gateway stays on B.
    failing.clear();
    provider.seen.length = 0;
    expect((await send()).payload).toBe('{"from":"B"}');
    expect(provider.seen.map(keyOf)).toEqual([KEY_B]);

    // B fails: C takes over; C fails: the order wraps around to A.
    failing.add(KEY_B);
    expect((await send()).payload).toBe('{"from":"C"}');
    await vi.waitFor(async () => expect(await h.upstream.keys.currentKeyId('openai')).toBe(c));
    failing.add(KEY_C);
    provider.seen.length = 0;
    expect((await send()).payload).toBe('{"from":"A"}');
    expect(provider.seen.map(keyOf)).toEqual([KEY_C, KEY_A]);
    await vi.waitFor(async () => expect(await h.upstream.keys.currentKeyId('openai')).toBe(a));

    // Every key refuses: the last answer passes through and the pointer stays.
    failing.add(KEY_A);
    expect((await send()).statusCode).toBe(403);
    expect(await h.upstream.keys.currentKeyId('openai')).toBe(a);
  });

  it('starts with the pinned provider key, fails over from it, and never moves the key in use', async () => {
    const failing = new Set<string>();
    const provider = await fakeProvider((seen, res) => {
      if (failing.has(keyOf(seen) ?? '')) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
        res.end('{"error":{"type":"rate_limited"}}');
        return;
      }
      ok(`{"from":"${keyOf(seen)?.slice(8, 9)}"}`)(seen, res);
    });
    const h = await harness({ settings: [['api_surface_source_openai', 'upstream']] });
    const a = await h.addKey('openai', KEY_A, provider.base);
    const b = await h.addKey('openai', KEY_B, provider.base);
    const send = (key: string) =>
      h.app.inject({ method: 'POST', url: '/v1/responses', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, payload: '{}' });

    // The gateway key pins its own upstream source to key B: B answers, and the provider's key in use stays untouched.
    await h.gatewayKeys.update(2, 'codex', { providerKeyId: b });
    expect((await send(GW_UP)).payload).toBe('{"from":"B"}');
    expect(provider.seen.map(keyOf)).toEqual([KEY_B]);
    expect(await h.upstream.keys.currentKeyId('openai')).toBeNull();

    // An unpinned key follows the API: the normal order first, then the API's own pin.
    expect((await send(GW)).payload).toBe('{"from":"A"}');
    await vi.waitFor(async () => expect(await h.upstream.keys.currentKeyId('openai')).toBe(a));
    await new SettingsService(h.db).set('api_surface_provider_key_openai', String(b));
    expect((await send(GW)).payload).toBe('{"from":"B"}');
    expect(await h.upstream.keys.currentKeyId('openai')).toBe(a);

    // A failing pinned key fails over to the rest, and a paused one is skipped.
    failing.add(KEY_B);
    provider.seen.length = 0;
    expect((await send(GW_UP)).payload).toBe('{"from":"A"}');
    expect(provider.seen.map(keyOf)).toEqual([KEY_B, KEY_A]);
    failing.clear();
    await h.upstream.keys.setState(b, 'paused');
    provider.seen.length = 0;
    expect((await send(GW_UP)).payload).toBe('{"from":"A"}');
    expect(provider.seen.map(keyOf)).toEqual([KEY_A]);
  });

  it('moves the pointer only from the value a request started with', async () => {
    const provider = await fakeProvider(ok());
    const h = await harness();
    const a = await h.addKey('openai', KEY_A, provider.base);
    const b = await h.addKey('openai', KEY_B, provider.base);
    expect(await h.upstream.keys.setCurrent(b, { reason: 'failover', expected: null })).toEqual({ provider: 'openai', changed: true });
    // A request that began while A was still current must not move it back.
    expect(await h.upstream.keys.setCurrent(a, { reason: 'failover', expected: null })).toEqual({ provider: 'openai', changed: false });
    expect(await h.upstream.keys.currentKeyId('openai')).toBe(b);
    // A paused key is never made current by a failover.
    await h.upstream.keys.setState(a, 'paused');
    expect(await h.upstream.keys.setCurrent(a, { reason: 'failover', expected: b })).toEqual({ provider: 'openai', changed: false });
  });

  it('fails over on a connection failure and reports 502 when no key connects', async () => {
    const provider = await fakeProvider(ok());
    const dead = `http://127.0.0.1:${await closedPort()}/v1`;
    const h = await harness();
    await h.addKey('openai', KEY_A, dead);
    const lone = await h.app.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { authorization: `Bearer ${GW_UP}` },
    });
    expect(lone.statusCode).toBe(502);
    expect(JSON.parse(lone.payload).error.code).toBe('upstream_unreachable');

    await h.addKey('openai', KEY_B, provider.base);
    const recovered = await h.app.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { authorization: `Bearer ${GW_UP}` },
    });
    expect(recovered.statusCode).toBe(200);
    expect(provider.seen.map(keyOf)).toEqual([KEY_B]);
  });

  it('commits a 5xx without trying the next key', async () => {
    const provider = await fakeProvider((_seen, res) => {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('boom');
    });
    const h = await harness();
    await h.addKey('openai', KEY_A, provider.base);
    await h.addKey('openai', KEY_B, provider.base);
    const r = await h.app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${GW_UP}` } });
    expect(r.statusCode).toBe(500);
    expect(r.payload).toBe('boom');
    expect(provider.seen.map(keyOf)).toEqual([KEY_A]);
  });

  it('does not repeat a request on another key once the connection drops after sending it', async () => {
    const provider = await fakeProvider((_seen, res) => {
      res.socket?.destroy();
    });
    const h = await harness();
    await h.addKey('openai', KEY_A, provider.base);
    await h.addKey('openai', KEY_B, provider.base);
    const r = await h.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${GW_UP}`, 'content-type': 'application/json' },
      payload: '{"model":"gpt-x","messages":[]}',
    });
    expect(r.statusCode).toBe(502);
    expect(JSON.parse(r.payload).error.code).toBe('upstream_connection_lost');
    expect(provider.seen.map(keyOf)).toEqual([KEY_A]);
  });

  it('does not repeat a request whose answer cannot be parsed', async () => {
    let requests = 0;
    const server = net.createServer((socket) => {
      socket.once('data', () => {
        requests += 1;
        socket.end('HTTP/1.1 abc\r\n\r\n');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const h = await harness();
    await h.addKey('openai', KEY_A, base);
    await h.addKey('openai', KEY_B, base);
    const r = await h.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${GW_UP}`, 'content-type': 'application/json' },
      payload: '{"model":"gpt-x","messages":[]}',
    });
    expect(r.statusCode).toBe(502);
    expect(JSON.parse(r.payload).error.code).toBe('upstream_connection_lost');
    expect(requests).toBe(1);
  });

  it('answers 504 when the provider sends no headers in time', async () => {
    const provider = await fakeProvider(() => new Promise<void>(() => undefined));
    const h = await harness({ config: { headersTimeoutMs: 200 } });
    await h.addKey('openai', KEY_A, provider.base);
    const r = await h.app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${GW_UP}` } });
    expect(r.statusCode).toBe(504);
    expect(JSON.parse(r.payload).error.code).toBe('upstream_timeout');
  });

  it('refuses before forwarding: kill switch, provider engine switch, no usable key', async () => {
    const provider = await fakeProvider(ok());
    const killed = await harness({ settings: [['openai_api_disabled', '1']] });
    await killed.addKey('openai', KEY_A, provider.base);
    for (const [url, headers] of [
      ['/v1/files', {}],
      ['/v1/models', { authorization: `Bearer ${GW_UP}` }],
    ] as const) {
      const r = await killed.app.inject({ method: 'GET', url, headers });
      expect(r.statusCode).toBe(503);
      expect(JSON.parse(r.payload).error.code).toBe('api_disabled');
    }

    const engineOff = await harness({ settings: [['codex_engine_disabled', '1']] });
    await engineOff.addKey('openai', KEY_A, provider.base);
    const off = await engineOff.app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${GW_UP}` } });
    expect(off.statusCode).toBe(503);
    expect(JSON.parse(off.payload).error).toMatchObject({ code: 'api_disabled' });
    expect(JSON.parse(off.payload).error.message).toContain('OpenAI belongs to the Codex engine');

    const empty = await harness();
    const none = await empty.app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${GW_UP}` } });
    expect(none.statusCode).toBe(503);
    expect(JSON.parse(none.payload).error.code).toBe('upstream_unconfigured');

    const paused = await harness();
    const id = await paused.addKey('openai', KEY_A, provider.base);
    await paused.upstream.keys.setState(id, 'paused');
    const r = await paused.app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${GW_UP}` } });
    expect(JSON.parse(r.payload).error.code).toBe('upstream_unconfigured');
    expect(provider.seen).toHaveLength(0);
  });

  it('serves every other path through the catch-alls, 404 when emulated', async () => {
    const provider = await fakeProvider((seen, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(seen.method === 'HEAD' ? undefined : JSON.stringify({ method: seen.method, url: seen.url }));
    });
    const h = await harness();
    await h.addKey('openai', KEY_A, provider.base);

    const anonymous = await h.app.inject({ method: 'GET', url: '/v1/files' });
    expect(anonymous.statusCode).toBe(404);
    expect(JSON.parse(anonymous.payload).error.code).toBe('not_found');
    // An edge proxy that copies a missing Authorization sends it empty.
    for (const headers of [{ authorization: '' }, { authorization: '  ', 'x-api-key': '' }]) {
      const blank = await h.app.inject({ method: 'GET', url: '/v1/files', headers });
      expect(blank.statusCode).toBe(404);
    }
    const badKey = await h.app.inject({ method: 'GET', url: '/v1/files', headers: { authorization: 'Bearer sk-nope' } });
    expect(badKey.statusCode).toBe(401);
    const emulatedKey = await h.app.inject({ method: 'GET', url: '/v1/files', headers: { authorization: `Bearer ${GW}` } });
    expect(emulatedKey.statusCode).toBe(404);
    expect(provider.seen).toHaveLength(0);

    // Stainless SDKs name a JSON content type on bodyless requests.
    const list = await h.app.inject({
      method: 'GET',
      url: '/v1/files?purpose=batch',
      headers: { authorization: `Bearer ${GW_UP}`, 'content-type': 'application/json' },
    });
    expect(list.statusCode).toBe(200);
    expect(JSON.parse(list.payload)).toEqual({ method: 'GET', url: '/v1/files?purpose=batch' });

    const boundary = 'fleetboundary';
    const binary = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const multipart = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-1\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\nContent-Type: audio/wav\r\n\r\n`),
      binary,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const upload = await h.app.inject({
      method: 'POST',
      url: '/v1/audio/transcriptions',
      headers: { authorization: `Bearer ${GW_UP}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: multipart,
    });
    expect(upload.statusCode).toBe(200);
    const sent = provider.seen.at(-1)!;
    expect(sent.headers['content-type']).toBe(`multipart/form-data; boundary=${boundary}`);
    expect(sent.body.equals(multipart)).toBe(true);

    for (const method of ['HEAD', 'DELETE', 'PUT', 'PATCH'] as const) {
      const r = await h.app.inject({ method, url: '/v1/files/file-1', headers: { authorization: `Bearer ${GW_UP}` } });
      expect(r.statusCode).toBe(200);
      expect(provider.seen.at(-1)).toMatchObject({ method, url: '/v1/files/file-1' });
    }

    // Over a real socket: inject() would resolve the dot segments itself.
    const forwarded = provider.seen.length;
    const address = new URL(await h.app.listen({ host: '127.0.0.1', port: 0 }));
    for (const path of [
      '/v1/files/%2e%2e/admin',
      '/v1/files/../admin',
      '/v1/files/%2E/x',
      '/v1/files/..%2fadmin',
      '/v1/files/%5c..%5cadmin',
      '/v1/files/%2F%2Fevil.example',
      '/v1/files/%zz',
    ]) {
      const status = await new Promise<number>((resolve, reject) => {
        http
          .request({ host: address.hostname, port: address.port, path, headers: { authorization: `Bearer ${GW_UP}` } }, (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          })
          .on('error', reject)
          .end();
      });
      expect(status, path).toBe(400);
    }
    expect(provider.seen).toHaveLength(forwarded);
    // Other percent-encoding passes through verbatim.
    const encoded = await h.app.inject({ method: 'GET', url: '/v1/files/file%2D1%20x', headers: { authorization: `Bearer ${GW_UP}` } });
    expect(encoded.statusCode).toBe(200);
    expect(provider.seen.at(-1)?.url).toBe('/v1/files/file%2D1%20x');

    const strict = await harness({ settings: [['api_surface_source_openai', 'upstream']] });
    const unauthenticated = await strict.app.inject({ method: 'GET', url: '/v1/files' });
    expect(unauthenticated.statusCode).toBe(401);
  });

  it('streams uploads above the replay buffer once and caps them', async () => {
    const provider = await fakeProvider((seen, res) => {
      if (keyOf(seen) === KEY_A) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"error":"a"}');
        return;
      }
      ok()(seen, res);
    });
    const h = await harness({ config: { replayBytes: 1024, maxUploadBytes: 4096 } });
    await h.addKey('openai', KEY_A, provider.base);
    await h.addKey('openai', KEY_B, provider.base);
    const post = (size: number) =>
      h.app.inject({
        method: 'POST',
        url: '/v1/files',
        headers: { authorization: `Bearer ${GW_UP}`, 'content-type': 'application/octet-stream' },
        payload: Buffer.alloc(size, 7),
      });

    const streamed = await post(2048);
    expect(streamed.statusCode).toBe(401);
    expect(streamed.payload).toBe('{"error":"a"}');
    expect(provider.seen).toHaveLength(1);
    expect(provider.seen[0]!.body.length).toBe(2048);

    const tooLarge = await post(8192);
    expect(tooLarge.statusCode).toBe(413);
    expect(JSON.parse(tooLarge.payload).error.code).toBe('payload_too_large');
  });

  it('streams server-sent events as they arrive and cuts the stream when the gateway key is revoked', async () => {
    let release!: () => void;
    const provider = await fakeProvider(async (_seen, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: 1\n\n');
      await new Promise<void>((resolve) => (release = resolve));
      res.write('data: 2\n\n');
      res.end('data: [DONE]\n\n');
    });
    const h = await harness();
    await h.addKey('openai', KEY_A, provider.base);
    const address = await h.app.listen({ host: '127.0.0.1', port: 0 });
    const open = () =>
      request(`${address}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${GW_UP}`, 'content-type': 'application/json' },
        body: '{"stream":true}',
      });

    const live = await open();
    expect(live.statusCode).toBe(200);
    expect(live.headers['content-type']).toBe('text/event-stream');
    const chunks = live.body[Symbol.asyncIterator]();
    expect(Buffer.from((await chunks.next()).value).toString()).toBe('data: 1\n\n');
    release();
    let rest = '';
    for (let next = await chunks.next(); !next.done; next = await chunks.next()) rest += Buffer.from(next.value).toString();
    expect(rest).toBe('data: 2\n\ndata: [DONE]\n\n');

    const revoked = await open();
    const cut = revoked.body[Symbol.asyncIterator]();
    expect(Buffer.from((await cut.next()).value).toString()).toBe('data: 1\n\n');
    await h.gatewayKeys.setActive(2, false, 'codex');
    release();
    let after = '';
    await expect(
      (async () => {
        for (let next = await cut.next(); !next.done; next = await cut.next()) after += Buffer.from(next.value).toString();
      })(),
    ).rejects.toThrow();
    expect(after).not.toContain('data: 2');
  });

  it('forwards the Anthropic wire with x-api-key and a default anthropic-version', async () => {
    const provider = await fakeProvider((_seen, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'request-id': 'req_ant_up', 'anthropic-ratelimit-tokens-remaining': '5' });
      res.end('{"type":"message"}');
    });
    const h = await harness();
    await h.addKey('anthropic', 'sk-ant-api03-CCCCCCCCCCCCCCCCCCCCCCCC', provider.base);
    const r = await h.app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages',
      headers: { 'x-api-key': GW_ANT, 'content-type': 'application/json', 'anthropic-beta': 'files-api-2025-04-14' },
      payload: '{"model":"claude-x","max_tokens":1,"messages":[]}',
    });
    expect(r.statusCode).toBe(200);
    expect(r.payload).toBe('{"type":"message"}');
    expect(r.headers['request-id']).toBe('req_ant_up');
    expect(r.headers['anthropic-ratelimit-tokens-remaining']).toBe('5');
    const seen = provider.seen[0]!;
    expect(seen.url).toBe('/v1/messages');
    expect(seen.headers['x-api-key']).toBe('sk-ant-api03-CCCCCCCCCCCCCCCCCCCCCCCC');
    expect(seen.headers['anthropic-version']).toBe('2023-06-01');
    expect(seen.headers['anthropic-beta']).toBe('files-api-2025-04-14');
    expect(seen.headers.authorization).toBeUndefined();

    const files = await h.app.inject({ method: 'GET', url: '/anthropic/v1/files', headers: { 'x-api-key': GW_ANT } });
    expect(files.statusCode).toBe(200);
    expect(provider.seen.at(-1)?.url).toBe('/v1/files');
  });

  it('passes the web_search server tool, its result blocks and SSE events through unchanged', async () => {
    // Shapes from the Messages API web search reference; spacing kept odd on purpose.
    const answer = JSON.stringify({
      id: 'msg_up', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', stop_sequence: null,
      content: [
        { type: 'server_tool_use', id: 'srvtoolu_01WYG3ziw53XMcoyKL4XcZmE', name: 'web_search', input: { query: 'claude shannon birth date' } },
        { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_01WYG3ziw53XMcoyKL4XcZmE', content: [
          { type: 'web_search_result', url: 'https://en.wikipedia.org/wiki/Claude_Shannon', title: 'Claude Shannon - Wikipedia', encrypted_content: 'EqgfCioIARgBIiQ3YTAwMjY1Mi1m', page_age: 'April 30, 2025' },
        ] },
        { type: 'text', text: 'Claude Shannon was born on April 30, 1916.', citations: [
          { type: 'web_search_result_location', url: 'https://en.wikipedia.org/wiki/Claude_Shannon', title: 'Claude Shannon - Wikipedia', encrypted_index: 'Eo8BCioIAhgBIiQy', cited_text: 'Claude Elwood Shannon (April 30, 1916 – February 24, 2001)' },
        ] },
      ],
      usage: { input_tokens: 6039, output_tokens: 931, server_tool_use: { web_search_requests: 1 } },
    }).replace('"usage":', '"usage" :  ');
    const sse = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_up","type":"message","role":"assistant","content":[],"usage":{"input_tokens":5,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","id":"srvtoolu_xyz789","name":"web_search","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"query\\":\\"quantum\\"}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"web_search_tool_result","tool_use_id":"srvtoolu_xyz789","content":{"type":"web_search_tool_result_error","error_code":"max_uses_exceeded"}}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":9,"server_tool_use":{"web_search_requests":1}}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    const provider = await fakeProvider((seen, res) => {
      const streaming = JSON.parse(seen.body.toString()).stream === true;
      res.writeHead(200, { 'content-type': streaming ? 'text/event-stream' : 'application/json' });
      res.end(streaming ? sse : answer);
    });
    const h = await harness();
    await h.addKey('anthropic', 'sk-ant-api03-CCCCCCCCCCCCCCCCCCCCCCCC', provider.base);
    const tools = '[{"type":"web_search_20260209","name":"web_search","max_uses":5,"user_location":{"type":"approximate","country":"DE"},"allowed_callers":["code_execution_20260120"]}, {"name":"get_weather","input_schema":{"type":"object"}}]';
    const body = (stream: boolean) =>
      `{"model":"claude-opus-5-5","max_tokens":1024,"stream":${stream},"tools":  ${tools},"tool_choice":{"type":"auto"},"messages":[{"role":"user","content":"When was Claude Shannon born?"}]}`;

    const json = await h.app.inject({ method: 'POST', url: '/anthropic/v1/messages', headers: { 'x-api-key': GW_ANT, 'content-type': 'application/json' }, payload: body(false) });
    expect(json.statusCode, json.payload).toBe(200);
    expect(json.payload).toBe(answer);
    expect(json.headers['x-gateway-source']).toBeUndefined();

    const address = await h.app.listen({ host: '127.0.0.1', port: 0 });
    const streamed = await request(`${address}/anthropic/v1/messages`, {
      method: 'POST', headers: { 'x-api-key': GW_ANT, 'content-type': 'application/json' }, body: body(true),
    });
    expect(streamed.statusCode).toBe(200);
    expect(streamed.headers['content-type']).toBe('text/event-stream');
    expect(await streamed.body.text()).toBe(sse);
    expect(provider.seen.map((seen) => seen.body.toString())).toEqual([body(false), body(true)]);
  });

  it('forwards a deprecated model id to the provider unrewritten (the upgrade map applies to emulated only)', async () => {
    const provider = await fakeProvider((_seen, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    const h = await harness();
    await h.addKey('openai', KEY_A, provider.base);
    await h.addKey('anthropic', 'sk-ant-api03-CCCCCCCCCCCCCCCCCCCCCCCC', provider.base);
    const openai = '{"model":"gpt-5.6-terra","messages":[]}';
    const claude = '{"model":"claude-opus-4-5-20251101","max_tokens":1,"messages":[]}';
    await h.app.inject({ method: 'POST', url: '/v1/chat/completions', headers: { authorization: `Bearer ${GW_UP}`, 'content-type': 'application/json' }, payload: openai });
    await h.app.inject({ method: 'POST', url: '/anthropic/v1/messages', headers: { 'x-api-key': GW_ANT, 'content-type': 'application/json' }, payload: claude });
    expect(provider.seen.map((s) => s.body.toString())).toEqual([openai, claude]);
  });

  it('forwards the Grok and Kimi surfaces to xAI and Moonshot with their own keys', async () => {
    const provider = await fakeProvider(ok());
    const h = await harness();
    await h.addKey('xai', 'xai-DDDDDDDDDDDDDDDDDDDDDDDDDDDD', provider.base);
    await h.addKey('moonshot', 'sk-EEEEEEEEEEEEEEEEEEEEEEEEEEEE', provider.base);
    for (const [url, key, provider_key] of [
      ['/grok/v1/chat/completions', GW_GROK, 'xai-DDDDDDDDDDDDDDDDDDDDDDDDDDDD'],
      ['/kimi/v1/chat/completions', GW_KIMI, 'sk-EEEEEEEEEEEEEEEEEEEEEEEEEEEE'],
    ] as const) {
      const r = await h.app.inject({
        method: 'POST',
        url,
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        payload: '{"model":"m","stream":true}',
      });
      expect(r.statusCode).toBe(200);
      expect(provider.seen.at(-1)).toMatchObject({ url: '/v1/chat/completions' });
      expect(keyOf(provider.seen.at(-1)!)).toBe(provider_key);
    }
  });

  it('lists what Moonshot lists on /kimi/v1/models, never the subscription catalog (K3.2 Flash)', async () => {
    const list = '{"object":"list","data":[{"id":"kimi-k3.1-pro","object":"model"}]}';
    const provider = await fakeProvider((_seen, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(list);
    });
    const h = await harness();
    await h.addKey('moonshot', 'sk-EEEEEEEEEEEEEEEEEEEEEEEEEEEE', provider.base);
    const r = await h.app.inject({ method: 'GET', url: '/kimi/v1/models', headers: { authorization: `Bearer ${GW_KIMI}` } });
    expect(r.statusCode).toBe(200);
    expect(r.payload).toBe(list);
  });
});

describe('monthly credit on provider keys', () => {
  const ANT_A = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA';
  const ANT_B = 'sk-ant-api03-BBBBBBBBBBBBBBBBBBBBBBBB';
  const REFUSAL = '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}';
  const creditKey = (h: Harness, provider: ProviderId, key: string, base: string, day: number) =>
    h.upstream.keys.create({ provider, label: 'credit', key, base_url: base, credit_cents: 20_000, credit_reset_day: day }).then((row) => row.id);
  const creditOf = async (h: Harness, id: number) => (await h.upstream.keys.list()).find((row) => row.id === id)!.credit!;
  const sendAnthropic = (h: Harness) =>
    h.app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages',
      headers: { 'x-api-key': GW_ANT, 'content-type': 'application/json' },
      payload: '{"model":"claude-sonnet-4-5","max_tokens":1,"messages":[]}',
    });

  it('meters a JSON answer of a credit key and leaves the bytes unchanged', async () => {
    const answer =
      '{"type":"message","model":"claude-sonnet-4-5-20250929","usage":{"input_tokens":1000,"cache_read_input_tokens":2000,"cache_creation_input_tokens":0,"output_tokens":500}}';
    const provider = await fakeProvider(ok(answer));
    const h = await harness();
    const id = await creditKey(h, 'anthropic', ANT_A, provider.base, 12);
    const r = await sendAnthropic(h);
    expect(r.payload).toBe(answer);
    // 1000 × $3 + 2000 × $0.30 + 500 × $15 per MTok = 11,100 micro-USD.
    await vi.waitFor(async () => expect((await creditOf(h, id)).spentMicros).toBe(11_100));
    expect((await creditOf(h, id)).unpricedModel).toBeNull();
  });

  it('meters a gzip-compressed SSE stream from its final usage chunk', async () => {
    const events = [
      'data: {"id":"c1","model":"gpt-4o-2024-08-06","choices":[{"delta":{"content":"hi"}}],"usage":null}\n\n',
      'data: {"id":"c1","model":"gpt-4o-2024-08-06","choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":100,"prompt_tokens_details":{"cached_tokens":200}}}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    const compressed = zlib.gzipSync(Buffer.from(events));
    const provider = await fakeProvider((_seen, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' });
      res.write(compressed.subarray(0, 20));
      res.end(compressed.subarray(20));
    });
    const h = await harness();
    const id = await creditKey(h, 'openai', KEY_A, provider.base, 1);
    const r = await h.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${GW_UP}`, 'content-type': 'application/json', 'accept-encoding': 'gzip' },
      payload: '{"model":"gpt-4o","stream":true,"stream_options":{"include_usage":true}}',
    });
    expect(r.statusCode).toBe(200);
    expect(r.rawPayload.equals(compressed)).toBe(true);
    // 800 × $2.50 + 200 × $1.25 + 100 × $10 per MTok = 3,250 micro-USD.
    await vi.waitFor(async () => expect((await creditOf(h, id)).spentMicros).toBe(3_250));
  });

  it('prices an unknown model at the provider maximum and counts unreadable answers', async () => {
    let body = '{"model":"gpt-99-hyper","usage":{"prompt_tokens":1000,"completion_tokens":0}}';
    const provider = await fakeProvider((seen, res) => ok(body)(seen, res));
    const h = await harness();
    const id = await creditKey(h, 'openai', KEY_A, provider.base, 1);
    const send = () =>
      h.app.inject({ method: 'POST', url: '/v1/responses', headers: { authorization: `Bearer ${GW_UP}`, 'content-type': 'application/json' }, payload: '{}' });
    await send();
    await vi.waitFor(async () => expect((await creditOf(h, id)).unpricedModel).toBe('gpt-99-hyper'));
    // Never 0: the most expensive OpenAI input rate in the table ($40 per MTok, gpt-6.2-cyber).
    expect((await creditOf(h, id)).spentMicros).toBe(40_000);
    body = '{"ok":true}';
    await send();
    await vi.waitFor(async () => expect((await creditOf(h, id)).unmetered).toBe(1));
  });

  it('tries the key with credit left first and keeps the pointer for keys without a credit', async () => {
    const provider = await fakeProvider((seen, res) => ok(`{"from":"${keyOf(seen)?.slice(8, 9)}"}`)(seen, res));
    const h = await harness();
    const plain = await h.addKey('openai', KEY_A, provider.base);
    await h.upstream.keys.setCurrent(plain, { reason: 'admin' });
    const credit = await creditKey(h, 'openai', KEY_B, provider.base, 1);
    const r = await h.app.inject({ method: 'POST', url: '/v1/responses', headers: { authorization: `Bearer ${GW_UP}`, 'content-type': 'application/json' }, payload: '{}' });
    expect(r.payload).toBe('{"from":"B"}');
    expect(provider.seen.map(keyOf)).toEqual([KEY_B]);
    expect(await h.upstream.keys.currentKeyId('openai')).toBe(plain);
    // Used up by the estimate: the key without a credit goes first, the used-up one stays a fallback.
    await h.upstream.keys.setCreditSpent(credit, { remaining_cents: 0 });
    provider.seen.length = 0;
    const next = await h.app.inject({ method: 'POST', url: '/v1/responses', headers: { authorization: `Bearer ${GW_UP}`, 'content-type': 'application/json' }, payload: '{}' });
    expect(next.payload).toBe('{"from":"A"}');
  });

  it("fails over on Anthropic's used-up credit refusal and passes it through unchanged from the last key", async () => {
    const refusing = new Set([ANT_A]);
    const provider = await fakeProvider((seen, res) => {
      if (refusing.has(keyOf(seen) ?? '')) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(REFUSAL);
        return;
      }
      ok('{"type":"message","model":"claude-sonnet-4-5","usage":{"input_tokens":1,"output_tokens":1}}')(seen, res);
    });
    const h = await harness();
    // A resets before B on any day of the year: the next two reset days from today (1-28).
    const dayA = (new Date().getUTCDate() % 28) + 1;
    const a = await creditKey(h, 'anthropic', ANT_A, provider.base, dayA);
    const b = await creditKey(h, 'anthropic', ANT_B, provider.base, (dayA % 28) + 1);
    const r = await sendAnthropic(h);
    expect(r.statusCode).toBe(200);
    expect(provider.seen.map(keyOf)).toEqual([ANT_A, ANT_B]);
    await vi.waitFor(async () => expect((await creditOf(h, a)).exhausted).toBe(true));
    const row = (await h.upstream.keys.list()).find((key) => key.id === a)!;
    expect(row.lastErrorReason).toBe('credit_exhausted (HTTP 400)');
    expect(JSON.stringify(row)).not.toContain('credit balance');

    // Both refuse: the last refusal reaches the client byte for byte.
    refusing.add(ANT_B);
    const last = await sendAnthropic(h);
    expect(last.statusCode).toBe(400);
    expect(last.payload).toBe(REFUSAL);
    await vi.waitFor(async () => expect((await creditOf(h, b)).exhausted).toBe(true));
  });

  it('starts with the preferred key and falls back to the normal order once its credit is refused', async () => {
    const refusing = new Set<string>();
    const provider = await fakeProvider((seen, res) => {
      if (refusing.has(keyOf(seen) ?? '')) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(REFUSAL);
        return;
      }
      ok('{"type":"message","model":"claude-sonnet-4-5","usage":{"input_tokens":1,"output_tokens":1}}')(seen, res);
    });
    const h = await harness();
    const dayA = (new Date().getUTCDate() % 28) + 1;
    await creditKey(h, 'anthropic', ANT_A, provider.base, dayA);
    const b = await creditKey(h, 'anthropic', ANT_B, provider.base, (dayA % 28) + 1);
    // B resets later, so it would go second; preferred, it goes first.
    await h.upstream.keys.setPreferred('anthropic', b);
    expect((await sendAnthropic(h)).statusCode).toBe(200);
    expect(provider.seen.map(keyOf)).toEqual([ANT_B]);

    // B's credit runs out: this request fails over to A, and the next starts with A.
    refusing.add(ANT_B);
    provider.seen.length = 0;
    expect((await sendAnthropic(h)).statusCode).toBe(200);
    expect(provider.seen.map(keyOf)).toEqual([ANT_B, ANT_A]);
    await vi.waitFor(async () => expect((await creditOf(h, b)).exhausted).toBe(true));
    provider.seen.length = 0;
    expect((await sendAnthropic(h)).statusCode).toBe(200);
    expect(provider.seen.map(keyOf)).toEqual([ANT_A]);
    // The choice stays for after the renewal.
    expect(await h.upstream.keys.preferredKeyId('anthropic')).toBe(b);
  });

  const auditOf = (h: Harness, type: string) =>
    h.fake.inserts
      .filter((insert) => insert.table === adminEvents)
      .flatMap((insert) => (Array.isArray(insert.values) ? insert.values : [insert.values]))
      .filter((row) => row.type === type)
      .map((row) => row.payload as Record<string, unknown>);

  it('keeps the estimate at the first refusal of a cycle and audits it', async () => {
    let refusing = false;
    const provider = await fakeProvider((seen, res) => {
      if (refusing) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(REFUSAL);
        return;
      }
      ok('{"type":"message","model":"claude-sonnet-4-5","usage":{"input_tokens":1000,"output_tokens":0}}')(seen, res);
    });
    const h = await harness();
    const id = await creditKey(h, 'anthropic', ANT_A, provider.base, 1);
    await sendAnthropic(h);
    await vi.waitFor(async () => expect((await creditOf(h, id)).spentMicros).toBe(3_000));
    refusing = true;
    await sendAnthropic(h);
    await vi.waitFor(async () => expect((await creditOf(h, id)).refusedSpentMicros).toBe(3_000));
    // Created mid-cycle: the estimate is not a measure of its error.
    expect((await creditOf(h, id)).fullyMetered).toBe(false);
    await flushProviderKeyTelemetry(h.owner);
    const stored = h.state.snapshot().table('providerApiKeys').get(id)!;
    expect(stored.creditRefusedSpentMicros).toBe(3_000);
    const [event] = auditOf(h, 'provider_key.credit_refused');
    expect(event).toMatchObject({ key_id: id, provider: 'anthropic', credit_cents: 20_000, estimated_spent_micros: 3_000, fully_metered: false });
    // A second refusal in the same cycle keeps the first estimate and is not audited again.
    await sendAnthropic(h);
    await flushProviderKeyTelemetry(h.owner);
    expect(auditOf(h, 'provider_key.credit_refused')).toHaveLength(1);
  });

  it('records a renewal when a refused key answers again and learns the reset day', async () => {
    let refusing = true;
    const provider = await fakeProvider((seen, res) => {
      if (refusing) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(REFUSAL);
        return;
      }
      ok('{"type":"message","model":"claude-sonnet-4-5","usage":{"input_tokens":1,"output_tokens":1}}')(seen, res);
    });
    const h = await harness();
    const otherDay = (new Date().getUTCDate() % 28) + 1;
    const id = await creditKey(h, 'anthropic', ANT_A, provider.base, otherDay);
    expect((await sendAnthropic(h)).statusCode).toBe(400);
    await vi.waitFor(async () => expect((await creditOf(h, id)).exhaustedAt).not.toBeNull());
    refusing = false;
    expect((await sendAnthropic(h)).statusCode).toBe(200);
    await vi.waitFor(async () => expect((await creditOf(h, id)).renewedAt).not.toBeNull());
    const credit = await creditOf(h, id);
    expect(credit).toMatchObject({ exhausted: false, exhaustedAt: null, refusedSpentMicros: null, resetDay: new Date().getUTCDate(), fullyMetered: true });
    expect(auditOf(h, 'provider_key.credit_renewed')[0]).toMatchObject({ key_id: id, source: 'traffic', previous_reset_day: otherDay, reset_day: new Date().getUTCDate() });
  });

  it('probes a refused credit with a one-token request until it works again', async () => {
    let refusing = true;
    const provider = await fakeProvider((seen, res) => {
      if (refusing) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(REFUSAL);
        return;
      }
      ok('{"type":"message","model":"claude-haiku-5-5","usage":{"input_tokens":8,"output_tokens":1}}')(seen, res);
    });
    const h = await harness();
    const id = await creditKey(h, 'anthropic', ANT_A, provider.base, 1);
    expect(creditProbeObligations(h.state.snapshot(), Date.now())).toEqual([]);
    await sendAnthropic(h);
    await vi.waitFor(async () => expect((await creditOf(h, id)).exhaustedAt).not.toBeNull());
    await flushProviderKeyTelemetry(h.owner);
    const [obligation] = creditProbeObligations(h.state.snapshot(), Date.now());
    expect(obligation).toMatchObject({ key: `credit-probe:${id}` });
    expect(obligation!.dueAt).toBeGreaterThan(Date.now());

    const runner = createCreditProbeRunner(h.db, testKeyring(), { GATEWAY_UPSTREAM_PRIVATE_HOSTS: '127.0.0.1' } as never, {});
    cleanups.push(() => runner.close());
    provider.seen.length = 0;
    expect(await runner.run(obligation!)).toEqual({ retryAfterMs: 30 * 60_000 });
    expect(provider.seen).toHaveLength(1);
    expect(provider.seen[0]!.url).toBe('/v1/messages');
    expect(JSON.parse(provider.seen[0]!.body.toString())).toEqual({ model: CREDIT_PROBE_MODELS.anthropic, max_tokens: 1, messages: [{ role: 'user', content: '.' }] });
    expect((await creditOf(h, id)).exhausted).toBe(true);

    refusing = false;
    expect(await runner.run(obligation!)).toBeUndefined();
    expect(await creditOf(h, id)).toMatchObject({ exhausted: false, resetDay: new Date().getUTCDate() });
    expect(auditOf(h, 'provider_key.credit_renewed')[0]).toMatchObject({ key_id: id, source: 'probe' });
    expect(creditProbeObligations(h.state.snapshot(), Date.now())).toEqual([]);
  });

  it('commits any other Anthropic 400 without failover', async () => {
    const provider = await fakeProvider((_seen, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end('{"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: field required"}}');
    });
    const h = await harness();
    await h.addKey('anthropic', ANT_A, provider.base);
    await h.addKey('anthropic', ANT_B, provider.base);
    const r = await sendAnthropic(h);
    expect(r.statusCode).toBe(400);
    expect(r.payload).toContain('max_tokens: field required');
    expect(provider.seen).toHaveLength(1);
  });
});

/**
 * "Provider API key, then subscription": a route with source `upstream` and
 * fallback `emulated`. Real routes, key resolvers, owner state and owner
 * response boundary, real undici forward against a local fake provider; the
 * emulated leg runs the real adapters against a stubbed runner (`fetch`).
 *
 * The fallback answers only when the forward provably sent nothing a provider
 * acted on, and only when the emulated route would take the request; every
 * other outcome is the provider's (or the forward's) answer, unchanged.
 */
import http from 'node:http';
import { type AddressInfo } from 'node:net';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { requestIdPlugin } from '../../../src/http/plugins/request-id.js';
import { installOwnerResponseBoundary } from '../../../src/http/plugins/owner-response.js';
import { withOwnerRequestScope } from '../../../src/control-plane/state/runtime.js';
import { registerOpenAiCompatRoutes } from '../../../src/routes/v1/index.js';
import { registerAnthropicCompatRoutes } from '../../../src/routes/anthropic-v1/index.js';
import { registerGrokCompatRoutes } from '../../../src/routes/grok-v1/index.js';
import { OpenAiKeyService } from '../../../src/services/openai-keys.js';
import { createGatewayBackends, type GatewayWiring } from '../../../src/services/gateway-backends.js';
import { createSurfaceRouting } from '../../../src/services/api-surfaces.js';
import { createGatewayUpstream, type GatewayUpstream } from '../../../src/services/gateway-upstream/index.js';
import { upstreamConfigFromEnv, type UpstreamConfig } from '../../../src/services/gateway-upstream/client.js';
import type { ProviderId } from '../../../src/services/gateway-upstream/providers.js';
import { OPENAI_DEFAULT_MODEL } from '../../../src/services/openai-models.js';
import { CLAUDE_DEFAULT_MODEL } from '../../../src/services/claude-models.js';
import { sha256 } from '../../../src/security/hash.js';
import type { Engine } from '../../../src/util/engine.js';
import { memoryOwner, type MemoryOwner } from '../../helpers/memory-owner.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { runnerWebSearchFixture } from '../../helpers/web-search-fixtures.js';

const GW = `sk-cdx-${'1'.repeat(64)}`; // unpinned: follows the surface defaults
const GW_UPF = `sk-cdx-${'2'.repeat(64)}`; // pinned upstream, fallback emulated
const GW_UP = `sk-cdx-${'3'.repeat(64)}`; // pinned upstream, no fallback
const GW_EMU = `sk-cdx-${'4'.repeat(64)}`; // pinned emulated
const ANT_UPF = `sk-ant-${'5'.repeat(64)}`; // Anthropic namespace, pinned upstream + fallback
const GROK_UPF = `sk-cgx-${'6'.repeat(64)}`; // Grok namespace, pinned upstream + fallback
const XAI_KEY = 'xai-DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD';
const KEY_A = 'sk-proj-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const KEY_B = 'sk-proj-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const ANT_KEY = 'sk-ant-api03-CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';

function gatewayKey(id: number, key: string, engine: string, source: string | null, fallback: string | null) {
  return {
    id,
    name: `key-${id}`,
    keyPrefix: `${key.slice(0, 16)}...`,
    keyHash: sha256(key),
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
    fallback,
  };
}

const GATEWAY_KEYS = [
  gatewayKey(1, GW, 'codex', null, null),
  gatewayKey(2, GW_UPF, 'codex', 'upstream', 'emulated'),
  gatewayKey(3, GW_UP, 'codex', 'upstream', null),
  gatewayKey(4, GW_EMU, 'codex', 'emulated', null),
  gatewayKey(5, ANT_UPF, 'claude', 'upstream', 'emulated'),
  gatewayKey(6, GROK_UPF, 'grok', 'upstream', 'emulated'),
];

const SNAPSHOTS: Record<Engine, Record<string, unknown>> = {
  codex: { tokens: { access_token: 'codex-access' } },
  claude: { claudeAiOauth: { accessToken: 'claude-access' } },
  grok: { grok_auth: { selected: { key: 'grok-access' } } },
  kimi: { kimi_code: { access_token: 'kimi-access', refresh_token: '', expires_at: 2000000000 }, device_id: 'd' },
};
const RUNNER_RESULTS: Record<Engine, Record<string, unknown>> = {
  codex: { status: 'ok', output: 'from codex' },
  claude: { status: 'ok', output: 'from claude', input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  grok: { status: 'ok', output: 'from grok', finish_reason: 'stop', native_stop_reason: 'end_turn', usage_known: false },
  kimi: { status: 'ok', output: 'from kimi' },
};

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllGlobals();
});

async function fakeProvider(handler: (seen: Seen, res: http.ServerResponse) => void | Promise<void>) {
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
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { base: `http://127.0.0.1:${port}/v1`, seen };
}

async function closedPort(): Promise<number> {
  const server = http.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const status = (code: number, body: string, headers: Record<string, string> = {}) => (_seen: Seen, res: http.ServerResponse) => {
  res.writeHead(code, { 'content-type': 'application/json', ...headers });
  res.end(body);
};

interface Harness extends MemoryOwner {
  app: FastifyInstance;
  upstream: GatewayUpstream;
  gatewayKeys: OpenAiKeyService;
  runner: ReturnType<typeof vi.fn>;
  dispatched(): Record<string, unknown>;
  addKey(provider: ProviderId, key: string, baseUrl: string): Promise<number>;
}

async function harness(
  options: { settings?: Array<[string, string]>; config?: Partial<UpstreamConfig>; snapshots?: Partial<Record<Engine, unknown>> } = {},
): Promise<Harness> {
  const owner = memoryOwner({
    openaiApiKeys: GATEWAY_KEYS,
    versions: (options.settings ?? []).map(([name, version]) => ({ name, version, updatedAt: '2026-01-01T00:00:00Z' })),
  });
  cleanups.push(() => owner.close());
  const runner = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { engine: Engine; web_search?: unknown };
    // A web search turn answers with the recorded Claude CLI run.
    return new Response(JSON.stringify(body.web_search ? runnerWebSearchFixture('max-uses') : RUNNER_RESULTS[body.engine]));
  });
  vi.stubGlobal('fetch', runner);
  const keyring = testKeyring();
  const env = { AUTH_RUNNER_URL: 'http://runner/verify', AUTH_RUNNER_SHARED_SECRET: 'secret', AUTH_RUNNER_EXEC_TIMEOUT: 600 } as never;
  const ctx = { db: owner.db, env, keyring };
  const config = { ...upstreamConfigFromEnv({ GATEWAY_UPSTREAM_PRIVATE_HOSTS: '127.0.0.1' } as never), ...options.config };
  const upstream = createGatewayUpstream(ctx, { config });
  cleanups.push(() => upstream.close());
  const overrides = Object.fromEntries(
    (['codex', 'claude', 'grok', 'kimi'] as const).map((engine) => [engine, {
      authSnapshot: async () => (options.snapshots && engine in options.snapshots ? options.snapshots[engine] : SNAPSHOTS[engine]),
      onExecSuccess: () => undefined,
    }]),
  );
  const gateway: GatewayWiring = { backends: createGatewayBackends(ctx, undefined, overrides), routing: createSurfaceRouting(owner.db), upstream };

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
  await app.ready();
  cleanups.push(() => app.close());
  return {
    ...owner,
    app,
    upstream,
    runner,
    gatewayKeys: new OpenAiKeyService({ db: owner.db, keyring }),
    dispatched: () => JSON.parse(String(runner.mock.calls.at(-1)?.[1]?.body)) as Record<string, unknown>,
    async addKey(provider, key, baseUrl) {
      return (await upstream.keys.create({ provider, label: `${provider} key`, key, base_url: baseUrl })).id;
    },
  };
}

const chat = (h: Harness, key: string, payload: Record<string, unknown> = { model: OPENAI_DEFAULT_MODEL, messages: [{ role: 'user', content: 'hi' }] }) =>
  h.app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    payload: JSON.stringify(payload),
  });

const messages = (h: Harness, key: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = { 'anthropic-version': '2023-06-01' }) =>
  h.app.inject({
    method: 'POST',
    url: '/anthropic/v1/messages',
    headers: { 'x-api-key': key, 'content-type': 'application/json', ...headers },
    payload: JSON.stringify({ model: CLAUDE_DEFAULT_MODEL, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }], ...extra }),
  });

function expectFallback(reply: { headers: Record<string, unknown> }, reason: string) {
  expect(reply.headers['x-gateway-source']).toBe('emulated');
  expect(reply.headers['x-gateway-fallback']).toBe(reason);
}

function expectNoGatewayHeaders(reply: { headers: Record<string, unknown> }) {
  expect(reply.headers['x-gateway-source']).toBeUndefined();
  expect(reply.headers['x-gateway-fallback']).toBeUndefined();
}

describe('upstream source with the emulated fallback', () => {
  it('falls back when no provider key is configured, on /v1 and /anthropic/v1', async () => {
    const h = await harness();
    const reply = await chat(h, GW_UPF);
    expect(reply.statusCode, reply.body).toBe(200);
    expectFallback(reply, 'upstream_unconfigured');
    expect(reply.json().choices[0].message.content).toBe('from codex');
    expect(h.dispatched()).toMatchObject({ engine: 'codex', auth_json: SNAPSHOTS.codex });

    const anthropic = await messages(h, ANT_UPF);
    expect(anthropic.statusCode, anthropic.body).toBe(200);
    expectFallback(anthropic, 'upstream_unconfigured');
    expect(anthropic.json()).toMatchObject({ type: 'message', model: CLAUDE_DEFAULT_MODEL });
    expect(h.dispatched()).toMatchObject({ engine: 'claude' });
  });

  it('falls back after every key refused (429), then without asking cooling keys', async () => {
    const provider = await fakeProvider(status(429, '{"error":{"type":"rate_limit"}}', { 'retry-after': '30' }));
    const h = await harness();
    await h.addKey('openai', KEY_A, provider.base);
    await h.addKey('openai', KEY_B, provider.base);

    const refused = await chat(h, GW_UPF);
    expect(refused.statusCode, refused.body).toBe(200);
    expectFallback(refused, 'upstream_refused');
    expect(provider.seen).toHaveLength(2);
    // The refusal is recorded on the keys as without a fallback.
    await vi.waitFor(async () => expect((await h.upstream.keys.list()).map((key) => key.lastErrorStatus)).toEqual([429, 429]));

    const cooling = await chat(h, GW_UPF);
    expect(cooling.statusCode).toBe(200);
    expectFallback(cooling, 'upstream_cooling');
    expect(provider.seen).toHaveLength(2);

    // Without a fallback the cooling keys are still tried and the 429 passes through.
    const pinned = await chat(h, GW_UP);
    expect(pinned.statusCode).toBe(429);
    expect(provider.seen).toHaveLength(4);
  });

  it('falls back on 401 and 403 refusals of the last key', async () => {
    for (const code of [401, 403]) {
      const provider = await fakeProvider(status(code, '{"error":{"type":"auth"}}'));
      const h = await harness();
      await h.addKey('openai', KEY_A, provider.base);
      const reply = await chat(h, GW_UPF);
      expect(reply.statusCode, reply.body).toBe(200);
      expectFallback(reply, 'upstream_refused');
    }
  });

  it('falls back when no key can connect', async () => {
    const h = await harness();
    await h.addKey('openai', KEY_A, `http://127.0.0.1:${await closedPort()}/v1`);
    const reply = await chat(h, GW_UPF);
    expect(reply.statusCode, reply.body).toBe(200);
    expectFallback(reply, 'upstream_unreachable');
  });

  it('falls back from a switched-off provider engine to a foreign backend, for unpinned keys on the surface default', async () => {
    const provider = await fakeProvider(status(200, '{"upstream":true}'));
    const h = await harness({
      settings: [
        ['api_surface_source_openai', 'upstream'],
        ['api_surface_fallback_openai', 'emulated'],
        ['api_surface_backend_openai', 'claude'],
        ['codex_engine_disabled', '1'],
      ],
    });
    await h.addKey('openai', KEY_A, provider.base);
    // An OpenAI model id on a Claude backend: the backend default runs and is named.
    const reply = await chat(h, GW, { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] });
    expect(reply.statusCode, reply.body).toBe(200);
    expectFallback(reply, 'provider_engine_disabled');
    expect(reply.json()).toMatchObject({ model: CLAUDE_DEFAULT_MODEL });
    expect(h.dispatched()).toMatchObject({ engine: 'claude' });
    expect(provider.seen).toHaveLength(0);
  });

  it('resolves provider model ids leniently only after a fallback, naming the model that ran', async () => {
    const h = await harness();
    const substituted = await chat(h, GW_UPF, { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] });
    expect(substituted.statusCode, substituted.body).toBe(200);
    expect(substituted.json().model).toBe(OPENAI_DEFAULT_MODEL);
    expect(h.dispatched()).toMatchObject({ model: OPENAI_DEFAULT_MODEL });

    const known = await chat(h, GW_UPF, { model: 'gpt-6.1-sol', messages: [{ role: 'user', content: 'hi' }] });
    expect(known.json().model).toBe('gpt-6.1-sol');

    const anthropic = await messages(h, ANT_UPF, { model: 'claude-3-7-sonnet-20250219' });
    expect(anthropic.statusCode, anthropic.body).toBe(200);
    expect(anthropic.json().model).toBe('claude-sonnet-5-5'); // a legacy alias the catalog upgrades
    const unknown = await messages(h, ANT_UPF, { model: 'claude-nonexistent-9' });
    expect(unknown.json().model).toBe(CLAUDE_DEFAULT_MODEL);

    // The same id stays strict on the emulated source without a fallback.
    const strict = await chat(h, GW_EMU, { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] });
    expect(strict.statusCode).toBe(404);
    expectNoGatewayHeaders(strict);
  });

  it('keeps the fallback headers on a streamed answer, on both wires', async () => {
    const h = await harness();
    const address = await h.app.listen({ host: '127.0.0.1', port: 0 });
    const openai = await fetchRaw(`${address}/v1/chat/completions`, { authorization: `Bearer ${GW_UPF}` }, {
      model: OPENAI_DEFAULT_MODEL, stream: true, messages: [{ role: 'user', content: 'hi' }],
    });
    expect(openai.status).toBe(200);
    expect(openai.headers['content-type']).toContain('text/event-stream');
    expect(openai.headers['x-gateway-source']).toBe('emulated');
    expect(openai.headers['x-gateway-fallback']).toBe('upstream_unconfigured');
    expect(openai.body).toContain('from codex');

    const anthropic = await fetchRaw(`${address}/anthropic/v1/messages`, { 'x-api-key': ANT_UPF, 'anthropic-version': '2023-06-01' }, {
      model: CLAUDE_DEFAULT_MODEL, max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }],
    });
    expect(anthropic.status).toBe(200);
    expect(anthropic.headers['x-gateway-fallback']).toBe('upstream_unconfigured');
    expect(anthropic.body).toContain('message_start');
  });

  it('falls back on the model routes and count_tokens, not on embeddings', async () => {
    const h = await harness();
    const models = await h.app.inject({ url: '/v1/models', headers: { authorization: `Bearer ${GW_UPF}` } });
    expect(models.statusCode).toBe(200);
    expectFallback(models, 'upstream_unconfigured');
    expect(models.json().data.map((m: { id: string }) => m.id)).toContain(OPENAI_DEFAULT_MODEL);

    const model = await h.app.inject({ url: `/v1/models/${OPENAI_DEFAULT_MODEL}`, headers: { authorization: `Bearer ${GW_UPF}` } });
    expect(model.statusCode).toBe(200);
    expectFallback(model, 'upstream_unconfigured');
    // A lookup the backend cannot answer keeps the provider path's answer.
    const unknown = await h.app.inject({ url: '/v1/models/gpt-4o', headers: { authorization: `Bearer ${GW_UPF}` } });
    expect(unknown.statusCode).toBe(503);
    expect(unknown.json().error.code).toBe('upstream_unconfigured');
    expectNoGatewayHeaders(unknown);

    const counted = await h.app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages/count_tokens',
      headers: { 'x-api-key': ANT_UPF, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      payload: JSON.stringify({ model: CLAUDE_DEFAULT_MODEL, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(counted.statusCode, counted.body).toBe(200);
    expectFallback(counted, 'upstream_unconfigured');

    const embeddings = await h.app.inject({
      method: 'POST',
      url: '/v1/embeddings',
      headers: { authorization: `Bearer ${GW_UPF}`, 'content-type': 'application/json' },
      payload: '{"input":"x"}',
    });
    expect(embeddings.statusCode).toBe(503);
    expect(embeddings.json().error.code).toBe('upstream_unconfigured');
    expectNoGatewayHeaders(embeddings);
  });

  it('never falls back on a committed 5xx, Anthropic 529 or a header timeout', async () => {
    const failing = await fakeProvider(status(500, '{"error":"boom"}'));
    const h = await harness();
    await h.addKey('openai', KEY_A, failing.base);
    const fiveHundred = await chat(h, GW_UPF);
    expect(fiveHundred.statusCode).toBe(500);
    expect(fiveHundred.payload).toBe('{"error":"boom"}');
    expectNoGatewayHeaders(fiveHundred);

    const overloaded = await fakeProvider(status(529, '{"type":"error","error":{"type":"overloaded_error"}}'));
    await h.addKey('anthropic', ANT_KEY, overloaded.base);
    const busy = await messages(h, ANT_UPF);
    expect(busy.statusCode).toBe(529);
    expect(busy.payload).toBe('{"type":"error","error":{"type":"overloaded_error"}}');
    expectNoGatewayHeaders(busy);

    const silent = await fakeProvider(() => new Promise<void>(() => undefined));
    const slow = await harness({ config: { headersTimeoutMs: 200 } });
    await slow.addKey('openai', KEY_A, silent.base);
    const timeout = await chat(slow, GW_UPF);
    expect(timeout.statusCode).toBe(504);
    expect(timeout.json().error.code).toBe('upstream_timeout');
    expectNoGatewayHeaders(timeout);
    expect(h.runner).not.toHaveBeenCalled();
  });

  it('never falls back once the connection dropped after sending', async () => {
    const provider = await fakeProvider((_seen, res) => {
      res.socket?.destroy();
    });
    const h = await harness();
    await h.addKey('openai', KEY_A, provider.base);
    const lost = await chat(h, GW_UPF);
    expect(lost.statusCode).toBe(502);
    expect(lost.json().error.code).toBe('upstream_connection_lost');
    expectNoGatewayHeaders(lost);
    expect(h.runner).not.toHaveBeenCalled();
  });

  it('passes the last 429 through byte for byte while the emulated route would refuse the request', async () => {
    const answer = '{"error":{"type":"rate_limit","weird":  "spacing"}}';
    const provider = await fakeProvider(status(429, answer, { 'retry-after': '7' }));
    const h = await harness();
    await h.addKey('openai', KEY_A, provider.base);
    await h.addKey('anthropic', ANT_KEY, provider.base);
    const cases = [
      // Streaming /responses is not emulated.
      () => h.app.inject({
        method: 'POST', url: '/v1/responses',
        headers: { authorization: `Bearer ${GW_UPF}`, 'content-type': 'application/json' },
        payload: JSON.stringify({ model: OPENAI_DEFAULT_MODEL, input: 'hi', stream: true }),
      }),
      // A model of another family is not resolvable even leniently.
      () => chat(h, GW_UPF, { model: 'davinci-002', messages: [{ role: 'user', content: 'hi' }] }),
      // A forced tool call is refused by the emulated handler.
      () => chat(h, GW_UPF, { model: OPENAI_DEFAULT_MODEL, tool_choice: 'required', messages: [{ role: 'user', content: 'hi' }] }),
      // A server tool the emulated handler cannot run (custom tools it can).
      () => messages(h, ANT_UPF, { tools: [{ type: 'bash_20250124', name: 'bash' }] }),
      // Without anthropic-version the emulated route answers 400; the forward sends a default.
      () => messages(h, ANT_UPF, {}, {}),
    ];
    // One key per provider: without exhaustible mode a cooling key is still tried.
    for (const send of cases) {
      const reply = await send();
      expect(reply.statusCode, reply.body).toBe(429);
      expect(reply.payload).toBe(answer);
      expect(reply.headers['retry-after']).toBe('7');
      expectNoGatewayHeaders(reply);
    }
    expect(h.runner).not.toHaveBeenCalled();
  });

  it('falls back with the web_search server tool only when the forward sent nothing, and never with other tools', async () => {
    const webSearch = { tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: 1 }] };
    const unconfigured = await harness();
    const searched = await messages(unconfigured, ANT_UPF, webSearch);
    expect(searched.statusCode, searched.body).toBe(200);
    expectFallback(searched, 'upstream_unconfigured');
    expect(searched.json().content.map((b: { type: string }) => b.type)).toContain('web_search_tool_result');
    expect(searched.json().usage.server_tool_use).toEqual({ web_search_requests: 1 });
    expect(unconfigured.dispatched()).toMatchObject({ engine: 'claude', web_search: { max_uses: 1 } });

    const answer = '{"type":"error","error":{"type":"rate_limit_error"}}';
    const limited = await fakeProvider(status(429, answer));
    const h = await harness();
    await h.addKey('anthropic', ANT_KEY, limited.base);
    const refused = await messages(h, ANT_UPF, webSearch);
    expect(refused.statusCode, refused.body).toBe(200);
    expectFallback(refused, 'upstream_refused');
    const passThrough = [
      // Another tool next to web_search is never emulated.
      { tools: [...webSearch.tools, { name: 't', input_schema: { type: 'object' } }] },
      // Neither is an option the emulated search cannot honor.
      { tools: [{ type: 'web_search_20260209', name: 'web_search', user_location: { type: 'approximate', country: 'DE' } }] },
      { tools: webSearch.tools, tool_choice: { type: 'tool', name: 'web_search' } },
    ];
    const calls = h.runner.mock.calls.length;
    for (const extra of passThrough) {
      const reply = await messages(h, ANT_UPF, extra);
      expect(reply.statusCode, reply.body).toBe(429);
      expect(reply.payload).toBe(answer);
      expectNoGatewayHeaders(reply);
    }
    expect(h.runner.mock.calls.length).toBe(calls);

    // A committed provider error stays the answer.
    const failing = await fakeProvider(status(500, '{"type":"error","error":{"type":"api_error"}}'));
    const committed = await harness();
    await committed.addKey('anthropic', ANT_KEY, failing.base);
    const fiveHundred = await messages(committed, ANT_UPF, webSearch);
    expect(fiveHundred.statusCode).toBe(500);
    expectNoGatewayHeaders(fiveHundred);
    expect(committed.runner).not.toHaveBeenCalled();

    // The Anthropic surface routed to a non-Claude backend has no web search to fall back to.
    const foreign = await harness({ settings: [['api_surface_backend_anthropic', 'codex']] });
    await foreign.addKey('anthropic', ANT_KEY, limited.base);
    const codex = await messages(foreign, ANT_UPF, webSearch);
    expect(codex.statusCode).toBe(429);
    expectNoGatewayHeaders(codex);
    expect(foreign.runner).not.toHaveBeenCalled();
  });

  it('passes the last 429 through while the backend engine is switched off', async () => {
    const answer = '{"error":{"type":"rate_limit"}}';
    const provider = await fakeProvider(status(429, answer));
    const h = await harness({ settings: [['api_surface_backend_openai', 'claude'], ['claude_engine_disabled', '1']] });
    await h.addKey('openai', KEY_A, provider.base);
    const reply = await chat(h, GW_UPF);
    expect(reply.statusCode).toBe(429);
    expect(reply.payload).toBe(answer);
    expectNoGatewayHeaders(reply);
    expect(h.runner).not.toHaveBeenCalled();
  });

  it('keeps a key pinned upstream without fallback on the provider answer, even when the surface default falls back', async () => {
    const answer = '{"error":{"type":"rate_limit","n":1}}';
    const provider = await fakeProvider(status(429, answer, { 'retry-after': '3', 'x-ratelimit-remaining-requests': '0' }));
    const h = await harness({ settings: [['api_surface_source_openai', 'upstream'], ['api_surface_fallback_openai', 'emulated']] });
    await h.addKey('openai', KEY_A, provider.base);
    const reply = await chat(h, GW_UP);
    expect(reply.statusCode).toBe(429);
    expect(reply.payload).toBe(answer);
    expect(reply.headers['retry-after']).toBe('3');
    expect(reply.headers['x-ratelimit-remaining-requests']).toBe('0');
    expectNoGatewayHeaders(reply);
    expect(h.runner).not.toHaveBeenCalled();

    // The unpinned key on the same surface follows the surface fallback.
    const unpinned = await chat(h, GW);
    expect(unpinned.statusCode).toBe(200);
    expectFallback(unpinned, 'upstream_cooling');
  });

  it('never falls back past the kill switch or on a catch-all path', async () => {
    const killed = await harness({ settings: [['openai_api_disabled', '1']] });
    const off = await chat(killed, GW_UPF);
    expect(off.statusCode).toBe(503);
    expect(off.json().error.code).toBe('api_disabled');
    expectNoGatewayHeaders(off);

    const h = await harness();
    const files = await h.app.inject({ url: '/v1/files', headers: { authorization: `Bearer ${GW_UPF}` } });
    expect(files.statusCode).toBe(503);
    expect(files.json().error.code).toBe('upstream_unconfigured');
    expectNoGatewayHeaders(files);
    expect(h.runner).not.toHaveBeenCalled();
  });

  it('adds no gateway headers to answers that did not fall back', async () => {
    const provider = await fakeProvider(status(200, '{"upstream":true}'));
    const h = await harness();
    await h.addKey('openai', KEY_A, provider.base);
    const forwarded = await chat(h, GW_UPF);
    expect(forwarded.statusCode).toBe(200);
    expect(forwarded.payload).toBe('{"upstream":true}');
    expectNoGatewayHeaders(forwarded);
    const emulated = await chat(h, GW_EMU);
    expect(emulated.statusCode).toBe(200);
    expectNoGatewayHeaders(emulated);
  });

  it('answers with the emulated route\'s own error once a request has fallen back', async () => {
    const provider = await fakeProvider(status(429, '{"error":{"type":"rate_limit"}}', { 'retry-after': '9' }));
    const h = await harness({ snapshots: { codex: null } });
    await h.addKey('openai', KEY_A, provider.base);
    const reply = await chat(h, GW_UPF);
    expect(reply.statusCode).toBeGreaterThanOrEqual(500);
    expect(reply.payload).not.toContain('rate_limit');
    expect(reply.headers['retry-after']).toBeUndefined();
    expectFallback(reply, 'upstream_refused');
    expect(provider.seen).toHaveLength(1);
  });

  it('falls back on /grok/v1, and passes a streaming request\'s 429 through (Grok refuses stream)', async () => {
    const answer = '{"error":"rate limited"}';
    const provider = await fakeProvider(status(429, answer));
    const h = await harness();
    const send = (payload: Record<string, unknown>) =>
      h.app.inject({
        method: 'POST',
        url: '/grok/v1/chat/completions',
        headers: { authorization: `Bearer ${GROK_UPF}`, 'content-type': 'application/json' },
        payload: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], ...payload }),
      });
    const none = await send({});
    expect(none.statusCode, none.body).toBe(200);
    expectFallback(none, 'upstream_unconfigured');
    expect(h.dispatched()).toMatchObject({ engine: 'grok' });

    await h.addKey('xai', XAI_KEY, provider.base);
    const streaming = await send({ stream: true });
    expect(streaming.statusCode).toBe(429);
    expect(streaming.payload).toBe(answer);
    expectNoGatewayHeaders(streaming);
  });

  it('cuts an open upstream stream when the key route is edited', async () => {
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
    const { request } = await import('undici');
    const open = await request(`${address}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${GW_UP}`, 'content-type': 'application/json' },
      body: '{"stream":true}',
    });
    const cut = open.body[Symbol.asyncIterator]();
    expect(Buffer.from((await cut.next()).value).toString()).toBe('data: 1\n\n');
    const edited = await h.gatewayKeys.update(3, 'codex', { fallback: 'emulated' });
    expect(edited?.changes).toEqual({ fallback: { from: null, to: 'emulated' } });
    expect(edited?.record).toMatchObject({ source: 'upstream', fallback: 'emulated' });
    release();
    let after = '';
    await expect(
      (async () => {
        for (let next = await cut.next(); !next.done; next = await cut.next()) after += Buffer.from(next.value).toString();
      })(),
    ).rejects.toThrow();
    expect(after).not.toContain('data: 2');
  });
});

async function fetchRaw(url: string, headers: Record<string, string>, body: unknown) {
  const { request } = await import('undici');
  const response = await request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.statusCode, headers: response.headers, body: await response.body.text() };
}

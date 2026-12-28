/** Real gateway routes over a fake provider and a stubbed runner, shared by the fallback suites. */
import http from 'node:http';
import { type AddressInfo } from 'node:net';
import { once } from 'node:events';
import { expect, vi } from 'vitest';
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
import type { Engine } from '../../../src/util/engine.js';
import { memoryOwner, type MemoryOwner } from '../../helpers/memory-owner.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { runnerWebSearchFixture } from '../../helpers/web-search-fixtures.js';
import { sha256Hex } from '../../../src/security/hash.js';

export const GW = `sk-cdx-${'1'.repeat(64)}`; // unpinned: follows the surface defaults
export const GW_UPF = `sk-cdx-${'2'.repeat(64)}`; // pinned upstream, fallback emulated
export const GW_UP = `sk-cdx-${'3'.repeat(64)}`; // pinned upstream, no fallback
export const GW_EMU = `sk-cdx-${'4'.repeat(64)}`; // pinned emulated
export const ANT_UPF = `sk-ant-${'5'.repeat(64)}`; // Anthropic namespace, pinned upstream + fallback
export const GROK_UPF = `sk-cgx-${'6'.repeat(64)}`; // Grok namespace, pinned upstream + fallback
export const XAI_KEY = 'xai-DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD';
export const KEY_A = 'sk-proj-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
export const KEY_B = 'sk-proj-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
export const ANT_KEY = 'sk-ant-api03-CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';

export function gatewayKey(id: number, key: string, engine: string, source: string | null, fallback: string | null) {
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
    fallback,
  };
}

export const GATEWAY_KEYS = [
  gatewayKey(1, GW, 'codex', null, null),
  gatewayKey(2, GW_UPF, 'codex', 'upstream', 'emulated'),
  gatewayKey(3, GW_UP, 'codex', 'upstream', null),
  gatewayKey(4, GW_EMU, 'codex', 'emulated', null),
  gatewayKey(5, ANT_UPF, 'claude', 'upstream', 'emulated'),
  gatewayKey(6, GROK_UPF, 'grok', 'upstream', 'emulated'),
];

export const SNAPSHOTS: Record<Engine, Record<string, unknown>> = {
  codex: { tokens: { access_token: 'codex-access' } },
  claude: { claudeAiOauth: { accessToken: 'claude-access' } },
  grok: { grok_auth: { selected: { key: 'grok-access' } } },
  kimi: { kimi_code: { access_token: 'kimi-access', refresh_token: '', expires_at: 2000000000 }, device_id: 'd' },
};
export const RUNNER_RESULTS: Record<Engine, Record<string, unknown>> = {
  codex: { status: 'ok', output: 'from codex' },
  claude: { status: 'ok', output: 'from claude', input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  grok: { status: 'ok', output: 'from grok', finish_reason: 'stop', native_stop_reason: 'end_turn', usage_known: false },
  kimi: { status: 'ok', output: 'from kimi' },
};

export interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

export const cleanups: Array<() => Promise<void> | void> = [];
/** Register as the suite's `afterEach`. */
export async function cleanupHarness(): Promise<void> {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllGlobals();
}

export async function fakeProvider(handler: (seen: Seen, res: http.ServerResponse) => void | Promise<void>) {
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

export async function closedPort(): Promise<number> {
  const server = http.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export const status = (code: number, body: string, headers: Record<string, string> = {}) => (_seen: Seen, res: http.ServerResponse) => {
  res.writeHead(code, { 'content-type': 'application/json', ...headers });
  res.end(body);
};

export interface Harness extends MemoryOwner {
  app: FastifyInstance;
  upstream: GatewayUpstream;
  gatewayKeys: OpenAiKeyService;
  runner: ReturnType<typeof vi.fn>;
  dispatched(): Record<string, unknown>;
  addKey(provider: ProviderId, key: string, baseUrl: string): Promise<number>;
}

export async function harness(
  options: { settings?: Array<[string, string]>; config?: Partial<UpstreamConfig>; snapshots?: Partial<Record<Engine, unknown>>; /** Stored `fallback` per gateway key id, over the default. */ keyFallbacks?: Record<number, string> } = {},
): Promise<Harness> {
  const owner = memoryOwner({
    openaiApiKeys: GATEWAY_KEYS.map((row) => ({ ...row, fallback: options.keyFallbacks?.[row.id] ?? row.fallback })),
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
  const env = { AUTH_RUNNER_URL: 'http://runner/verify', AUTH_RUNNER_SHARED_SECRET: 'secret', AUTH_RUNNER_EXEC_TIMEOUT: 600, CHAT_RUNNER_URL: 'http://chat-runner/' } as never;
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
    gatewayKeys: new OpenAiKeyService({ db: owner.db }),
    dispatched: () => JSON.parse(String(runner.mock.calls.at(-1)?.[1]?.body)) as Record<string, unknown>,
    async addKey(provider, key, baseUrl) {
      return (await upstream.keys.create({ provider, label: `${provider} key`, key, base_url: baseUrl })).id;
    },
  };
}

export const chat = (h: Harness, key: string, payload: Record<string, unknown> = { model: OPENAI_DEFAULT_MODEL, messages: [{ role: 'user', content: 'hi' }] }) =>
  h.app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    payload: JSON.stringify(payload),
  });

export const messages = (h: Harness, key: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = { 'anthropic-version': '2023-06-01' }) =>
  h.app.inject({
    method: 'POST',
    url: '/anthropic/v1/messages',
    headers: { 'x-api-key': key, 'content-type': 'application/json', ...headers },
    payload: JSON.stringify({ model: CLAUDE_DEFAULT_MODEL, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }], ...extra }),
  });

export function expectFallback(reply: { headers: Record<string, unknown> }, reason: string) {
  expect(reply.headers['x-gateway-source']).toBe('emulated');
  expect(reply.headers['x-gateway-fallback']).toBe(reason);
}

export function expectNoGatewayHeaders(reply: { headers: Record<string, unknown> }) {
  expect(reply.headers['x-gateway-source']).toBeUndefined();
  expect(reply.headers['x-gateway-fallback']).toBeUndefined();
}


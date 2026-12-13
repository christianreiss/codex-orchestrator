import { describe, it, expect, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { registerMcpRoutes } from '../../../src/routes/mcp/index.js';
import { McpSessionService } from '../../../src/services/mcp-session.js';
import { McpServer, type DispatchContext } from '../../../src/services/mcp-server.js';
import { extractApiKey } from '../../../src/util/api-key-helpers.js';
import type { RouteContext } from '../../../src/routes/index.js';
import type { Host } from '../../../src/db/schema.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { memoryOwner } from '../../helpers/memory-owner.js';
import { sha256Hex } from '../../../src/security/hash.js';

// Persistence is covered by host-lifecycle tests; this suite uses a stub DB.
vi.mock('../../../src/services/host-lifecycle.js', () => ({
  recordHostContact: async (_db: unknown, host: Host) => host,
  assertHostNotExpired: () => {},
}));

/**
 * Credential resolution for POST /mcp (resolveHost() in routes/mcp/index.ts).
 * jsonrpc.test.ts stubs resolveHostFromKey to hand back a host for every
 * request, so none of these branches are observable there. Here the stub
 * records the headers it was asked to resolve, McpSessionService.verify()
 * accepts a known token only, and McpServer.handlePayload() is stubbed so the
 * dispatch context (host, capability, engine) can be asserted directly.
 */

const OPERATOR_TOKEN = 'op-' + 'z'.repeat(48);
const SESSION_TOKEN = 'mcp-session-' + 'b'.repeat(40);
const HOST_KEY = 'sk-codex-' + 'a'.repeat(32);

type Headers = Record<string, string | string[] | undefined>;

function makeHost(fqdn: string, status = 'active', engines = 'codex,claude,grok,kimi'): Host {
  return {
    id: 7,
    fqdn,
    status,
    secure: 1,
    apiKey: HOST_KEY,
    apiKeyHash: 'h',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    engines,
  } as unknown as Host;
}

interface HarnessOpts {
  operatorToken?: string;
  /** Tokens McpSessionService.verify() accepts, mapped to their host. */
  sessions?: Record<string, Host>;
  /** Host returned by resolveHostFromKey; defaults to one named after the key. */
  hostFromKey?: Host;
  /** Defaults to an empty fleet. */
  db?: RouteContext['db'];
}

interface Harness {
  app: FastifyInstance;
  /** Headers handed to app.resolveHostFromKey(), one entry per call. */
  lookups: Headers[];
  /** Tokens handed to McpSessionService.verify(), one entry per call. */
  verified: string[];
  /** Dispatch contexts handed to McpServer.handlePayload(). */
  contexts: DispatchContext[];
}

async function buildHarness(opts: HarnessOpts = {}): Promise<Harness> {
  const lookups: Headers[] = [];
  const verified: string[] = [];
  const contexts: DispatchContext[] = [];

  vi.spyOn(McpSessionService.prototype, 'verify').mockImplementation(async (token: string) => {
    verified.push(token);
    return opts.sessions?.[token] ?? null;
  });
  vi.spyOn(McpServer.prototype, 'handlePayload').mockImplementation(async (_body, ctx) => {
    contexts.push(ctx);
    return { jsonrpc: '2.0' as const, id: 1, result: {} };
  });

  const app = Fastify({ logger: false });
  await app.register(envelopePlugin);
  app.decorate('resolveHostFromKey', async (req: FastifyRequest): Promise<Host | null> => {
    const headers = req.headers as Headers;
    lookups.push(headers);
    const key = extractApiKey(headers);
    if (!key) return null;
    return opts.hostFromKey ?? makeHost(`${key}.example`);
  });

  // The host decision itself is covered by host-admission.test.ts.
  app.decorate('admitHost', async (_req: FastifyRequest, host: Host) => host);

  const ctx: RouteContext = {
    // Both DB-backed paths (session verify, access logging) are stubbed out;
    // only the fleet-wide engine switches are read from here.
    db: opts.db ?? (createDbFake() as never),
    env: {
      MCP_ALLOW_REQUEST_HOST_ORIGIN: true,
      MCP_OPERATOR_TOKEN: opts.operatorToken,
    } as never,
    keyring: {} as never,
  };
  await registerMcpRoutes(app, ctx);
  return { app, lookups, verified, contexts };
}

function post(app: FastifyInstance, headers: Record<string, string>) {
  return app.inject({
    method: 'POST',
    url: '/mcp',
    headers,
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  });
}

const fallthroughBearers: Array<[string, string]> = [
  ['a bearer that is not the operator token', 'op-' + 'y'.repeat(48)],
  ['an operator token of the wrong length', OPERATOR_TOKEN.slice(0, -1)],
  ['a UTF-8 credential with a different byte length', 'é' + OPERATOR_TOKEN.slice(1)],
];

const engineHeaders: Array<[string | undefined, string]> = [
  ['codex', 'codex'],
  ['claude', 'claude'],
  ['grok', 'grok'],
  [undefined, 'codex'],
];

/**
 * Values that name an engine and get it wrong. Each used to dispatch as Codex.
 * `/auth` rejected the same strings, so one malformed header meant MCP wrote
 * state against an engine the caller never asked for.
 */
const invalidEngineHeaders = ['gemini', 'clude', '', 'codex,claude', 'codex;claude'];

/** Case and surrounding whitespace are normalized, exactly as `/auth` does. */
const normalizedEngineHeaders: Array<[string, string]> = [
  ['Codex ', 'codex'],
  [' CLAUDE', 'claude'],
  [' GROK ', 'grok'],
];

describe('POST /mcp credential resolution', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['codex', 'claude', 'grok', 'kimi'])(
    'binds communicator HTTPS MCP credentials to the same host for %s',
    async (engine) => {
      const foreign = { ...makeHost('foreign.example'), id: 8 };
      const h = await buildHarness({ sessions: { [SESSION_TOKEN]: foreign } });
      const r = await post(h.app, {
        authorization: `Bearer ${SESSION_TOKEN}`,
        'x-api-key': HOST_KEY,
        'x-cxx-communicator': '1',
        'x-engine': engine,
      });
      expect(r.statusCode).toBe(401);
      expect(JSON.parse(r.payload).code).toBe('communicator_mcp_host_mismatch');
      expect(h.contexts).toEqual([]);
      await h.app.close();
    },
  );

  it('preserves same-host MCP credentials through communicator HTTPS transfers', async () => {
    const h = await buildHarness({ sessions: { [SESSION_TOKEN]: makeHost('own.example') } });
    const r = await post(h.app, {
      authorization: `Bearer ${SESSION_TOKEN}`,
      'x-api-key': HOST_KEY,
      'x-cxx-communicator': '1',
    });
    expect(r.statusCode).toBe(200);
    expect(h.contexts[0]?.host.fqdn).toBe('own.example');
    await h.app.close();
  });

  it('denies operator credentials on the communicator host transport', async () => {
    const h = await buildHarness({ operatorToken: OPERATOR_TOKEN });
    const r = await post(h.app, {
      authorization: `Bearer ${OPERATOR_TOKEN}`,
      'x-api-key': HOST_KEY,
      'x-cxx-communicator': '1',
    });
    expect(r.statusCode).toBe(401);
    expect(h.contexts).toEqual([]);
    await h.app.close();
  });

  it('reserves a bare Authorization value for legacy host credential resolution', async () => {
    const h = await buildHarness({ operatorToken: OPERATOR_TOKEN, sessions: { [OPERATOR_TOKEN]: makeHost('legacy-host.example') } });
    const r = await post(h.app, { authorization: OPERATOR_TOKEN, 'x-api-key': HOST_KEY });
    expect(r.statusCode).toBe(200);
    expect(h.verified).toEqual([OPERATOR_TOKEN]);
    expect(h.contexts[0]?.host.fqdn).toBe('legacy-host.example');
    expect(h.contexts[0]?.capability).toBe('host');
    await h.app.close();
  });

  it('takes host identity from X-Api-Key alone when the bearer is the operator token', async () => {
    const h = await buildHarness({ operatorToken: OPERATOR_TOKEN });
    const r = await post(h.app, { authorization: `Bearer ${OPERATOR_TOKEN}`, 'x-api-key': HOST_KEY });

    expect(r.statusCode).toBe(200);
    // The operator token identifies an operator, never a host: only the
    // X-Api-Key value may reach the session lookup or the key lookup.
    expect(h.verified).toEqual([HOST_KEY]);
    expect(h.lookups).toHaveLength(1);
    const headers = h.lookups[0] ?? {};
    expect(headers['authorization']).toBeUndefined();
    expect(extractApiKey(headers)).toBe(HOST_KEY);
    expect(h.contexts[0]?.host.fqdn).toBe(`${HOST_KEY}.example`);
    expect(h.contexts[0]?.capability).toBe('operator');
    await h.app.close();
  });

  it('401s with invalid_mcp_credential when the operator bearer comes without X-Api-Key', async () => {
    const h = await buildHarness({ operatorToken: OPERATOR_TOKEN });
    const r = await post(h.app, { authorization: `Bearer ${OPERATOR_TOKEN}` });

    expect(r.statusCode).toBe(401);
    expect(JSON.parse(r.payload).code).toBe('invalid_mcp_credential');
    expect(h.verified).toEqual([]);
    expect(h.lookups).toEqual([]);
    expect(h.contexts).toEqual([]);
    await h.app.close();
  });

  it('resolves an mcp-session bearer without falling through to the key lookup', async () => {
    const h = await buildHarness({
      operatorToken: OPERATOR_TOKEN,
      sessions: { [SESSION_TOKEN]: makeHost('session.example') },
    });
    const r = await post(h.app, { authorization: `Bearer ${SESSION_TOKEN}` });

    expect(r.statusCode).toBe(200);
    expect(h.verified).toEqual([SESSION_TOKEN]);
    expect(h.lookups).toEqual([]);
    expect(h.contexts[0]?.host.fqdn).toBe('session.example');
    await h.app.close();
  });

  it.each(fallthroughBearers)('falls through to extractApiKey with capability host for %s', async (_name, bearer) => {
    const h = await buildHarness({ operatorToken: OPERATOR_TOKEN });
    const r = await post(h.app, { authorization: `Bearer ${bearer}`, 'x-api-key': HOST_KEY });

    expect(r.statusCode).toBe(200);
    // extractApiKey() prefers Authorization over X-Api-Key, so the bearer --
    // not HOST_KEY -- is what identifies the host on this path.
    expect(h.verified).toEqual([bearer]);
    expect(h.lookups[0]?.['authorization']).toBe(`Bearer ${bearer}`);
    expect(h.contexts[0]?.host.fqdn).toBe(`${bearer}.example`);
    expect(h.contexts[0]?.capability).toBe('host');
    await h.app.close();
  });

  it.each(['disabled', 'pending'])('403s with host_%s when the resolved host is not active', async (status) => {
    const h = await buildHarness({ hostFromKey: makeHost('inactive.example', status) });
    const r = await post(h.app, { 'x-api-key': HOST_KEY });

    // Deliberately 403 here, where requireHost() answers 401 for the same host
    // state (http/plugins/auth-host.ts).
    expect(r.statusCode).toBe(403);
    expect(JSON.parse(r.payload).code).toBe(`host_${status}`);
    expect(h.contexts).toEqual([]);
    await h.app.close();
  });

  it.each(engineHeaders)('dispatches x-engine %s as engine %s', async (header, expected) => {
    const h = await buildHarness();
    const headers: Record<string, string> = { 'x-api-key': HOST_KEY };
    if (header !== undefined) headers['x-engine'] = header;
    const r = await post(h.app, headers);

    expect(r.statusCode).toBe(200);
    expect(h.contexts[0]?.engine).toBe(expected);
    await h.app.close();
  });

  it.each(normalizedEngineHeaders)('normalizes x-engine %j to %s', async (header, expected) => {
    const h = await buildHarness();
    const r = await post(h.app, { 'x-api-key': HOST_KEY, 'x-engine': header });

    expect(r.statusCode).toBe(200);
    expect(h.contexts[0]?.engine).toBe(expected);
    await h.app.close();
  });

  it.each(invalidEngineHeaders)('rejects x-engine %j instead of dispatching it as Codex', async (header) => {
    const h = await buildHarness();
    const r = await post(h.app, { 'x-api-key': HOST_KEY, 'x-engine': header });

    expect(r.statusCode).toBe(422);
    expect(JSON.parse(r.payload)).toMatchObject({ code: 'validation_failed' });
    // Nothing was dispatched: the request never reached a tool with a guessed
    // engine attached to it.
    expect(h.contexts).toEqual([]);
    await h.app.close();
  });

  it.each([
    ['codex-only', 'claude', 'codex'],
    ['claude-only', 'codex', 'claude'],
    ['codex-only', 'grok', 'codex'],
    ['grok-only', 'codex', 'grok'],
    ['grok-only', 'claude', 'grok'],
  ])('denies %s hosts access through %s when only %s is enabled', async (_name, requested, enabled) => {
    const h = await buildHarness({ hostFromKey: makeHost('single-engine.example', 'active', enabled) });
    const r = await post(h.app, { 'x-api-key': HOST_KEY, 'x-engine': requested });

    expect(r.statusCode).toBe(403);
    expect(JSON.parse(r.payload)).toMatchObject({ code: 'engine_disabled' });
    expect(h.contexts).toEqual([]);
    await h.app.close();
  });

  it.each(['codex', 'claude', 'grok', 'kimi'])('routes an enabled %s-only host with that request engine', async (engine) => {
    const h = await buildHarness({ hostFromKey: makeHost('single-engine.example', 'active', engine) });
    const r = await post(h.app, { 'x-api-key': HOST_KEY, 'x-engine': engine });

    expect(r.statusCode).toBe(200);
    expect(h.contexts[0]?.engine).toBe(engine);
    await h.app.close();
  });

  it('routes an omitted engine header as Codex for a Codex-only host', async () => {
    const h = await buildHarness({ hostFromKey: makeHost('codex-only.example', 'active', 'codex') });
    const r = await post(h.app, { 'x-api-key': HOST_KEY });

    expect(r.statusCode).toBe(200);
    expect(h.contexts[0]?.engine).toBe('codex');
    await h.app.close();
  });

  it('denies the omitted-header Codex default for a Claude-only host', async () => {
    const h = await buildHarness({ hostFromKey: makeHost('claude-only.example', 'active', 'claude') });
    const r = await post(h.app, { 'x-api-key': HOST_KEY });

    expect(r.statusCode).toBe(403);
    expect(JSON.parse(r.payload)).toMatchObject({ code: 'engine_disabled' });
    expect(h.contexts).toEqual([]);
    await h.app.close();
  });

  it.each(['1', '0'])('serves a managed session with its own proof while agent_messaging_enabled is %s', async (enabled) => {
    const host = makeHost('managed.example');
    const session = { id: '0b7c1f0e-5c53-4d0a-9d0c-6f3f3e1a7c11', hostId: host.id, engine: 'claude', bindingGeneration: 1,
      bridgeTokenHash: sha256Hex('bridge'), hostAuthFingerprint: sha256Hex(HOST_KEY), bridgeExpiresAt: '2099-01-01T00:00:00Z', endedAt: null, agentBusAddressId: null };
    const fleet = memoryOwner({
      hosts: [{ ...host, apiKeyHash: null }],
      versions: [{ name: 'agent_messaging_enabled', version: enabled }, { name: 'agent_portal_enabled', version: '1' }],
      agentSessions: [session],
    });
    const h = await buildHarness({ hostFromKey: host, db: fleet.db });
    const call = (token: string) => post(h.app, { 'x-api-key': HOST_KEY, 'x-engine': 'claude', 'x-agent-session-id': session.id, 'x-agent-bridge-token': token });
    expect((await call('bridge')).statusCode).toBe(200);
    expect(h.contexts).toHaveLength(1);
    const refused = await call('someone-else');
    expect(refused.statusCode).toBe(401);
    expect(JSON.parse(refused.payload)).toMatchObject({ code: 'agent_bridge_unauthorized' });
    await h.app.close();
    fleet.close();
  });
});

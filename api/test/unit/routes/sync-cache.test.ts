import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { registerSyncCacheRoutes } from '../../../src/routes/sync-cache.js';
import { cliTooOld, ForbiddenError, UnauthorizedError, ValidationError } from '../../../src/http/errors.js';
import { buildRouteApp } from '../../helpers/build-route-app.js';
import { randomUUID } from 'node:crypto';
import { ownerResponseFinalizer, withOwnerRequestScope } from '../../../src/control-plane/state/runtime.js';
import { hosts } from '../../../src/db/schema.js';
import { memoryOwner, type MemoryOwner } from '../../helpers/memory-owner.js';
import { changeRow, storedRow, bridgeSession } from '../../helpers/owner-rows.js';

const state = vi.hoisted(() => ({ allowed: true, enabled: true }));
vi.mock('../../../src/services/host-auth.js', () => ({
  createHostAuthService: () => ({
    authenticate: async () => {
      if (!state.allowed) throw new ForbiddenError('revoked');
      return { id: 1, secure: 1 };
    },
  }),
}));
vi.mock('../../../src/services/engine-switch.js', () => ({ readFleetEngineState: async () => ({}) }));
vi.mock('../../../src/services/host-engine-policy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/host-engine-policy.js')>()),
  assertHostEngineEnabled: () => {
    if (!state.enabled) throw new ForbiddenError('engine disabled');
  },
}));
vi.mock('../../../src/services/mcp-session.js', () => ({
  McpSessionService: class {
    async verify(token: string) {
      return { id: token === 'own' ? 1 : 2 };
    }
  },
}));

let app: FastifyInstance;
let owned: MemoryOwner | undefined;
afterEach(async () => {
  state.allowed = state.enabled = true;
  await app?.close();
  owned?.close();
  owned = undefined;
});

const nativeSession = (id: string, token: string, engine = 'codex') =>
  bridgeSession(id, token, { id: 1, apiKey: 'host-key' }, { engine });

async function setup(
  admissionAuth?: Record<string, unknown>,
  nativePair?: { session: string; token: string; engine?: string },
  contentRefusal?: Error,
) {
  app = await buildRouteApp();
  const errors: Error[] = [];
  app.addHook('onError', async (_req, _reply, error) => {
    errors.push(error);
  });
  const seen: Array<{ path: string; body: unknown }> = [];
  owned = memoryOwner({
    versions: [{ name: 'agent_messaging_enabled', version: '1', updatedAt: '2026-01-01T00:00:00Z' }],
    hosts: [storedRow(hosts, { id: 1, fqdn: 'cache.example.com', apiKey: 'host-key', secure: 1, engines: 'codex,claude,grok,kimi' })],
    agentSessions: nativePair ? [nativeSession(nativePair.session, nativePair.token, nativePair.engine)] : [],
  });
  const { db, owner } = owned;
  await registerSyncCacheRoutes(app, {
    db,
    env: { CXX_COMMUNICATOR_ENABLED: true, CXX_COMMUNICATOR_SYNC_ENABLED: true } as never,
    keyring: {} as never,
  });
  for (const path of ['/sync/bootstrap', '/auth', '/auth/sessions', '/mcp']) {
    app.post(path, async (req) => {
      seen.push({ path, body: req.body });
      const input = req.body as Record<string, unknown>;
      if (
        path === '/mcp' &&
        nativePair &&
        (req.headers['x-agent-session-id'] !== nativePair.session ||
          req.headers['x-agent-bridge-token'] !== nativePair.token)
      )
        throw new UnauthorizedError('Paired native credentials required', 'agent_bridge_unauthorized');
      if (path === '/auth/sessions' && admissionAuth)
        return {
          account_id: 1,
          session_id: input.session_id,
          verification_state: 'verified',
          auth: admissionAuth,
        };
      if (path === '/sync/bootstrap' && input.include_content === false)
        return {
          status: 'update',
          reasons: ['auth_stored'],
          auth: { status: 'valid', verification_state: 'verified', account_id: 4 },
        };
      if (path === '/mcp')
        return { jsonrpc: '2.0', id: input.id, result: { content: [{ type: 'text', text: 'skill body' }] } };
      if (path === '/sync/bootstrap' && contentRefusal) throw contentRefusal;
      return { config: { content: 'current config' }, config_seen_digest: input.config ?? null };
    });
  }
  await app.ready();
  return { seen, db, owner, errors };
}
/** A read of the fleet content alone; only that may be answered from local content. */
const CONTENT = { include_auth: false, include_content: true };
function input(path = '/sync/bootstrap', body: Record<string, unknown> = path === '/sync/bootstrap' ? CONTENT : {}) {
  return {
    protocol: 2,
    request_id: randomUUID(),
    method: 'POST',
    path,
    body: { engine: 'codex', ...body } as Record<string, unknown>,
    headers: {} as Record<string, string>,
    known: {} as Record<string, string>,
  };
}

describe('strict communicator cache route', () => {
  it('rechecks native binding on the outer cache response after the nested MCP request completed', async () => {
    const { db, owner, errors } = await setup(undefined, { session: 'native-session', token: 'native-token' });
    const request = input('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'skill_list' } });
    request.headers = {
      authorization: 'Bearer own',
      'x-agent-session-id': 'native-session',
      'x-agent-bridge-token': 'native-token',
    };
    let confirm!: () => unknown;
    await withOwnerRequestScope(async () => {
      const reply = await app.inject({ method: 'POST', url: '/sync/cache', payload: request });
      expect(reply.statusCode, errors.map((error) => error.stack).join('\n')).toBe(200);
      confirm = ownerResponseFinalizer(owner).bind(null, reply.body);
      expect(confirm).not.toThrow();
    });
    await changeRow(db, 'agentSessions', 'native-session', { bindingGeneration: 2 });
    expect(confirm).toThrow('binding generation changed');
  });

  it.each(['codex', 'claude', 'grok', 'kimi'])(
    'preserves paired %s native identity through the original authenticated MCP route',
    async (engine) => {
      const { seen } = await setup(undefined, { session: 'fixture-session', token: 'fixture-bridge', engine });
      const request = input('/mcp', {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'skill_list', arguments: {} },
      });
      delete request.body.engine;
      request.headers = {
        authorization: 'Bearer own',
        'x-engine': engine,
        'x-agent-session-id': 'fixture-session',
        'x-agent-bridge-token': 'fixture-bridge',
      };
      const accepted = await app.inject({ method: 'POST', url: '/sync/cache', payload: request });
      expect(accepted.statusCode).toBe(200);
      expect(seen).toHaveLength(1);
      request.headers['x-agent-session-id'] = 'wrong-session';
      expect((await app.inject({ method: 'POST', url: '/sync/cache', payload: request })).statusCode).toBe(
        401,
      );
      delete request.headers['x-agent-session-id'];
      expect((await app.inject({ method: 'POST', url: '/sync/cache', payload: request })).statusCode).toBe(
        401,
      );
    },
  );

  it('retains protocol-3 fresh-reply compatibility for native readers without local authority', async () => {
    const { seen } = await setup(undefined, { session: 'fixture', token: 'fixture' });
    const request = {
      ...input('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'skill_list' } }),
      protocol: 3,
      headers: {
        authorization: 'Bearer own',
        'x-agent-session-id': 'fixture',
        'x-agent-bridge-token': 'fixture',
      },
    };
    const reply = await app.inject({ method: 'POST', url: '/sync/cache', payload: request });
    expect(reply.statusCode).toBe(200);
    expect(reply.json().data.local_content).toBe(false);
    expect(seen).toHaveLength(1);
  });

  it('confirms one live admission with an uncached native refresh package', async () => {
    const auth = {
      claudeAiOauth: {
        accessToken: 'expired',
        refreshToken: 'native-refresh',
        expiresAt: Date.now() - 1_000,
      },
    };
    const { seen } = await setup(auth);
    const reply = await app.inject({
      method: 'POST',
      url: '/sync/cache',
      payload: input('/auth/sessions', {
        engine: 'claude',
        scope_id: 'native-home',
        session_id: 'one-admission',
      }),
    });
    expect(reply.statusCode).toBe(200);
    expect(seen).toEqual([
      {
        path: '/auth/sessions',
        body: { engine: 'claude', scope_id: 'native-home', session_id: 'one-admission' },
      },
    ]);
    const proof = reply.json().data;
    expect(proof.valid_for_ms).toBe(30_000);
    expect(proof.resources).toEqual([]);
    expect(proof.body.auth).toEqual(auth);
    expect(proof.body.data.auth).toEqual(auth);
    expect(proof.body.session_id).toBe('one-admission');
  });

  it('checks every read and confirms unchanged bytes', async () => {
    const { seen } = await setup();
    const first = await app.inject({
      method: 'POST',
      url: '/sync/cache',
      payload: input('/sync/bootstrap', { ...CONTENT, config: 'old disk digest' }),
    });
    expect(first.statusCode).toBe(200);
    const one = first.json().data;
    expect(one.protocol).toBe(2);
    expect(one.resources.length).toBeGreaterThan(0);
    expect(seen).toEqual([{ path: '/sync/bootstrap', body: { engine: 'codex', ...CONTENT } }]);
    const request = input();
    request.known = Object.fromEntries(
      one.resources.map((r: { path: string[]; revision: string }) => [JSON.stringify(r.path), r.revision]),
    );
    const second = await app.inject({ method: 'POST', url: '/sync/cache', payload: request });
    expect(second.json().data.resources.every((r: object) => !('content' in r))).toBe(true);
    state.allowed = false;
    expect((await app.inject({ method: 'POST', url: '/sync/cache', payload: request })).statusCode).toBe(403);
    expect(seen).toHaveLength(2);
  });

  it('runs credential work once, before the content read, and never repeats candidates', async () => {
    const { seen } = await setup();
    const reply = await app.inject({
      method: 'POST',
      url: '/sync/cache',
      payload: input('/sync/bootstrap', {
        auth_candidate: { test: 'candidate' },
        session_id: 'session',
        include_auth: true,
      }),
    });
    expect(reply.statusCode).toBe(200);
    expect(seen).toHaveLength(2);
    expect(seen[0]?.body).toMatchObject({ auth_candidate: { test: 'candidate' }, include_content: false });
    expect(seen[1]?.body).toMatchObject({ include_auth: false, include_content: true });
    expect(seen[1]?.body).not.toHaveProperty('auth_candidate');
    expect(seen[1]?.body).not.toHaveProperty('session_id');
    expect(reply.json().data.body.auth.account_id).toBe(4);
    expect(reply.json().data.body.status).toBe('update');
    expect(reply.json().data.body.reasons).toEqual(['auth_stored']);
    expect(reply.json().data.body.data.reasons).toEqual(['auth_stored']);
  });

  it('keeps the reason when the host CLI is too old for its configuration', async () => {
    const refuse = { extra: cliTooOld('claude', '2.1.354', '2.1.353') };
    const run = async (body: Record<string, unknown>) => {
      await setup(undefined, undefined, new ValidationError('claude-sonnet-5-6 requires Claude Code CLI 2.1.354 or newer', refuse));
      const reply = await app.inject({ method: 'POST', url: '/sync/cache', payload: input('/sync/bootstrap', body) });
      await app.close();
      return reply;
    };
    const cause = { reason: 'cli_too_old', engine: 'claude', required_version: '2.1.354', observed_version: '2.1.353' };
    // Retrieval changed nothing: the refusal itself is the answer, and may be repeated.
    const read = await run({ include_auth: true, include_content: true });
    expect(read.statusCode).toBe(422);
    expect(read.json()).toMatchObject({ code: 'validation_failed', ...cause });
    // A stored candidate must not be replayed, so the outcome stays unknown and names the cause.
    const store = await run({ include_auth: true, include_content: true, auth_candidate: { tokens: {} } });
    expect(store.statusCode).toBe(409);
    expect(store.json()).toMatchObject({ code: 'communicator_outcome_unknown', ...cause });
  });

  it('pins MCP credentials, validates engine gates and refuses arbitrary tools/forwarding', async () => {
    await setup();
    const request = input('/mcp', {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'skill_retrieve', arguments: { slug: 'sample' } },
    });
    request.headers = { authorization: 'Bearer own' };
    expect((await app.inject({ method: 'POST', url: '/sync/cache', payload: request })).statusCode).toBe(200);
    request.headers = { authorization: 'Bearer another-host' };
    expect((await app.inject({ method: 'POST', url: '/sync/cache', payload: request })).statusCode).toBe(403);
    request.headers = { authorization: 'Bearer own', 'x-forwarded-for': '127.0.0.1' };
    expect((await app.inject({ method: 'POST', url: '/sync/cache', payload: request })).statusCode).toBe(422);
    state.enabled = false;
    expect((await app.inject({ method: 'POST', url: '/sync/cache', payload: input() })).statusCode).toBe(403);
  });
});

it('grants protocol-3 content only, keeps admission live and omits content in an auth-only bootstrap', async () => {
  const { seen } = await setup();
  const request = { ...input(), protocol: 3 };
  const content = await app.inject({ method: 'POST', url: '/sync/cache', payload: request });
  expect(content.statusCode).toBe(200);
  expect(content.json().data.protocol).toBe(3);
  expect(content.json().data.local_content).toBe(true);
  expect(content.json().data.grant_until).toBeNull();
  const admission = await app.inject({
    method: 'POST',
    url: '/sync/cache',
    payload: { ...input('/auth/sessions'), protocol: 3 },
  });
  expect(admission.statusCode).toBe(422);
  seen.length = 0;
  const warm = await app.inject({
    method: 'POST',
    url: '/sync/cache',
    payload: input('/sync/bootstrap', { include_auth: true, include_content: false }),
  });
  expect(warm.statusCode).toBe(200);
  expect(seen).toHaveLength(1);
  expect(seen[0]?.body).toMatchObject({ include_content: false });
});

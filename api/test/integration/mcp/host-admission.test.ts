import { createHash } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dnsMock = vi.hoisted(() => ({ resolve4: vi.fn(), resolve6: vi.fn(), reverse: vi.fn() }));
vi.mock('node:dns', async (original) => ({ ...(await original<object>()), promises: dnsMock }));

import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { makeAuthHostPlugin } from '../../../src/http/plugins/auth-host.js';
import { makeClientIpPlugin } from '../../../src/http/plugins/client-ip.js';
import { installOwnerResponseBoundary } from '../../../src/http/plugins/owner-response.js';
import { registerMcpRoutes } from '../../../src/routes/mcp/index.js';
import { withOwnerRequestScope } from '../../../src/control-plane/state/runtime.js';
import { createHostAuthService } from '../../../src/services/host-auth.js';
import { logs, type Host } from '../../../src/db/schema.js';
import { hashApiKey } from '../../../src/util/api-key-helpers.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { memoryOwner, persisted, type MemoryOwner } from '../../helpers/memory-owner.js';
import type { Env } from '../../../src/env.js';

/**
 * `/auth`, `/mcp` and every `requireHost` route take one decision about a
 * host (docs/SECURITY.md, "API key binding"). The same cases run against all
 * three on the owner runtime, as production does.
 */

const KEY = 'sk-codex-admission';
const TOKEN = 'mcp-session-admission';
const OPERATOR = 'operator-' + 'x'.repeat(40);
const HOME = '192.0.2.10';
const HOME6 = '2001:db8::10';
const AWAY = '198.51.100.7';
const HOUR = 3_600_000;

const iso = (offset: number) => new Date(Date.now() + offset).toISOString();

function hostRow(over: Partial<Host> = {}): Host {
  return {
    id: 7, fqdn: 'box.example.test', apiKeyHash: hashApiKey(KEY), credentialLookupHash: hashApiKey(KEY),
    authFingerprint: hashApiKey(KEY), status: 'active', engines: 'codex,claude,grok,kimi',
    secure: 1, allowRoamingIps: 0, reverseDnsMode: 0, ip4: HOME, ip6: null, expiresAt: null,
    insecureEnabledUntil: null, insecureGraceUntil: null, insecureWindowMinutes: 10,
    lastContactAt: iso(0), createdAt: iso(-HOUR), updatedAt: iso(-HOUR), ...over,
  } as unknown as Host;
}

const session = (expires = HOUR) => ({
  id: 1, token: createHash('sha256').update(TOKEN).digest('hex'), tokenEnc: null, hostId: 7,
  expiresAt: iso(expires), createdAt: iso(-60_000), updatedAt: iso(-60_000), lastUsedAt: null,
});

let app: FastifyInstance | undefined;
let memory: MemoryOwner | undefined;

async function build(host: Host, seed: Record<string, Record<string, unknown>[]> = {}, env: Partial<Env> = {}) {
  memory = memoryOwner({ hosts: [host as unknown as Record<string, unknown>], ...seed });
  const fullEnv = { ...loadTestEnv(), MCP_OPERATOR_TOKEN: OPERATOR, ...env } as Env;
  app = Fastify({ logger: false });
  app.addHook('onRequest', (_req, _reply, done) => withOwnerRequestScope(done));
  installOwnerResponseBoundary(app, memory.owner);
  await app.register(envelopePlugin);
  await app.register(makeClientIpPlugin(fullEnv));
  await app.register(makeAuthHostPlugin(memory.db, fullEnv));
  await registerMcpRoutes(app, { db: memory.db, env: fullEnv, keyring: testKeyring() });
  const auth = createHostAuthService({ db: memory.db, env: fullEnv });
  app.get('/auth-decision', async (req) => ({ id: (await auth.authenticate(req)).id }));
  app.get('/content', { preHandler: app.requireHost }, async () => ({ ok: true }));
  app.get('/wrapper/v2/probe', { preHandler: app.requireHost }, async () => ({ ok: true }));
  await app.ready();
}

async function call(url: string, remoteAddress: string, headers: Record<string, string> = { 'x-api-key': KEY }) {
  const response = await app!.inject({
    method: url === '/mcp' ? 'POST' : 'GET', url, remoteAddress, headers,
    ...(url === '/mcp' ? { payload: { jsonrpc: '2.0', id: 1, method: 'ping' } } : {}),
  });
  const body = response.json() as { code?: string; error?: { code?: string } };
  return { status: response.statusCode, code: body.code ?? body.error?.code ?? null, body: response.payload };
}

const storedHost = () => memory!.state.snapshot().hosts.get(7)!;

beforeEach(() => {
  dnsMock.resolve4.mockReset().mockResolvedValue([]);
  dnsMock.resolve6.mockReset().mockResolvedValue([]);
  dnsMock.reverse.mockReset().mockResolvedValue([]);
});
afterEach(async () => {
  await app?.close();
  memory?.close();
  app = memory = undefined;
});

describe('one host decision on /auth, /mcp and requireHost', () => {
  const cases: Array<[string, Partial<Host>, string, Partial<Env>, string | null]> = [
    ['admits the bound address', {}, HOME, {}, null],
    ['refuses another address', {}, AWAY, {}, 'ip_mismatch'],
    ['refuses the family the host is not bound on', {}, HOME6, {}, 'ip_mismatch'],
    ['admits both families of a dual-stack host', { ip6: HOME6 }, HOME6, {}, null],
    ['admits a roaming host from another address', { allowRoamingIps: 1 }, AWAY, {}, null],
    ['admits a host without a stored address', { ip4: null }, AWAY, {}, null],
    ['admits a runner bypass address', {}, AWAY, { AUTH_RUNNER_IP_BYPASS: true, AUTH_RUNNER_BYPASS_SUBNETS: '198.51.100.0/24' }, null],
    ['refuses an expired host', { expiresAt: iso(-HOUR) }, HOME, {}, 'host_expired'],
    ['refuses a host whose name does not resolve back', { reverseDnsMode: 1 }, HOME, {}, 'reverse_dns_failed'],
    ['admits an insecure host from another address in its window', { secure: 0, insecureEnabledUntil: new Date(Date.now() + HOUR) }, AWAY, {}, null],
  ];
  it.each(cases)('%s', async (_name, over, address, env, refusal) => {
    for (const route of ['/auth-decision', '/mcp', '/content']) {
      await build(hostRow(over), {}, env);
      const answer = await call(route, address);
      expect([route, answer.code]).toEqual([route, refusal]);
      expect(answer.status === 200).toBe(refusal === null);
      await app!.close();
    }
  });

  it('keeps the self-update routes reachable for a valid key of an active host', async () => {
    await build(hostRow({ secure: 0, reverseDnsMode: 1 }));
    expect((await call('/wrapper/v2/probe', AWAY)).status).toBe(200);
    expect((await call('/wrapper/v2/probe', AWAY, { 'x-api-key': 'sk-codex-wrong' })).status).toBe(401);
  });

  it('records the address of a host that has none and then holds it to it', async () => {
    await build(hostRow({ ip4: null }));
    expect((await call('/mcp', AWAY)).status).toBe(200);
    expect(storedHost().ip4).toBe(AWAY);
    expect((await call('/mcp', HOME)).code).toBe('ip_mismatch');
  });

  it('does not move the stored address of a roaming host', async () => {
    await build(hostRow({ allowRoamingIps: 1 }));
    expect((await call('/mcp', AWAY)).status).toBe(200);
    expect(storedHost().ip4).toBe(HOME);
  });

  it('ignores a forwarded address from an untrusted peer', async () => {
    await build(hostRow());
    const spoofed = { 'x-api-key': KEY, 'x-forwarded-for': HOME };
    expect((await call('/mcp', AWAY, spoofed)).code).toBe('ip_mismatch');
  });

  it('reads an address with a port from a trusted proxy as the address, and refuses one that names none', async () => {
    const proxy = '10.0.0.2';
    const forwarded = (hop: string) => ({ 'x-api-key': KEY, 'x-forwarded-for': hop });
    for (const route of ['/auth-decision', '/mcp', '/content']) {
      await build(hostRow(), {}, { TRUST_X_FORWARDED: true, TRUSTED_PROXY_CIDRS: '10.0.0.0/8' });
      expect([route, (await call(route, proxy, forwarded(`${HOME}:51234`))).status]).toEqual([route, 200]);
      // Before, `198.51.100.7:51234` had no address family and switched the binding off.
      expect([route, (await call(route, proxy, forwarded(`${AWAY}:51234`))).code]).toEqual([route, 'ip_mismatch']);
      expect([route, (await call(route, proxy, forwarded('not-an-address'))).code]).toEqual([route, 'ip_mismatch']);
      await app!.close();
    }
  });

  it('looks a confirmed name up once for a run of calls', async () => {
    dnsMock.resolve4.mockResolvedValue([HOME]);
    dnsMock.reverse.mockResolvedValue(['box.example.test']);
    await build(hostRow({ reverseDnsMode: 1 }));
    for (let i = 0; i < 3; i++) expect((await call('/mcp', HOME)).status).toBe(200);
    expect(dnsMock.reverse).toHaveBeenCalledTimes(1);
  });
});

describe('insecure hosts on /mcp', () => {
  const bearer = { authorization: `Bearer ${TOKEN}` };

  it.each(['codex', 'claude', 'grok', 'kimi'])(
    'keeps a running %s session working after the window closed, by token and by key',
    async (engine) => {
      await build(hostRow({ secure: 0 }), { mcpSessionTokens: [session()] });
      expect((await call('/mcp', HOME, { ...bearer, 'x-engine': engine })).status).toBe(200);
      expect((await call('/mcp', HOME, { 'x-api-key': KEY, 'x-engine': engine })).status).toBe(200);
    },
  );

  it('holds a session token to the address of its host', async () => {
    await build(hostRow({ secure: 0 }), { mcpSessionTokens: [session()] });
    expect((await call('/mcp', AWAY, bearer)).code).toBe('ip_mismatch');
  });

  it('refuses the key with the window closed and no live session, without asking for approval', async () => {
    await build(hostRow({ secure: 0 }), { mcpSessionTokens: [session(-1000)] });
    const answer = await call('/mcp', HOME);
    expect(answer).toMatchObject({ status: 423, code: 'insecure_window_closed' });
    expect(answer.body).toContain('window is closed');
    expect(memory!.state.snapshot().table('insecureAuthRequests').all()).toHaveLength(0);
  });

  it('opens on a domain allow and does not extend an open window', async () => {
    const allow = { id: 1, domain: 'example.test', windowMinutes: 10, enabledUntil: null, revokedAt: null, createdAt: iso(0), updatedAt: iso(0) };
    await build(hostRow({ secure: 0 }), { insecureDomainAllows: [allow] });
    expect((await call('/mcp', HOME)).status).toBe(200);
    const opened = storedHost().insecureEnabledUntil;
    expect(opened).not.toBeNull();
    expect((await call('/mcp', HOME)).status).toBe(200);
    expect(storedHost().insecureEnabledUntil).toEqual(opened);
  });
});

describe('operator bearer on /mcp', () => {
  it('selects a host by its key from the operator machine, but not an expired one', async () => {
    const headers = { authorization: `Bearer ${OPERATOR}`, 'x-api-key': KEY };
    await build(hostRow());
    expect((await call('/mcp', AWAY, headers)).status).toBe(200);
    await app!.close();
    await build(hostRow({ expiresAt: iso(-HOUR) }));
    expect((await call('/mcp', AWAY, headers)).code).toBe('host_expired');
  });
});

describe('a refusal is visible to the operator', () => {
  it('writes one audit entry per host and cause, without the key', async () => {
    await build(hostRow());
    for (let i = 0; i < 5; i++) await call('/mcp', AWAY);
    await call('/content', AWAY);
    await vi.waitFor(() => expect(persisted(memory!.fake, logs)).toHaveLength(1));
    const [entry] = persisted(memory!.fake, logs);
    expect(entry).toMatchObject({ hostId: 7, action: 'host.access_refused' });
    expect(JSON.parse(String(entry!.details))).toEqual({ fqdn: 'box.example.test', code: 'ip_mismatch', ip: AWAY, route: '/mcp' });
    expect(JSON.stringify(entry)).not.toContain(KEY);
  });
});

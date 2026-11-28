import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerAdminAccountsRoutes } from '../../../src/routes/admin/accounts/index.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { registerCapabilityStack } from '../../helpers/capability-stack.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { providerAccounts } from '../../../src/db/schema.js';

const LOGIN_URL = 'http://auth-login.test:8080';
const CLAUDE_URL = 'https://claude.ai/oauth/authorize?z-Q2xhdWRlRml4dHVyZU5vdEFSZWFsQ2hhbGxlbmdlMDE';

const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  vi.unstubAllGlobals();
});

/** A sidecar that answers every attempt with a Claude prompt and never finishes. */
function stubSidecar() {
  const calls: Array<{ method: string; path: string; auth: string | null }> = [];
  const started = new Set<string>();
  const view = (id: string) => ({
    attempt_id: id,
    engine: 'claude',
    state: 'awaiting_user',
    version: 1,
    sign_in: { url: CLAUDE_URL, user_code: null, needs_code: true, code_expires_at: null },
    input_problem: null,
    failure: null,
    collected: false,
    created_at: '2026-11-28T20:00:00Z',
    user_deadline_at: '2026-11-28T20:15:00Z',
    retention_deadline_at: null,
    transcript: [CLAUDE_URL],
  });
  const fetchStub = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    calls.push({ method, path: url.pathname, auth: headers.get('x-login-auth') });
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (url.origin !== LOGIN_URL) return json({ status: 'ok', reachable: true });
    if (url.pathname === '/health') {
      return json({
        engines: {
          claude: { available: true, version: '2.1.330' },
          codex: { available: true, version: '0.171.0' },
          grok: { available: false, version: '1.0.92', reason: 'not_available_yet' },
          kimi: { available: false, version: '2.7.2', reason: 'not_available_yet' },
        },
        max_attempts: 4,
        secret_configured: true,
        attempts: [...started],
      });
    }
    if (method === 'POST' && url.pathname === '/logins') {
      const body = JSON.parse(String(init?.body)) as { attempt_id: string };
      started.add(body.attempt_id);
      return json({ ...view(body.attempt_id), state: 'starting', version: 0, sign_in: null }, 201);
    }
    const id = decodeURIComponent(url.pathname.split('/')[2] ?? '');
    if (method === 'DELETE') {
      started.delete(id);
      return json({ attempt_id: id, state: 'cancelled' });
    }
    if (method === 'GET') {
      // Hold the long-poll briefly so the background loop does not spin.
      await new Promise((resolve) => setTimeout(resolve, 10));
      return json(view(id));
    }
    return json({ detail: { code: 'input_not_expected' } }, 409);
  });
  vi.stubGlobal('fetch', fetchStub);
  return { calls };
}

async function build(role: string | null, options: { configured?: boolean } = {}) {
  const db = createDbFake();
  db.tables.set(providerAccounts, [
    { id: 3, engine: 'claude', label: 'ops@example.com', state: 'enabled', identityKey: null, createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z' },
  ]);
  const app = Fastify();
  apps.push(app);
  await app.register(envelopePlugin);
  await registerCapabilityStack(app, { role });
  await registerAdminAccountsRoutes(app, {
    db: db as never,
    keyring: testKeyring(),
    env: {
      AUTH_RUNNER_URL: 'https://runner.example/verify',
      AUTH_RUNNER_TIMEOUT: 2,
      STATIC_ROOT: '',
      ...(options.configured === false ? {} : { AUTH_LOGIN_URL: LOGIN_URL, AUTH_LOGIN_SHARED_SECRET: 'test-login-secret' }),
    } as never,
  });
  return { app, db };
}

describe('admin console sign-in routes', () => {
  it('requires auth.login for every attempt route and lets a viewer read the overview', async () => {
    stubSidecar();
    const anonymous = await build(null);
    expect((await anonymous.app.inject({ method: 'GET', url: '/admin/accounts/logins' })).statusCode).toBe(401);

    const viewer = await build('viewer');
    const overview = await viewer.app.inject({ method: 'GET', url: '/admin/accounts/logins' });
    expect(overview.statusCode).toBe(200);
    expect(overview.headers['cache-control']).toBe('no-store');
    const id = `aaaaaaaaaaaa-${'0'.repeat(32)}`;
    for (const [method, url, payload] of [
      ['POST', '/admin/accounts/logins', { mode: 'renew', account_id: 3 }],
      ['GET', `/admin/accounts/logins/${id}`, undefined],
      ['POST', `/admin/accounts/logins/${id}/code`, { code: 'a#b' }],
      ['POST', `/admin/accounts/logins/${id}/retry`, {}],
      ['DELETE', `/admin/accounts/logins/${id}`, undefined],
    ] as const) {
      const response = await viewer.app.inject({ method, url, payload });
      expect(response.statusCode, `${method} ${url}`).toBe(403);
      expect(response.json().required_capability).toBe('auth.login');
    }
  });

  it('starts, shows and cancels an attempt for a fleet operator without caching any answer', async () => {
    const { calls } = stubSidecar();
    const { app } = await build('fleet_operator');
    const start = await app.inject({ method: 'POST', url: '/admin/accounts/logins', payload: { mode: 'renew', account_id: 3 } });
    expect(start.statusCode).toBe(201);
    expect(start.headers['cache-control']).toBe('no-store');
    const attempt = start.json() as { attempt_id: string; state: string; account_id: number; engine: string };
    expect(attempt).toMatchObject({ mode: 'renew', engine: 'claude', account_id: 3, account_label: 'ops@example.com' });

    let shown: { state: string; sign_in: { url: string; login_hint: string | null } | null } = { state: '', sign_in: null };
    for (let i = 0; i < 100 && shown.state !== 'awaiting_user'; i += 1) {
      const view = await app.inject({ method: 'GET', url: `/admin/accounts/logins/${attempt.attempt_id}` });
      expect(view.headers['cache-control']).toBe('no-store');
      shown = view.json();
      if (shown.state !== 'awaiting_user') await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(shown.sign_in).toMatchObject({ url: CLAUDE_URL, login_hint: 'ops@example.com' });

    const again = await app.inject({ method: 'POST', url: '/admin/accounts/logins', payload: { mode: 'renew', account_id: 3 } });
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe('login_in_progress');

    const listing = await app.inject({ method: 'GET', url: '/admin/accounts/logins' });
    expect(listing.json().attempts).toEqual([expect.objectContaining({ attempt_id: attempt.attempt_id, mine: true })]);
    expect(listing.payload).not.toContain('claude.ai');

    const cancel = await app.inject({ method: 'DELETE', url: `/admin/accounts/logins/${attempt.attempt_id}` });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json().state).toBe('cancelled');
    expect(calls.some((c) => c.method === 'DELETE' && c.path === `/logins/${attempt.attempt_id}`)).toBe(true);
    expect(calls.filter((c) => c.path.startsWith('/logins')).every((c) => c.auth === 'test-login-secret')).toBe(true);
  });

  it('validates bodies, reports an earlier process as interrupted, and an unconfigured sidecar', async () => {
    stubSidecar();
    const { app } = await build('admin');
    for (const payload of [
      { mode: 'renew' },
      { mode: 'add', engine: 'claude', login_hint: 'not-an-email' },
      { mode: 'add', engine: 'nope' },
      { mode: 'renew', account_id: 3, extra: true },
    ]) {
      const response = await app.inject({ method: 'POST', url: '/admin/accounts/logins', payload });
      expect(response.statusCode, JSON.stringify(payload)).toBeGreaterThanOrEqual(400);
      expect(response.statusCode).toBeLessThan(500);
    }
    const grok = await app.inject({ method: 'POST', url: '/admin/accounts/logins', payload: { mode: 'add', engine: 'grok' } });
    expect(grok.statusCode).toBe(422);
    expect(grok.json().code).toBe('login_engine_unavailable');

    const foreign = `bbbbbbbbbbbb-${'0'.repeat(32)}`;
    const interrupted = await app.inject({ method: 'GET', url: `/admin/accounts/logins/${foreign}` });
    expect(interrupted.statusCode).toBe(200);
    expect(interrupted.json()).toMatchObject({ attempt_id: foreign, state: 'interrupted', failure: { code: 'interrupted' }, sign_in: null });

    const unconfigured = await build('admin', { configured: false });
    const overview = await unconfigured.app.inject({ method: 'GET', url: '/admin/accounts/logins' });
    expect(overview.json()).toMatchObject({
      service: { configured: false, reachable: false },
      engines: { claude: { available: false, reason: 'service_unavailable' } },
    });
    const start = await unconfigured.app.inject({ method: 'POST', url: '/admin/accounts/logins', payload: { mode: 'add', engine: 'claude' } });
    expect(start.statusCode).toBe(503);
    expect(start.json().code).toBe('login_service_unreachable');
  });
});

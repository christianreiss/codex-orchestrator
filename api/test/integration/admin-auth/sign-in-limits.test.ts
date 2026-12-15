import { beforeAll, describe, expect, it, vi } from 'vitest';
import { buildAdminTestApp } from '../../helpers/build-admin-app.js';
import { hash } from '../../../src/security/password.js';
import { ownerRuntimeFor } from '../../../src/control-plane/state/runtime.js';
import { adminPasswordResets, adminWebauthnChallenges, logs } from '../../../src/db/schema.js';
import { MAX_OPEN_RESETS } from '../../../src/services/admin-password.js';
import { forwardedHeaderProblems, resetForwardedHeaderProblems } from '../../../src/http/plugins/client-ip.js';
import type { Env } from '../../../src/env.js';

const PASSWORD = 'password-long-enough';
const ATTACKER = '198.51.100.7';
const OPERATOR = '203.0.113.5';
const now = new Date().toISOString();
let passwordHash: string;
beforeAll(async () => {
  passwordHash = await hash(PASSWORD);
});

async function setup(names = ['owner', 'second'], inactive: string[] = [], env: Partial<Env> = {}) {
  const { app, add, addUser, addPasskey, db, rows } = await buildAdminTestApp(env);
  for (const username of names) addUser({ username, passwordHash, active: inactive.includes(username) ? 0 : 1 });
  const post = async (url: string, payload: object, remoteAddress = ATTACKER, headers: Record<string, string> = {}) => {
    const r = await app.inject({ method: 'POST', url: `/admin/auth/${url}`, payload, remoteAddress, headers });
    return { status: r.statusCode, body: r.json() as Record<string, unknown>, headers: r.headers };
  };
  const login = (username: string, password: string, from?: string, headers?: Record<string, string>) =>
    post('login', { username, password }, from, headers);
  const failures = () => rows(logs).filter((log) => log.action === 'admin.login_failed');
  return { add, app, db, failures, passkey: addPasskey, post, login, rows };
}
type Options = { allowCredentials: Array<{ id: string; transports: string[] }>; challenge: string };

describe('password sign-in', () => {
  it('stops an address after ten failures and lets the operator in from another', async () => {
    const { login, failures } = await setup();
    const codes = [];
    for (let i = 0; i < 12; i++) codes.push((await login('owner', 'wrong-password')).status);
    expect(codes).toEqual([...Array<number>(10).fill(401), 429, 429]);
    const refused = await login('owner', PASSWORD);
    expect(refused).toMatchObject({ status: 429, body: { code: 'too_many_attempts' } });
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    expect((await login('owner', PASSWORD, OPERATOR)).status).toBe(200);
    await vi.waitFor(() => expect(failures()).toHaveLength(11));
  });

  it('does not let parallel guesses pass together', async () => {
    const { login } = await setup();
    const codes = await Promise.all(Array.from({ length: 14 }, () => login('owner', 'wrong-password').then((r) => r.status)));
    expect(codes.filter((code) => code === 401)).toHaveLength(10);
  });

  it('logs each failure with its address, and a name only if it is an account', async () => {
    const { login, failures } = await setup();
    await login(' Owner', 'wrong-password');
    await login('my-secret-password', 'x');
    await vi.waitFor(() => expect(failures()).toHaveLength(2));
    const details = failures().map((log) => JSON.parse(log.details!) as Record<string, unknown>);
    const common = { code: 'invalid_credentials', ip: ATTACKER, route: '/admin/auth/login' };
    expect(details).toContainEqual({ ...common, username: 'owner', known_user: true });
    expect(details).toContainEqual({ ...common, username: null, known_user: false });
  });

  it('answers unknown, inactive and passkey accounts like a wrong password', async () => {
    const { login, passkey } = await setup(['owner', 'gone', 'keyed'], ['gone']);
    passkey(3);
    const answers = [];
    for (const name of ['owner', 'gone', 'keyed', 'nobody']) answers.push((({ status, body }) => ({ status, body }))(await login(name, 'wrong-password')));
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    expect(answers[0]!.status).toBe(401);
    expect((await login('keyed', PASSWORD)).body.code).toBe('passkey_required');
  });

  it('checks a password hash for an unknown name too', async () => {
    const { login } = await setup();
    const time = async (name: string) => {
      const took: number[] = [];
      for (let i = 0; i < 5; i++) {
        const start = performance.now();
        await login(name, 'wrong-password');
        took.push(performance.now() - start);
      }
      return took.sort((a, b) => a - b)[2]!;
    };
    await time('warm-up');
    expect(await time('nobody')).toBeGreaterThan((await time('owner')) * 0.3);
  });
});

describe('behind a proxy that is not trusted', () => {
  // Every client reaches the API through one proxy, so all of them arrive with
  // its address; the address the proxy forwards is ignored.
  const PROXY = '172.30.0.1';
  const forwarded = (client: string) => ({ 'x-forwarded-for': client });

  it('keeps the operators able to sign in when one client fails thirty times', async () => {
    resetForwardedHeaderProblems();
    const { login, post } = await setup();
    for (let i = 0; i < 30; i++) expect((await login(`guess-${i}`, 'wrong-password', PROXY, forwarded(ATTACKER))).status).toBe(401);
    expect((await login('guess-30', 'wrong-password', PROXY, forwarded(ATTACKER))).status).toBe(401);
    expect((await login('owner', PASSWORD, PROXY, forwarded(OPERATOR))).status).toBe(200);
    for (let i = 0; i < 70; i++) expect((await post('login/method', { username: 'owner' }, PROXY, forwarded(ATTACKER))).status).toBe(200);
    expect(forwardedHeaderProblems()).toEqual([expect.stringContaining('outside TRUSTED_PROXY_CIDRS')]);
  }, 60_000);

  it('recognises a proxy by any header it adds, not only X-Forwarded-For', async () => {
    const { login } = await setup();
    const proto = { 'x-forwarded-proto': 'https' };
    for (let i = 0; i < 31; i++) expect((await login(`guess-${i}`, 'wrong-password', PROXY, proto)).status).toBe(401);
    expect((await login('owner', PASSWORD, PROXY, { via: '1.1 proxy' })).status).toBe(200);
  }, 60_000);

  it('still stops ten wrong passwords for one account', async () => {
    const { login } = await setup();
    const codes = [];
    for (let i = 0; i < 11; i++) codes.push((await login('owner', 'wrong-password', PROXY, forwarded(ATTACKER))).status);
    expect(codes).toEqual([...Array<number>(10).fill(401), 429]);
  }, 60_000);

  it('keeps the address-wide limits for a client that sends no forwarded header', async () => {
    resetForwardedHeaderProblems();
    const { login } = await setup();
    for (let i = 0; i < 30; i++) expect((await login(`guess-${i}`, 'wrong-password')).status).toBe(401);
    expect((await login('owner', PASSWORD)).status).toBe(429);
    expect(forwardedHeaderProblems()).toEqual([]);
  }, 60_000);
});

describe('behind a trusted proxy that writes ports', () => {
  it('counts the address, not each connection', async () => {
    const { login, failures } = await setup(['owner'], [], { TRUST_X_FORWARDED: true, TRUSTED_PROXY_CIDRS: '172.30.0.0/16' });
    const codes = [];
    for (let port = 40000; port < 40011; port++)
      codes.push((await login('owner', 'wrong-password', '172.30.0.1', { 'x-forwarded-for': `${ATTACKER}:${port}` })).status);
    expect(codes).toEqual([...Array<number>(10).fill(401), 429]);
    await vi.waitFor(() => expect(failures().length).toBeGreaterThan(0));
    expect(JSON.parse(failures()[0]!.details!)).toMatchObject({ ip: ATTACKER });
  }, 60_000);
});

describe('what a name offers', () => {
  it('is the same for every name', async () => {
    const { post, passkey } = await setup();
    passkey(1);
    for (const username of ['owner', 'second', 'nobody'])
      expect((await post('login/method', { username })).body.methods).toEqual(['passkey', 'password']);
  });

  it('gives every name passkey options that look alike and stay the same', async () => {
    const { post, passkey, rows } = await setup();
    const real = passkey(1);
    const options = async (username: string) => (await post('passkey/login/options', { username })).body as unknown as Options;
    expect((await options('owner')).allowCredentials.map((c) => c.id)).toEqual([real]);
    for (const name of ['second', 'nobody']) {
      const [first, again] = [await options(name), await options(name)];
      expect(first.allowCredentials).toEqual(again.allowCredentials);
      expect(first.allowCredentials).toHaveLength(1);
      expect(first.allowCredentials[0]!.id).toHaveLength(real.length);
      expect(first.allowCredentials[0]!.id).not.toBe(real);
      expect(first.allowCredentials[0]!.transports).toEqual(['internal', 'hybrid']);
    }
    expect((await options('second')).allowCredentials).not.toEqual((await options('nobody')).allowCredentials);
    expect(rows(adminWebauthnChallenges).at(-1)?.userId).toBeNull();
  });

  it('answers a failed assertion alike for a real and an invented credential', async () => {
    const { post, passkey } = await setup();
    passkey(1);
    const answers = [];
    for (const username of ['owner', 'nobody']) {
      const options = (await post('passkey/login/options', { username })).body as unknown as Options;
      const id = options.allowCredentials[0]!.id;
      const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const response = {
        id, rawId: id, type: 'public-key', clientExtensionResults: {},
        response: { clientDataJSON: encode({ type: 'webauthn.get', challenge: options.challenge, origin: 'http://localhost' }), authenticatorData: 'AAAA', signature: 'AAAA' },
      };
      const { status, body } = await post('passkey/login', { response });
      answers.push({ status, body });
    }
    expect(answers[0]).toEqual(answers[1]);
    expect(answers[0]).toMatchObject({ status: 401, body: { code: 'invalid_credentials' } });
  });

  it('means the only active user whatever the name', async () => {
    const { post, passkey } = await setup(['owner']);
    const real = passkey(1);
    for (const payload of [{}, { username: 'owner' }, { username: 'nobody' }])
      expect(((await post('passkey/login/options', payload)).body as unknown as Options).allowCredentials[0]!.id).toBe(real);
  });
});

describe('password reset', () => {
  it('keeps at most three open links per user and always answers the same', async () => {
    const { add, post, rows } = await setup();
    // An expired link does not count.
    add(adminPasswordResets, { userId: 1, tokenHash: 'a'.repeat(64), expiresAt: now, usedAt: null, createdAt: now });
    const answers = new Set<string>();
    for (let i = 0; i < 6; i++) {
      for (const username of ['owner', 'nobody']) answers.add(JSON.stringify((await post('password/request', { username })).body));
      await vi.waitFor(() => expect(rows(adminPasswordResets)).toHaveLength(1 + Math.min(i + 1, MAX_OPEN_RESETS)));
    }
    expect(answers.size).toBe(1);
  });

  it('stores the link and its mail together, after answering', async () => {
    const { db, post } = await setup();
    const state = ownerRuntimeFor(db)!.state;
    expect(await post('password/request', { username: 'owner' })).toMatchObject({ status: 200, body: { delivered: true } });
    await vi.waitFor(() => expect(state.snapshot().table('adminPasswordResets').size).toBe(1));
    expect(state.snapshot().table('controlPlaneOutbox').all().map((row) => row.kind)).toEqual(['admin.password.reset.email']);
  });

  it('counts and logs wrong reset tokens', async () => {
    const { post, failures } = await setup();
    const reset = { token: 'guess', new_password: PASSWORD, confirm_password: PASSWORD };
    expect((await post('password/reset', reset)).body.code).toBe('reset_token_invalid');
    await vi.waitFor(() => expect(failures()).toHaveLength(1));
  });
});

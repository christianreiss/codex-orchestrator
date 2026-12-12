import { beforeAll, describe, expect, it, vi } from 'vitest';
import { buildAdminTestApp } from '../../helpers/build-admin-app.js';
import { hash } from '../../../src/security/password.js';
import { sha256 } from '../../../src/security/hash.js';
import { MAX_OPEN_RESETS } from '../../../src/services/admin-password.js';

const PASSWORD = 'password-long-enough';
const ATTACKER = '198.51.100.7';
const OPERATOR = '203.0.113.5';
const now = new Date().toISOString();
let passwordHash: string;
beforeAll(async () => {
  passwordHash = await hash(PASSWORD);
});

async function setup(names = ['owner', 'second']) {
  const { app, store } = await buildAdminTestApp({ ENCRYPTION_ACTIVE_KEY: 'test-key' } as never);
  names.forEach((username, i) =>
    store.users.push({
      id: i + 1, name: username, username, email: `${username}@example.test`, passwordHash,
      accessLevel: 'owner', active: 1, lastLoginAt: null, createdAt: now, updatedAt: now,
    }),
  );
  const passkey = (userId: number, bytes = 20) => {
    const credentialId = Buffer.alloc(bytes, userId).toString('base64url');
    store.passkeys.push({
      id: store.passkeys.length + 1, userId, credentialId, credentialIdHash: sha256(Buffer.alloc(bytes, userId)),
      publicKeyPem: 'cose:test', coseAlg: -7, signCount: 0, name: 'key', transports: 'internal,hybrid', aaguid: null,
      createdAt: now, lastUsedAt: null,
    });
    return credentialId;
  };
  const post = async (url: string, payload: object, remoteAddress = ATTACKER) => {
    const r = await app.inject({ method: 'POST', url: `/admin/auth/${url}`, payload, remoteAddress });
    return { status: r.statusCode, body: r.json() as Record<string, unknown>, headers: r.headers };
  };
  const login = (username: string, password: string, from?: string) => post('login', { username, password }, from);
  return { app, store, passkey, post, login };
}
type Options = { allowCredentials: Array<{ id: string; transports: string[] }>; challenge: string };

describe('password sign-in', () => {
  it('stops an address after ten failures and lets the operator in from another', async () => {
    const { login, store } = await setup();
    const codes = [];
    for (let i = 0; i < 12; i++) codes.push((await login('owner', 'wrong-password')).status);
    expect(codes).toEqual([...Array<number>(10).fill(401), 429, 429]);
    const refused = await login('owner', PASSWORD);
    expect(refused).toMatchObject({ status: 429, body: { code: 'too_many_attempts' } });
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    expect((await login('owner', PASSWORD, OPERATOR)).status).toBe(200);
    await vi.waitFor(() => expect(store.logs).toHaveLength(11));
  });

  it('does not let parallel guesses pass together', async () => {
    const { login } = await setup();
    const codes = await Promise.all(Array.from({ length: 14 }, () => login('owner', 'wrong-password').then((r) => r.status)));
    expect(codes.filter((code) => code === 401)).toHaveLength(10);
  });

  it('logs each failure with its address, and a name only if it is an account', async () => {
    const { login, store } = await setup();
    await login(' Owner', 'wrong-password');
    await login('my-secret-password', 'x');
    await vi.waitFor(() => expect(store.logs).toHaveLength(2));
    expect(store.logs.every((log) => log.action === 'admin.login_failed')).toBe(true);
    const details = store.logs.map((log) => JSON.parse(log.details!) as Record<string, unknown>);
    const common = { code: 'invalid_credentials', ip: ATTACKER, route: '/admin/auth/login' };
    expect(details).toContainEqual({ ...common, username: 'owner', known_user: true });
    expect(details).toContainEqual({ ...common, username: null, known_user: false });
  });

  it('answers unknown, inactive and passkey accounts like a wrong password', async () => {
    const { login, store, passkey } = await setup(['owner', 'gone', 'keyed']);
    store.users[1]!.active = 0;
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

describe('what a name offers', () => {
  it('is the same for every name', async () => {
    const { post, passkey } = await setup();
    passkey(1);
    for (const username of ['owner', 'second', 'nobody'])
      expect((await post('login/method', { username })).body.methods).toEqual(['passkey', 'password']);
  });

  it('gives every name passkey options that look alike and stay the same', async () => {
    const { post, passkey, store } = await setup();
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
    expect(store.challenges.at(-1)?.userId).toBeNull();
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
    const { post, store } = await setup();
    const answers = new Set<string>();
    for (let i = 0; i < 6; i++) {
      for (const username of ['owner', 'nobody']) answers.add(JSON.stringify((await post('password/request', { username })).body));
      await vi.waitFor(() => expect(store.passwordResets.length).toBe(Math.min(i + 1, MAX_OPEN_RESETS)));
    }
    expect(answers.size).toBe(1);
    store.passwordResets[0]!.expiresAt = now;
    await post('password/request', { username: 'owner' });
    await vi.waitFor(() => expect(store.passwordResets).toHaveLength(MAX_OPEN_RESETS + 1));
  });

  it('counts and logs wrong reset tokens', async () => {
    const { post, store } = await setup();
    const reset = { token: 'guess', new_password: PASSWORD, confirm_password: PASSWORD };
    expect((await post('password/reset', reset)).body.code).toBe('reset_token_invalid');
    await vi.waitFor(() => expect(store.logs).toHaveLength(1));
  });
});

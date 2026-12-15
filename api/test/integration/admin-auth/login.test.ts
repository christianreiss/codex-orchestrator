import { describe, it, expect, vi } from 'vitest';
import bcrypt from 'bcryptjs';
import {
  adminPasskeys,
  adminPasswordResets,
  adminSessions,
  adminUsers,
  adminWebauthnChallenges,
  companionDevices,
  companionPairings,
  connectorRecords,
} from '../../../src/db/schema.js';
import { buildAdminTestApp } from '../../helpers/build-admin-app.js';
import { hash as argonHash, verify as verifyPassword } from '../../../src/security/password.js';
import { sha256Hex } from '../../../src/security/hash.js';

describe('POST /admin/auth/login', () => {
  it('rejects unknown usernames with 401', async () => {
    const { app } = await buildAdminTestApp();
    const r = await app.inject({
      method: 'POST',
      url: '/admin/auth/login',
      payload: { username: 'nobody', password: 'irrelevant' },
    });
    expect(r.statusCode).toBe(401);
    const body = JSON.parse(r.payload) as { status: string; code?: string };
    expect(body.status).toBe('error');
    expect(body.code).toBe('invalid_credentials');
    await app.close();
  });

  it('rejects empty passwords with 401', async () => {
    const { app } = await buildAdminTestApp();
    const r = await app.inject({
      method: 'POST',
      url: '/admin/auth/login',
      payload: { username: 'user', password: '' },
    });
    expect(r.statusCode).toBe(401);
    await app.close();
  });

  it('logs the user in with an argon2 hash + sets HttpOnly cookie', async () => {
    const { app, env, rows, addUser } = await buildAdminTestApp();
    const passwordHash = await argonHash('password-long-enough');
    addUser({ passwordHash });
    const r = await app.inject({
      method: 'POST',
      url: '/admin/auth/login',
      payload: { username: 'owner', password: 'password-long-enough' },
    });
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload) as { status: string; user: { username: string } };
    expect(body.status).toBe('ok');
    expect(body.user.username).toBe('owner');
    const setCookie = r.headers['set-cookie'];
    expect(String(setCookie)).toContain(env.ADMIN_SESSION_COOKIE);
    expect(String(setCookie).toLowerCase()).toContain('httponly');
    expect(rows(adminSessions).length).toBe(1);
    await app.close();
  });

  it('logs the user in with a legacy bcrypt hash and rehashes to argon2', async () => {
    const { app, rows, addUser } = await buildAdminTestApp();
    const password = 'password-long-enough';
    const passwordHash = bcrypt.hashSync(password, 8);
    addUser({ passwordHash });
    const r = await app.inject({
      method: 'POST',
      url: '/admin/auth/login',
      payload: { username: 'owner', password },
    });
    expect(r.statusCode).toBe(200);
    // The stored hash should have been rotated to argon2id.
    expect(rows(adminUsers)[0]?.passwordHash.startsWith('$argon2id$')).toBe(true);
    await app.close();
  });
});

describe('POST /admin/auth/login/method', () => {
  it('offers only a password while nobody has a passkey', async () => {
    const { app, addUser } = await buildAdminTestApp();
    addUser();
    const r = await app.inject({
      method: 'POST',
      url: '/admin/auth/login/method',
      payload: { username: 'owner' },
    });
    expect(r.statusCode).toBe(200);
    expect((JSON.parse(r.payload) as { methods: string[] }).methods).toEqual(['password']);
    await app.close();
  });

  // D-1: without SMTP the reset link went nowhere while the page said it was sent.
  it('says whether a reset can be emailed, the same for every username', async () => {
    const answers = async (envPatch: Record<string, unknown>) => {
      const { app, addUser } = await buildAdminTestApp(envPatch);
      addUser();
      const read = async (username: string) => {
        const r = await app.inject({ method: 'POST', url: '/admin/auth/login/method', payload: { username } });
        return (JSON.parse(r.payload) as { password_reset?: string }).password_reset;
      };
      const status = await app.inject({ method: 'GET', url: '/admin/auth/status' });
      const result = [await read('owner'), await read('nobody'), (JSON.parse(status.payload) as { password_reset?: string }).password_reset];
      await app.close();
      return result;
    };
    expect(await answers({ SMTP_HOST: undefined })).toEqual(['unavailable', 'unavailable', 'unavailable']);
    expect(await answers({ SMTP_HOST: 'smtp.example.org' })).toEqual(['email', 'email', 'email']);
  });
});

describe('POST /admin/auth/passkey/login/options', () => {
  it('starts passkey login without a username when exactly one active user has a passkey', async () => {
    const { app, rows, addUser, addPasskey } = await buildAdminTestApp();
    addUser();
    const credentialId = addPasskey(1);

    const r = await app.inject({
      method: 'POST',
      url: '/admin/auth/passkey/login/options',
      payload: {},
    });

    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload) as { challenge?: string; allowCredentials?: Array<{ id: string }> };
    expect(body.challenge).toBeTruthy();
    expect(body.allowCredentials?.[0]?.id).toBe(credentialId);
    expect(rows(adminWebauthnChallenges)[0]?.userId).toBe(1);
    await app.close();
  });

  it('keeps the username requirement when more than one active user exists', async () => {
    const { app, rows, addUser } = await buildAdminTestApp();
    for (const username of ['owner', 'second']) addUser({ username });

    const r = await app.inject({
      method: 'POST',
      url: '/admin/auth/passkey/login/options',
      payload: {},
    });

    expect(r.statusCode).toBe(422);
    const body = JSON.parse(r.payload) as { code?: string };
    expect(body.code).toBe('validation_failed');
    expect(rows(adminWebauthnChallenges)).toHaveLength(0);
    await app.close();
  });
});

describe('POST /admin/auth/logout', () => {
  it('requires an authenticated session', async () => {
    const { app } = await buildAdminTestApp();
    const r = await app.inject({ method: 'POST', url: '/admin/auth/logout' });
    expect(r.statusCode).toBe(401);
    await app.close();
  });

  it('clears the session row + cookie when a valid session is present', async () => {
    const { app, rows, addUser, addSession } = await buildAdminTestApp();
    addUser();
    const cookie = addSession(1);
    expect(rows(adminSessions).length).toBe(1);
    const r = await app.inject({
      method: 'POST',
      url: '/admin/auth/logout',
      headers: { cookie },
    });
    expect(r.statusCode).toBe(200);
    expect(rows(adminSessions).length).toBe(0);
    await app.close();
  });
});

describe('admin password recovery', () => {
  it('issues a reset token for a matching email address', async () => {
    const { app, rows, addUser } = await buildAdminTestApp();
    addUser();

    const response = await app.inject({
      method: 'POST',
      url: '/admin/auth/password/request',
      payload: { email: 'owner@example.test' },
    });

    expect(response.statusCode).toBe(200);
    await vi.waitFor(() => expect(rows(adminPasswordResets)).toHaveLength(1));
    expect(rows(adminPasswordResets)[0]?.userId).toBe(1);
    await app.close();
  });

  it('consumes a reset token, updates the password, and expires existing sessions', async () => {
    const { app, rows, add, addUser, addPasskey, addSession } = await buildAdminTestApp();
    const token = 'single-use-reset-token';
    addUser({ passwordHash: await argonHash('old-password-long-enough') });
    add(adminPasswordResets, {
      userId: 1,
      tokenHash: sha256Hex(token),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      usedAt: null,
      createdAt: new Date().toISOString(),
    });
    addPasskey(1);
    addSession(1);

    const response = await app.inject({
      method: 'POST',
      url: '/admin/auth/password/reset',
      payload: {
        token,
        new_password: 'new-password-long-enough',
        confirm_password: 'new-password-long-enough',
      },
    });

    expect(response.statusCode).toBe(200);
    expect(rows(adminPasswordResets)[0]?.usedAt).toBeTruthy();
    expect(rows(adminSessions)).toHaveLength(0);
    expect(rows(adminPasskeys)).toHaveLength(0);
    await expect(verifyPassword(rows(adminUsers)[0]!.passwordHash, 'new-password-long-enough')).resolves.toMatchObject({ ok: true });
    await app.close();
  });
});

describe('GET /admin/auth/status', () => {
  it('reports has_users=false on an empty database', async () => {
    const { app } = await buildAdminTestApp();
    const r = await app.inject({ method: 'GET', url: '/admin/auth/status' });
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload) as { status: string; has_users: boolean; authenticated: boolean };
    expect(body.status).toBe('ok');
    expect(body.has_users).toBe(false);
    expect(body.authenticated).toBe(false);
    await app.close();
  });
});

describe('a new password ends what the old one handed out', () => {
  const later = () => new Date(Date.now() + 60 * 60_000).toISOString();
  const nowIso = () => new Date().toISOString();
  /** A paired phone, an open pairing code and a connector grant for each user. */
  function delegate(add: Awaited<ReturnType<typeof buildAdminTestApp>>['add'], users: number[]) {
    for (const userId of users) {
      add(companionDevices, {
        id: `device-${userId}`, userId, name: 'phone', tokenHash: sha256Hex(`device-${userId}`), fcmTokenEnc: 'sbox:v1:x',
        readSyncProtocol: 0, pushProtocol: 1, notifications: 1, eventCursor: 0, roomChangeCursor: 0, visibleSessionId: null,
        visibleUntil: null, createdAt: nowIso(), lastSeenAt: nowIso(), expiresAt: later(), revokedAt: null,
      });
      add(companionPairings, { tokenHash: sha256Hex(`pairing-${userId}`), userId, deviceId: null, expiresAt: later() });
      add(connectorRecords, {
        id: `grant:g${userId}`, kind: 'grant', bodyJson: JSON.stringify({ id: `g${userId}`, userId, clientId: 'c', provider: 'claude' }),
        createdAt: nowIso(), expiresAt: later(),
      });
    }
  }
  function expectEnded(rows: Awaited<ReturnType<typeof buildAdminTestApp>>['rows'], ended: number, kept: number) {
    const device = (userId: number) => rows(companionDevices).find((row) => row.userId === userId);
    expect(device(ended)).toMatchObject({ revokedAt: expect.any(String), fcmTokenEnc: null });
    expect(device(kept)).toMatchObject({ revokedAt: null });
    expect(rows(companionPairings).map((row) => row.userId)).toEqual([kept]);
    expect(rows(connectorRecords).map((row) => row.id)).toEqual([`grant:g${kept}`]);
  }

  it('on a reset link', async () => {
    const { app, rows, add, addUser } = await buildAdminTestApp();
    const token = 'reset-token-devices';
    addUser({ passwordHash: await argonHash('old-password-long-enough') });
    addUser({ username: 'other' });
    add(adminPasswordResets, { userId: 1, tokenHash: sha256Hex(token), expiresAt: later(), usedAt: null, createdAt: nowIso() });
    delegate(add, [1, 2]);
    const response = await app.inject({
      method: 'POST',
      url: '/admin/auth/password/reset',
      payload: { token, new_password: 'new-password-long-enough', confirm_password: 'new-password-long-enough' },
    });
    expect(response.statusCode).toBe(200);
    expectEnded(rows, 1, 2);
    await app.close();
  });

  it('on a change of your own password', async () => {
    const { app, rows, add, addUser, addSession } = await buildAdminTestApp();
    addUser({ passwordHash: await argonHash('old-password-long-enough') });
    addUser({ username: 'other' });
    delegate(add, [1, 2]);
    const response = await app.inject({
      method: 'POST',
      url: '/admin/auth/password/change',
      headers: { cookie: addSession(1) },
      payload: { current_password: 'old-password-long-enough', new_password: 'new-password-long-enough', confirm_password: 'new-password-long-enough' },
    });
    expect(response.statusCode).toBe(200);
    expectEnded(rows, 1, 2);
    await app.close();
  });

  it('on a password another admin sets', async () => {
    const { app, rows, add, addUser, addSession } = await buildAdminTestApp();
    addUser();
    addUser({ username: 'member', accessLevel: 'viewer' });
    delegate(add, [2, 1]);
    const response = await app.inject({
      method: 'POST',
      url: '/admin/users/2',
      headers: { cookie: addSession(1) },
      payload: { password: 'set-by-owner-long-enough' },
    });
    expect(response.statusCode).toBe(200);
    expectEnded(rows, 2, 1);
    await app.close();
  });
});

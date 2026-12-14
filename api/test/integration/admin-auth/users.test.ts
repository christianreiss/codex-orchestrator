import { describe, it, expect } from 'vitest';
import { adminSessions, adminUsers } from '../../../src/db/schema.js';
import { buildAdminTestApp } from '../../helpers/build-admin-app.js';
import { hash as argonHash } from '../../../src/security/password.js';
import { sha256Hex } from '../../../src/security/hash.js';

describe('GET /admin/users', () => {
  it('returns 401 without a session', async () => {
    const { app } = await buildAdminTestApp();
    const r = await app.inject({ method: 'GET', url: '/admin/users' });
    expect(r.statusCode).toBe(401);
    await app.close();
  });

  it('returns the user list when authenticated', async () => {
    const { app, addUser, addSession } = await buildAdminTestApp();
    const ownerId = addUser();
    const cookie = addSession(ownerId);
    const r = await app.inject({ method: 'GET', url: '/admin/users', headers: { cookie } });
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload) as { users: Array<{ username: string }> };
    expect(body.users.length).toBe(1);
    expect(body.users[0]?.username).toBe('owner');
    await app.close();
  });
});

describe('POST /admin/users', () => {
  it('allows creating the first user without a session (bootstrap)', async () => {
    const { app, rows } = await buildAdminTestApp();
    const r = await app.inject({
      method: 'POST',
      url: '/admin/users',
      payload: {
        name: 'Owner',
        username: 'owner',
        email: 'owner@example.test',
        password: 'password-long-enough',
        access_level: 'owner',
      },
    });
    expect(r.statusCode).toBe(200);
    expect(rows(adminUsers).length).toBe(1);
    await app.close();
  });

  it('rejects an unauthenticated create once a user exists', async () => {
    const { app, addUser } = await buildAdminTestApp();
    addUser();
    const r = await app.inject({
      method: 'POST',
      url: '/admin/users',
      payload: {
        name: 'Second',
        username: 'second',
        email: 'second@example.test',
        password: 'password-long-enough',
        access_level: 'viewer',
      },
    });
    expect(r.statusCode).toBe(401);
    await app.close();
  });

  it('serializes concurrent first-owner claims and creates exactly one owner', async () => {
    const { app, rows } = await buildAdminTestApp();
    const claim = (username: string) => app.inject({
      method: 'POST',
      url: '/admin/users',
      payload: {
        name: username,
        username,
        email: `${username}@example.test`,
        password: 'password-long-enough',
        access_level: 'owner',
      },
    });
    const responses = await Promise.all([claim('owner-one'), claim('owner-two')]);
    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    expect(rows(adminUsers)).toHaveLength(1);
    expect(rows(adminUsers)[0]?.accessLevel).toBe('owner');
    expect(rows(adminUsers)[0]?.active).toBe(1);
    await app.close();
  });

  it('returns 422 when validation fails (short password)', async () => {
    const { app, addUser, addSession } = await buildAdminTestApp();
    const ownerId = addUser();
    const cookie = addSession(ownerId);
    const r = await app.inject({
      method: 'POST',
      url: '/admin/users',
      headers: { cookie },
      payload: {
        name: 'Second',
        username: 'second',
        email: 'second@example.test',
        password: 'short',
        access_level: 'viewer',
      },
    });
    expect(r.statusCode).toBe(422);
    await app.close();
  });
});

describe('POST /admin/users/wipe', () => {
  it('requires a confirm:WIPE marker', async () => {
    const { app, addUser, addSession } = await buildAdminTestApp();
    const ownerId = addUser();
    const cookie = addSession(ownerId);
    const r = await app.inject({
      method: 'POST',
      url: '/admin/users/wipe',
      headers: { cookie },
      payload: { confirm: 'nope' },
    });
    expect(r.statusCode).toBe(422);
    const wrongType = await app.inject({
      method: 'POST',
      url: '/admin/users/wipe',
      headers: { cookie },
      payload: { confirm: 5 },
    });
    expect(wrongType.statusCode).toBe(422);
    await app.close();
  });

  it('preserves the actor and removes everyone else', async () => {
    const { app, rows, addUser, addSession } = await buildAdminTestApp();
    const ownerId = addUser();
    addUser({ username: 'other', accessLevel: 'viewer' });
    expect(rows(adminUsers).length).toBe(2);
    const cookie = addSession(ownerId);
    const r = await app.inject({
      method: 'POST',
      url: '/admin/users/wipe',
      headers: { cookie },
      payload: { confirm: 'WIPE' },
    });
    expect(r.statusCode).toBe(200);
    expect(rows(adminUsers).length).toBe(1);
    expect(rows(adminUsers)[0]?.username).toBe('owner');
    expect(r.json()).toMatchObject({ removed: 1 });
    await app.close();
  });

  it('removes other owners and admins too when an owner wipes', async () => {
    const { app, rows, addUser, addSession } = await buildAdminTestApp();
    const ownerId = addUser();
    addUser({ username: 'second-owner', accessLevel: 'owner' });
    addUser({ username: 'an-admin', accessLevel: 'admin' });
    const r = await app.inject({
      method: 'POST',
      url: '/admin/users/wipe',
      headers: { cookie: addSession(ownerId) },
      payload: { confirm: 'WIPE' },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ removed: 2 });
    expect(rows(adminUsers).map((u) => u.username)).toEqual(['owner']);
    await app.close();
  });

  it('refuses an admin, who could otherwise delete every owner', async () => {
    const { app, rows, addUser, addSession } = await buildAdminTestApp();
    addUser();
    const adminId = addUser({ username: 'an-admin', accessLevel: 'admin' });
    const r = await app.inject({
      method: 'POST',
      url: '/admin/users/wipe',
      headers: { cookie: addSession(adminId) },
      payload: { confirm: 'WIPE' },
    });
    expect(r.statusCode).toBe(403);
    expect(r.json()).toMatchObject({ code: 'owner_required' });
    expect(rows(adminUsers).map((u) => u.username).sort()).toEqual(['an-admin', 'owner']);
    await app.close();
  });
});

describe('DELETE /admin/users/:id', () => {
  it('refuses to delete the last admin', async () => {
    const { app, rows, addUser, addSession } = await buildAdminTestApp();
    const ownerId = addUser();
    const cookie = addSession(ownerId);
    const r = await app.inject({
      method: 'DELETE',
      url: `/admin/users/${ownerId}`,
      headers: { cookie },
    });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ code: 'last_admin' });
    expect(rows(adminUsers)).toHaveLength(1);
    await app.close();
  });
});

describe('POST /admin/auth/password/change', () => {
  it('rejects mismatched confirmation', async () => {
    const { app, addUser, addSession } = await buildAdminTestApp();
    const ownerId = addUser();
    const cookie = addSession(ownerId);
    const r = await app.inject({
      method: 'POST',
      url: '/admin/auth/password/change',
      headers: { cookie },
      payload: {
        current_password: 'password-long-enough',
        new_password: 'new-password-too',
        confirm_password: 'mismatched',
      },
    });
    expect(r.statusCode).toBe(422);
    await app.close();
  });

  it('changes the password and clears sibling sessions', async () => {
    const { app, rows, addUser, addSession } = await buildAdminTestApp();
    const ownerId = addUser({ passwordHash: await argonHash('password-long-enough') });
    const cookie = addSession(ownerId);
    // Second active session that should be cleared.
    addSession(ownerId);
    expect(rows(adminSessions).length).toBe(2);
    const r = await app.inject({
      method: 'POST',
      url: '/admin/auth/password/change',
      headers: { cookie },
      payload: {
        current_password: 'password-long-enough',
        new_password: 'brand-new-password-12',
        confirm_password: 'brand-new-password-12',
      },
    });
    expect(r.statusCode).toBe(200);
    // The current session (matching the request cookie) must survive; the
    // other one is gone.
    expect(rows(adminSessions).map((session) => session.tokenHash)).toEqual([sha256Hex(cookie.split('=')[1]!)]);
    await app.close();
  });
});

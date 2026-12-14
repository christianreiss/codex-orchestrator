import { describe, it, expect } from 'vitest';
import { adminSessions, adminUsers } from '../../../src/db/schema.js';
import { buildAdminTestApp } from '../../helpers/build-admin-app.js';
import { hash as argonHash } from '../../../src/security/password.js';
import { CAPABILITIES, ROLE_CAPABILITIES } from '../../../src/security/capabilities.js';
import { sha256Hex } from '../../../src/security/hash.js';
import { administrationTools, requireTool, type ToolContext } from '../../../src/services/chatty/tools.js';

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

describe('GET /admin/users/roles', () => {
  it('returns 401 without a session', async () => {
    const { app } = await buildAdminTestApp();
    const r = await app.inject({ method: 'GET', url: '/admin/users/roles' });
    expect(r.statusCode).toBe(401);
    await app.close();
  });

  it('describes every role from the capability table, for any signed-in role', async () => {
    const { app, addUser, addSession } = await buildAdminTestApp();
    const viewerId = addUser({ username: 'viewer', accessLevel: 'viewer' });
    const cookie = addSession(viewerId);
    const r = await app.inject({ method: 'GET', url: '/admin/users/roles', headers: { cookie } });
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload) as {
      roles: Array<{ id: string; label: string; description: string; capabilities: string[] }>;
      capabilities: Array<{ id: string; area: string; label: string }>;
    };
    expect(body.roles.map((role) => role.id)).toEqual(['owner', 'admin', 'fleet_operator', 'trusted_user', 'viewer', 'user']);
    for (const role of body.roles) {
      expect(role.label.length).toBeGreaterThan(0);
      expect(role.description.length).toBeGreaterThan(0);
      expect(role.capabilities).toEqual([...ROLE_CAPABILITIES[role.id as keyof typeof ROLE_CAPABILITIES]]);
    }
    expect(body.capabilities.map((capability) => capability.id)).toEqual([...CAPABILITIES]);
    for (const capability of body.capabilities) {
      expect(capability.label.length, capability.id).toBeGreaterThan(0);
      expect(capability.area, capability.id).not.toMatch(/[._]/);
    }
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

describe('owner rows belong to owners', () => {
  const newUser = (username: string, access_level: string) => ({
    name: username, username, email: `${username}@example.test`, password: 'password-long-enough', access_level,
  });

  it('refuses an admin who deletes, demotes, deactivates or edits an owner', async () => {
    const { app, rows, addUser, addSession } = await buildAdminTestApp();
    const ownerId = addUser();
    const cookie = addSession(addUser({ username: 'an-admin', accessLevel: 'admin' }));
    const patches = [
      { access_level: 'viewer' },
      { access_level: 'admin' },
      { active: false },
      { name: 'Renamed' },
      { email: 'taken-over@example.test' },
      { username: 'renamed-owner' },
      { password: 'a-new-password-long-enough' },
    ];
    for (const payload of patches) {
      const r = await app.inject({ method: 'POST', url: `/admin/users/${ownerId}`, headers: { cookie }, payload });
      expect(r.statusCode, JSON.stringify(payload)).toBe(403);
      expect(r.json()).toMatchObject({ code: 'owner_required', message: 'Only an owner can change an owner' });
    }
    const removed = await app.inject({ method: 'DELETE', url: `/admin/users/${ownerId}`, headers: { cookie } });
    expect(removed.statusCode).toBe(403);
    expect(removed.json()).toMatchObject({ code: 'owner_required' });
    expect(rows(adminUsers).find((u) => u.id === ownerId)).toMatchObject({
      username: 'owner', name: 'owner', email: 'owner@example.test', accessLevel: 'owner', active: 1, passwordHash: 'h',
    });
    await app.close();
  });

  it('refuses an admin who grants owner, to itself or anyone, while an owner is active', async () => {
    const { app, rows, addUser, addSession } = await buildAdminTestApp();
    addUser();
    const adminId = addUser({ username: 'an-admin', accessLevel: 'admin' });
    const viewerId = addUser({ username: 'a-viewer', accessLevel: 'viewer' });
    const cookie = addSession(adminId);
    for (const id of [adminId, viewerId]) {
      const r = await app.inject({ method: 'POST', url: `/admin/users/${id}`, headers: { cookie }, payload: { access_level: 'owner' } });
      expect(r.statusCode).toBe(403);
      expect(r.json()).toMatchObject({ code: 'owner_required', message: 'Only an owner can grant the owner role' });
    }
    const created = await app.inject({ method: 'POST', url: '/admin/users', headers: { cookie }, payload: newUser('new-owner', 'owner') });
    expect(created.statusCode).toBe(403);
    expect(created.json()).toMatchObject({ code: 'owner_required' });
    expect(rows(adminUsers).filter((u) => u.accessLevel === 'owner').map((u) => u.username)).toEqual(['owner']);
    await app.close();
  });

  it('lets an admin manage non-owners and save its own form unchanged in role', async () => {
    const { app, rows, addUser, addSession } = await buildAdminTestApp();
    addUser();
    const adminId = addUser({ username: 'an-admin', accessLevel: 'admin' });
    const viewerId = addUser({ username: 'a-viewer', accessLevel: 'viewer' });
    const cookie = addSession(adminId);
    // The console's edit dialog always sends role and active along with the fields.
    const self = await app.inject({
      method: 'POST', url: `/admin/users/${adminId}`, headers: { cookie },
      payload: { name: 'Admin Renamed', username: 'an-admin', email: 'admin-new@example.test', access_level: 'admin', active: true },
    });
    expect(self.statusCode).toBe(200);
    const promoted = await app.inject({ method: 'POST', url: `/admin/users/${viewerId}`, headers: { cookie }, payload: { access_level: 'admin', active: false } });
    expect(promoted.statusCode).toBe(200);
    const created = await app.inject({ method: 'POST', url: '/admin/users', headers: { cookie }, payload: newUser('second-admin', 'admin') });
    expect(created.statusCode).toBe(200);
    const removed = await app.inject({ method: 'DELETE', url: `/admin/users/${viewerId}`, headers: { cookie } });
    expect(removed.statusCode).toBe(200);
    expect(rows(adminUsers).find((u) => u.id === adminId)).toMatchObject({ name: 'Admin Renamed', email: 'admin-new@example.test', accessLevel: 'admin' });
    await app.close();
  });

  it('lets an owner change, demote, deactivate and delete another owner, and grant owner', async () => {
    const { app, rows, addUser, addSession } = await buildAdminTestApp();
    const cookie = addSession(addUser());
    const second = addUser({ username: 'second-owner' });
    const third = addUser({ username: 'third-owner' });
    const adminId = addUser({ username: 'an-admin', accessLevel: 'admin' });
    for (const [id, payload] of [
      [second, { name: 'Second', email: 'second-new@example.test', password: 'a-new-password-long-enough' }],
      [second, { access_level: 'viewer' }],
      [third, { active: false }],
      [adminId, { access_level: 'owner' }],
    ] as const) {
      const r = await app.inject({ method: 'POST', url: `/admin/users/${id}`, headers: { cookie }, payload });
      expect(r.statusCode, JSON.stringify(payload)).toBe(200);
    }
    const created = await app.inject({ method: 'POST', url: '/admin/users', headers: { cookie }, payload: newUser('fourth-owner', 'owner') });
    expect(created.statusCode).toBe(200);
    expect(rows(adminUsers).find((u) => u.id === third)?.active).toBe(0);
    const removed = await app.inject({ method: 'DELETE', url: `/admin/users/${third}`, headers: { cookie } });
    expect(removed.statusCode).toBe(200);
    expect(rows(adminUsers).find((u) => u.id === second)).toMatchObject({ name: 'Second', email: 'second-new@example.test', accessLevel: 'viewer' });
    expect(rows(adminUsers).filter((u) => u.accessLevel === 'owner').map((u) => u.username).sort()).toEqual(['an-admin', 'fourth-owner', 'owner']);
    await app.close();
  });

  it('lets an admin grant owner once on an install without an active owner, and no further', async () => {
    const { app, rows, addUser, addSession } = await buildAdminTestApp();
    const retired = addUser({ username: 'retired-owner', active: 0 });
    const firstAdmin = addUser({ username: 'first-admin', accessLevel: 'admin' });
    const secondAdmin = addUser({ username: 'second-admin', accessLevel: 'admin' });
    // The inactive owner row is still an owner's: no active owner does not open it to admins.
    const touched = await app.inject({ method: 'POST', url: `/admin/users/${retired}`, headers: { cookie: addSession(firstAdmin) }, payload: { active: true } });
    expect(touched.statusCode).toBe(403);
    const self = await app.inject({ method: 'POST', url: `/admin/users/${firstAdmin}`, headers: { cookie: addSession(firstAdmin) }, payload: { access_level: 'owner' } });
    expect(self.statusCode).toBe(200);
    const again = await app.inject({ method: 'POST', url: `/admin/users/${secondAdmin}`, headers: { cookie: addSession(secondAdmin) }, payload: { access_level: 'owner' } });
    expect(again.statusCode).toBe(403);
    expect(again.json()).toMatchObject({ code: 'owner_required' });
    expect(rows(adminUsers).filter((u) => u.accessLevel === 'owner' && u.active === 1).map((u) => u.username)).toEqual(['first-admin']);
    await app.close();
  });

  it('lets an admin create an owner on an install without an active owner', async () => {
    const { app, rows, addUser, addSession } = await buildAdminTestApp();
    const cookie = addSession(addUser({ username: 'only-admin', accessLevel: 'admin' }));
    const r = await app.inject({ method: 'POST', url: '/admin/users', headers: { cookie }, payload: newUser('new-owner', 'owner') });
    expect(r.statusCode).toBe(200);
    expect(rows(adminUsers).find((u) => u.username === 'new-owner')?.accessLevel).toBe('owner');
    await app.close();
  });

  it('judges the actor as it is when the change commits, not when its session began', async () => {
    const { app, addUser, addSession } = await buildAdminTestApp();
    const first = addUser();
    const second = addUser({ username: 'second-owner' });
    const demotedCookie = addSession(second);
    const demote = await app.inject({ method: 'POST', url: `/admin/users/${second}`, headers: { cookie: addSession(first) }, payload: { access_level: 'admin' } });
    expect(demote.statusCode).toBe(200);
    const r = await app.inject({ method: 'POST', url: `/admin/users/${first}`, headers: { cookie: demotedCookie }, payload: { active: false } });
    expect(r.statusCode).toBe(403);
    expect(r.json()).toMatchObject({ code: 'owner_required' });
    await app.close();
  });

  it('holds Chatty to the same rule: its user tools act as the signed-in admin', async () => {
    const { app, db, env, rows, addUser } = await buildAdminTestApp();
    const ownerId = addUser();
    const adminId = addUser({ username: 'an-admin', accessLevel: 'admin' });
    const context = { db, env, actor: { userId: adminId, sessionId: 1 } } as unknown as ToolContext;
    const tools = administrationTools();
    await expect(requireTool(tools, 'user_update').run(context, { id: ownerId, access_level: 'viewer' })).rejects.toMatchObject({ code: 'owner_required' });
    await expect(requireTool(tools, 'user_update').run(context, { id: adminId, access_level: 'owner' })).rejects.toMatchObject({ code: 'owner_required' });
    await expect(requireTool(tools, 'user_delete').run(context, { id: ownerId })).rejects.toMatchObject({ code: 'owner_required' });
    expect(rows(adminUsers).map((u) => [u.username, u.accessLevel])).toEqual([['owner', 'owner'], ['an-admin', 'admin']]);
    await app.close();
  });

  it('keeps the last-owner guard for an owner acting on itself', async () => {
    const { app, rows, addUser, addSession } = await buildAdminTestApp();
    const ownerId = addUser();
    addUser({ username: 'a-viewer', accessLevel: 'viewer' });
    const cookie = addSession(ownerId);
    for (const payload of [{ access_level: 'viewer' }, { active: false }]) {
      const r = await app.inject({ method: 'POST', url: `/admin/users/${ownerId}`, headers: { cookie }, payload });
      expect(r.statusCode).toBe(409);
      expect(r.json()).toMatchObject({ code: 'last_admin' });
    }
    expect(rows(adminUsers).find((u) => u.id === ownerId)).toMatchObject({ accessLevel: 'owner', active: 1 });
    await app.close();
  });
});

describe('the last active owner', () => {
  it('cannot step down or be deleted while only admins would remain', async () => {
    const { app, rows, addUser, addSession } = await buildAdminTestApp();
    const ownerId = addUser();
    addUser({ username: 'an-admin', accessLevel: 'admin' });
    const cookie = addSession(ownerId);
    for (const payload of [{ access_level: 'admin' }, { active: false }]) {
      const r = await app.inject({ method: 'POST', url: `/admin/users/${ownerId}`, headers: { cookie }, payload });
      expect(r.statusCode).toBe(409);
      expect(r.json()).toMatchObject({ code: 'last_owner' });
    }
    const del = await app.inject({ method: 'DELETE', url: `/admin/users/${ownerId}`, headers: { cookie } });
    expect(del.statusCode).toBe(409);
    expect(del.json()).toMatchObject({ code: 'last_owner' });
    expect(rows(adminUsers).find((u) => u.id === ownerId)).toMatchObject({ accessLevel: 'owner', active: 1 });
    await app.close();
  });

  it('can step down once another active owner exists', async () => {
    const { app, rows, addUser, addSession } = await buildAdminTestApp();
    const ownerId = addUser();
    addUser({ username: 'second-owner', accessLevel: 'owner' });
    const r = await app.inject({ method: 'POST', url: `/admin/users/${ownerId}`, headers: { cookie: addSession(ownerId) }, payload: { access_level: 'admin' } });
    expect(r.statusCode).toBe(200);
    expect(rows(adminUsers).find((u) => u.id === ownerId)).toMatchObject({ accessLevel: 'admin' });
    await app.close();
  });
});

describe('POST /admin/users/:id without an active field', () => {
  it('leaves a deactivated account deactivated', async () => {
    const { app, rows, addUser, addSession } = await buildAdminTestApp();
    const ownerId = addUser();
    const viewerId = addUser({ username: 'a-viewer', accessLevel: 'viewer', active: 0 });
    const r = await app.inject({ method: 'POST', url: `/admin/users/${viewerId}`, headers: { cookie: addSession(ownerId) }, payload: { name: 'Renamed' } });
    expect(r.statusCode).toBe(200);
    expect(rows(adminUsers).find((u) => u.id === viewerId)).toMatchObject({ active: 0 });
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

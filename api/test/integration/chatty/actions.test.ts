import { randomBytes, randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminSessions, adminUsers, chattySessions, hosts } from '../../../src/db/schema.js';
import { AdminAuthService } from '../../../src/services/admin-auth.js';
import { registerAdminChattyRoutes } from '../../../src/routes/admin/chatty/index.js';
import {
  actionElementResolver,
  databaseActionLookups,
  resolveAction,
} from '../../../src/services/chatty/actions.js';
import { ChattyStore, now } from '../../../src/services/chatty/store.js';
import { ChattyCoordinator } from '../../../src/services/chatty/coordinator.js';
import { buildAppWithDb } from '../../helpers/build-app.js';
import { getTestDb } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';

const handle = await getTestDb();

// Real rows, real admin sessions and the real verify route. Nothing here may change a host.
describe.skipIf(!handle)('Chatty action proposals (isolated MySQL)', () => {
  // The test's own handle, for seeding and for stored rows. Services get `owner.db`.
  const db = handle ? handle.db : (undefined as never);
  const keyring = testKeyring();
  const env = loadTestEnv();
  const prefix = `chatty-actions-${randomUUID().slice(0, 8)}`;
  const visible = `${prefix}.example.com`;
  const internal = `${prefix}-runner.internal`;
  let app: FastifyInstance;
  let owner: SqlOwner;
  let userId = 0;
  let hostId = 0;
  const sessions: Array<{ id: number; cookie: string }> = [];

  beforeAll(async () => {
    const at = now();
    await db.insert(adminUsers).values({
      username: prefix,
      name: 'Chatty actions',
      email: `${prefix}@example.test`,
      passwordHash: 'unused-test-session',
      accessLevel: 'owner',
      active: 1,
      createdAt: at,
      updatedAt: at,
    });
    userId = (await db.select().from(adminUsers).where(eq(adminUsers.username, prefix)))[0]!.id;
    const user = (await db.select().from(adminUsers).where(eq(adminUsers.id, userId)))[0]!;
    owner = await sqlOwner(db);
    const auth = new AdminAuthService(owner.db, env);
    for (const label of ['a', 'b']) {
      const session = await auth.createSession(user, '127.0.0.1', `chatty-actions-${label}`, `test.chatty.${label}`);
      const row = (await db.select().from(adminSessions).where(eq(adminSessions.userId, userId))).find(
        (s) => !sessions.some((x) => x.id === s.id),
      )!;
      sessions.push({ id: row.id, cookie: `${auth.sessionCookieName()}=${session.token}` });
    }
    const insert = (fqdn: string, internalRole: string | null) =>
      db.insert(hosts).values({
        fqdn,
        internalRole,
        apiKey: randomBytes(32).toString('hex'),
        engines: 'codex',
        status: 'active',
        secure: 1,
        createdAt: at,
        updatedAt: at,
      });
    await insert(visible, null);
    await insert(internal, 'chatty');
    hostId = (await db.select({ id: hosts.id }).from(hosts).where(eq(hosts.fqdn, visible)))[0]!.id;
    await owner.sync();
    // The route module starts the Chatty worker; here it must not claim runs other suites queue in this database.
    vi.spyOn(ChattyCoordinator.prototype, 'tick').mockResolvedValue(undefined);
    app = await buildAppWithDb(owner.db, { env, keyring });
    await registerAdminChattyRoutes(app, { db: owner.db, env, keyring } as never);
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    owner?.close();
    await db.delete(hosts).where(inArray(hosts.fqdn, [visible, internal]));
    await db.delete(chattySessions).where(eq(chattySessions.userId, userId));
    await db.delete(adminSessions).where(eq(adminSessions.userId, userId));
    await db.delete(adminUsers).where(eq(adminUsers.id, userId));
  });

  const mint = async (sessionIndex: number, request: { action: string; params: Record<string, unknown> }) => {
    const generation = (await new ChattyStore(owner.db, keyring).session(userId)).generation;
    const resolver = actionElementResolver(
      keyring,
      { userId, sessionId: sessions[sessionIndex]!.id, generation },
      () => true,
      databaseActionLookups({ db: owner.db, keyring }),
    );
    const out = await resolver(request);
    if (!out.ok) throw new Error(out.detail);
    return out.element;
  };
  const verify = async (sessionIndex: number, proposal: string) => {
    const response = await app.inject({
      method: 'POST',
      url: '/admin/chatty/proposals/verify',
      headers: { cookie: sessions[sessionIndex]!.cookie, 'content-type': 'application/json' },
      payload: { proposal },
    });
    expect(response.statusCode, response.body).toBe(200);
    return (response.json() as { data: Record<string, unknown> }).data;
  };

  it('resolves real rows and never internal or unknown hosts', async () => {
    const lookups = databaseActionLookups({ db: owner.db, keyring });
    expect(await resolveAction({ action: 'host.engine.enable', params: { host: visible.toUpperCase(), engine: 'claude' } }, () => true, lookups)).toMatchObject({
      ok: true,
      params: { host: hostId, engine: 'claude' },
      plan: { engines_before: ['codex'], engines_after: ['codex', 'claude'] },
    });
    for (const host of [internal, `${prefix}.missing.example`, "x' OR '1'='1"])
      expect(await resolveAction({ action: 'host.engine.enable', params: { host, engine: 'claude' } }, () => true, lookups)).toMatchObject({
        ok: false,
        reason: 'not_found',
      });
    // A secure host has no insecure window to close.
    expect(await resolveAction({ action: 'host.insecure.close', params: { host: hostId } }, () => true, lookups)).toMatchObject({
      ok: false,
      reason: 'no_change',
    });
  });

  it('verifies only for the minting admin session and generation, and never mutates', async () => {
    const element = await mint(0, { action: 'host.engine.enable', params: { host: visible, engine: 'claude' } });
    expect(await verify(0, element.proposal)).toMatchObject({
      available: true,
      action: 'host.engine.enable',
      risk: 'confirm',
      plan: { host_id: hostId, engines_after: ['codex', 'claude'] },
    });
    expect(await verify(1, element.proposal)).toMatchObject({ available: false, reason: 'expired' });
    expect(await verify(0, `${element.proposal.slice(0, -2)}AA`)).toMatchObject({ available: false, reason: 'expired' });
    expect((await db.select({ engines: hosts.engines }).from(hosts).where(eq(hosts.id, hostId)))[0]!.engines).toBe('codex');

    // The target changed: the old button no longer describes a real change.
    await db.update(hosts).set({ engines: 'codex,claude' }).where(eq(hosts.id, hostId));
    await owner.sync();
    expect(await verify(0, element.proposal)).toMatchObject({ available: false, reason: 'no_change' });
    await db.update(hosts).set({ engines: 'codex' }).where(eq(hosts.id, hostId));
    await owner.sync();

    // Clear advances the conversation generation and retires every outstanding proposal.
    const cleared = await app.inject({ method: 'DELETE', url: '/admin/chatty/session', headers: { cookie: sessions[0]!.cookie } });
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(await verify(0, element.proposal)).toMatchObject({ available: false, reason: 'expired' });
  });

  it('serves starters with page questions and the launcher phase through status, and refuses free-form query fields', async () => {
    const cookie = sessions[0]!.cookie;
    const res = await app.inject({ method: 'GET', url: '/admin/chatty/starters?page=hosts&kind=host', headers: { cookie } });
    expect(res.statusCode, res.body).toBe(200);
    const data = res.json().data;
    expect(Array.isArray(data.needs_you)).toBe(true);
    expect(Array.isArray(data.failed)).toBe(true);
    expect(typeof data.calm).toBe('boolean');
    // The fresh-start and wake-up reads (D-12) answer through the live owner state, not as a failed source.
    expect(data.failed).not.toContain('fresh-start approvals');
    expect(data.failed).not.toContain('wake-ups');
    // Board questions (N5) read the live owner state too: never a failed source.
    expect(data.failed).not.toContain('project questions');
    expect(data.page.map((p: { label: string }) => p.label)).toContain("Explain this host's current state");
    for (const starter of data.needs_you) {
      expect(starter.count).toBeGreaterThan(0); // zero items are hidden
      expect(starter.label).not.toMatch(/\b[a-z]+_[a-z_]+\b/);
    }
    expect((await app.inject({ method: 'GET', url: '/admin/chatty/starters?html=%3Cb%3E', headers: { cookie } })).statusCode).toBe(422);
    expect((await app.inject({ method: 'GET', url: '/admin/chatty/starters' })).statusCode).toBe(401);
    const status = await app.inject({ method: 'GET', url: '/admin/chatty/status', headers: { cookie } });
    expect(status.json().data).toHaveProperty('active', null);
  });

  it('takes a strict decision body and passes confirm_text and a trimmed note through', async () => {
    const decide = vi.spyOn(ChattyCoordinator.prototype, 'decide').mockResolvedValue(undefined as never);
    try {
      const post = (payload: Record<string, unknown>) =>
        app.inject({
          method: 'POST',
          url: `/admin/chatty/actions/${randomUUID()}/decision`,
          headers: { cookie: sessions[0]!.cookie, 'content-type': 'application/json' },
          payload,
        });
      for (const bad of [
        { generation: 1, approve: true, extra: 1 },
        { generation: 1, approve: false, note: 'x'.repeat(501) },
        { generation: 1, approve: true, confirm_text: 'x'.repeat(501) },
      ])
        expect((await post(bad)).statusCode).toBe(422);
      expect(decide).not.toHaveBeenCalled();
      const accepted = await post({ generation: 1, approve: false, confirm_text: 'web01', note: '  Nicht heute  ' });
      expect(accepted.statusCode, accepted.body).toBe(200);
      expect(decide).toHaveBeenCalledWith(expect.anything(), expect.any(String), false, 1, { confirm_text: 'web01', note: 'Nicht heute' });
      await post({ generation: 1, approve: true, note: '   ' });
      expect(decide.mock.calls.at(-1)![4]).toEqual({ confirm_text: undefined, note: undefined });
    } finally {
      decide.mockRestore();
    }
  });

  it('refuses an unauthenticated verification', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/admin/chatty/proposals/verify',
      headers: { 'content-type': 'application/json' },
      payload: { proposal: 'v1.x.y.z' },
    });
    expect(response.statusCode).toBe(401);
  });
});

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerAgentChatRoutes } from '../../src/routes/agent-chat.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { desc, eq } from 'drizzle-orm';
import Fastify, { type FastifyInstance } from 'fastify';
import { getTestDb } from '../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../helpers/test-keyring.js';
import { connectNative } from '../helpers/native-session.js';
import { sqlOwner, type SqlOwner } from '../helpers/test-owner.js';
import { runMigrations } from '../../src/db/migrator.js';
import {
  adminUsers,
  agentEvents,
  agentChatNotices,
  agentChatAttachments,
  agentSessions,
  companionDevices,
  companionReads,
  companionFollows,
  companionNotifications,
  companionPairings,
  hosts,
  insecureAuthRequests,
  insecureDomainAllows,
  logs,
} from '../../src/db/schema.js';
import { companionReadCursors } from '../../src/services/companion/reads.js';
import { CompanionDevices } from '../../src/services/companion/devices.js';
import { FcmSendError } from '../../src/services/companion/fcm.js';
import { OwnerCompanionPush } from '../../src/services/companion/push-owner.js';
import { InsecureWindowAdminService } from '../../src/services/insecure-window-admin.js';
import { makeAdminEventsWriter } from '../../src/services/admin-events-writer.js';
import { registerCompanionRoutes } from '../../src/routes/companion/index.js';
import { createAgentPortalService } from '../../src/services/agent-portal.js';
import { envelopePlugin } from '../../src/http/plugins/envelope.js';
import { encrypt } from '../../src/security/secret-box.js';
import { isoOffsetSeconds, nowIso } from '../../src/util/timestamp.js';
import { companionPreviews } from '../../src/services/companion/summary.js';
import type { Database } from '../../src/db/client.js';
import type { Keyring } from '../../src/security/keyring.js';
import { wsPublisher } from '../../src/ws/publisher.js';
import { SettingsService } from '../../src/services/settings.js';

const handle = await getTestDb();

describe.skipIf(!handle)('Android companion with real MySQL', { timeout: 120_000 }, () => {
  const db = handle ? handle.db : null!;
  const env = {
    ...loadTestEnv(),
    PUBLIC_BASE_URL: 'https://fleet.example',
    COMPANION_FIREBASE_PROJECT_ID: 'test-project',
    COMPANION_DICTATION_URL: 'https://voice.example.org',
    COMPANION_FIREBASE_CREDENTIAL_FILE: '/unused/test-credential',
  };
  let owner: SqlOwner, ctx: { db: Database; env: typeof env; keyring: Keyring }, devices: CompanionDevices;
  let userId: number;
  let hostId: number;
  /** Agents run on a secure host; the insecure one above only has its access windows. */
  let agentHostId: number;
  let connection: Awaited<ReturnType<CompanionDevices['exchange']>>;
  let chatRoot: string;
  let sessionId: string;
  let bridge: string;
  let portal: ReturnType<typeof createAgentPortalService>, insecure: InsecureWindowAdminService;
  let app: FastifyInstance;
  const unique = `companion-${randomUUID().slice(0, 8)}`;

  /** An API process. It observes the owner state from here on, so a later `owner.sync()` needs a new one for live frames. */
  const openApp = async () => {
    const app = Fastify();
    app.decorate('requireAdmin', async () => {});
    // This fixture exercises companion bearer auth; admin-only routes are registered but not called.
    app.decorate('requireCapability', () => async () => {});
    await app.register(envelopePlugin);
    await registerCompanionRoutes(app, {
      ...ctx,
      env: { ...env, COMPANION_FIREBASE_CREDENTIAL_FILE: undefined },
    });
    await registerAgentChatRoutes(app,ctx);
    await app.ready();
    return app;
  };
  beforeAll(async () => {
    await runMigrations(handle!.pool, { appliedBy: 'companion-tests' });
    const [u] = await db.insert(adminUsers).values({
      name: unique,
      username: unique,
      email: `${unique}@example.test`,
      passwordHash: 'test-only',
      accessLevel: 'owner',
      active: 1,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    });
    userId = u.insertId;
    const [h] = await db.insert(hosts).values({
      fqdn: `${unique}.example.test`,
      apiKey: randomBytes(32).toString('hex'),
      secure: 0,
      status: 'active',
      createdAt: nowIso(),
      updatedAt: nowIso(),
    });
    hostId = h.insertId;
    const [secure] = await db.insert(hosts).values({
      fqdn: `${unique}-agents.example.test`,
      apiKey: randomBytes(32).toString('hex'),
      secure: 1,
      status: 'active',
      createdAt: nowIso(),
      updatedAt: nowIso(),
    });
    agentHostId = secure.insertId;
    owner = await sqlOwner(db);
    ctx = { db: owner.db, env, keyring: testKeyring() };
    devices = new CompanionDevices(ctx);
    portal = createAgentPortalService(owner.db, env, ctx.keyring);
    insecure = new InsecureWindowAdminService({ db: owner.db, env, events: makeAdminEventsWriter(owner.db) });
    chatRoot = await mkdtemp(join(tmpdir(),'companion-chat-')); ctx.env.DATA_ROOT = chatRoot;
    app = await openApp();
    await portal.setEnabled(true);
    const [host] = await db.select().from(hosts).where(eq(hosts.id, agentHostId));
    const registered = await portal.registerAgent(host!, {
      engine: 'codex',
      username: 'test',
      cwd: '/tmp/companion',
      invocationKind: 'interactive',
    });
    if (!registered.enabled) throw new Error('Registration disabled');
    sessionId = registered.session_id;
    bridge = registered.bridge_token;
    await portal.heartbeatAgent(sessionId, bridge, { relayAction: 'poll' }, agentHostId);
    await connectNative(owner, sessionId);
  });
  afterAll(async () => {
    await app.close();
    await db.delete(agentChatNotices).where(eq(agentChatNotices.sessionId,sessionId));
    await db.delete(agentChatAttachments).where(eq(agentChatAttachments.sessionId,sessionId));
    await rm(chatRoot,{recursive:true,force:true});
    await portal.setEnabled(false);
    owner.close();
    // Isolated test DB; keep source events for the other canonical integration suites.
    if (connection) {
      await db
        .delete(companionNotifications)
        .where(eq(companionNotifications.deviceId, connection.device_id));
      await db.delete(companionFollows).where(eq(companionFollows.deviceId, connection.device_id));
    }
    await db.delete(companionDevices).where(eq(companionDevices.userId, userId));
    await db.delete(companionPairings).where(eq(companionPairings.userId, userId));
    await db.delete(adminUsers).where(eq(adminUsers.id, userId));
    await handle?.pool.end();
  });
  /** Everything the push worker and the outbox would do now, without their timers. */
  const pushNow = async (push: OwnerCompanionPush) => {
    const due = () => push.obligations(owner.runtime.state.snapshot()).filter((w) => w.dueAt <= Date.now() && !w.key.startsWith('quota:'));
    for (let work = due(); work.length; work = due()) for (const item of work) await push.run(item);
    const outcomes: string[] = [];
    for (const job of owner.runtime.state.snapshot().table('companionNotifications').all())
      if (job.state === 'outbox') outcomes.push((await push.effect({ id: randomUUID(), target: job.id, payload: {} })).status);
    return outcomes;
  };
  const authorization = () => `Bearer ${connection.token}`;

  it('consumes a QR token exactly once under concurrent exchange', async () => {
    const receipt = await devices.pair(userId);
    const pairing = JSON.parse(receipt.qr);
    const results = await Promise.allSettled([
      devices.exchange(pairing.token, 'Phone'),
      devices.exchange(pairing.token, 'Other phone'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    connection = (results.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<typeof connection>)
      .value;
    const [stored] = await db
      .select()
      .from(companionDevices)
      .where(eq(companionDevices.id, connection.device_id));
    expect(stored!.tokenHash).not.toEqual(connection.token);
    expect(connection.device_id).toBe(receipt.device_id);
  });
  it('replaces a pairing without confusing receipts and accepts legacy outstanding codes', async () => {
    const first = await devices.pair(userId);
    const second = await devices.pair(userId);
    expect(second.device_id).not.toBe(first.device_id);
    await expect(devices.exchange(JSON.parse(first.qr).token, 'Replaced')).rejects.toMatchObject({ code: 'pairing_invalid' });
    const paired = await devices.exchange(JSON.parse(second.qr).token, 'Current');
    expect(paired.device_id).toBe(second.device_id);
    const legacy = await devices.pair(userId);
    await db.update(companionPairings).set({ deviceId: null }).where(eq(companionPairings.userId, userId));
    await owner.sync();
    const legacyDevice = await devices.exchange(JSON.parse(legacy.qr).token, 'Legacy');
    expect(legacyDevice.device_id).toMatch(/^[a-f0-9-]{36}$/);
  });
  it('rejects expired pairing codes', async () => {
    const pairing = JSON.parse((await devices.pair(userId)).qr);
    await db
      .update(companionPairings)
      .set({ expiresAt: isoOffsetSeconds(-1) })
      .where(eq(companionPairings.userId, userId));
    await owner.sync();
    await expect(devices.exchange(pairing.token, 'Phone')).rejects.toMatchObject({ code: 'pairing_invalid' });
  });
  it('rejects browser origins, missing credentials and live role changes', async () => {
    expect((await app.inject({ url: '/companion/v1/me' })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          url: '/companion/v1/me',
          headers: { authorization: authorization(), origin: 'https://fleet.example' },
        })
      ).statusCode,
    ).toBe(403);
    const me = await app.inject({ url: '/companion/v1/me', headers: { authorization: authorization() } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({
      read_sync_protocol: 1,
      room_notifications_protocol: 1,
      room_delta_protocol: 1,
      reactions_protocol: 1,
      pins_protocol: 1,
      search_protocol: 1,
      portal_queue_protocol: 1,
      actor: `admin:${userId}`,
    });
    await db.update(adminUsers).set({ accessLevel: 'viewer' }).where(eq(adminUsers.id, userId));
    await owner.sync();
    expect(
      (await app.inject({ url: '/companion/v1/approvals', headers: { authorization: authorization() } }))
        .statusCode,
    ).toBe(403);
    for (const url of [`/companion/v1/hosts/${hostId}/insecure/disable`, `/companion/v1/hosts/${hostId}/insecure/enable`, '/companion/v1/insecure/window/close']) {
      expect((await app.inject({ method: 'POST', url })).statusCode).toBe(401);
      expect((await app.inject({ method: 'POST', url, headers: { authorization: authorization() } })).statusCode).toBe(403);
    }
    await db.update(adminUsers).set({ accessLevel: 'owner' }).where(eq(adminUsers.id, userId));
    await owner.sync();
  });
  it('reports companion API 2 and validates the device push protocol (S2, S3)', async () => {
    const headers = { authorization: authorization() };
    const me = await app.inject({ url: '/companion/v1/me', headers });
    expect(me.json()).toMatchObject({
      companion_api: 2,
      push_protocol: 1,
      resolved_push_protocol: 1,
      banked_push_protocol: 1,
      login_push_protocol: 1,
      calls_protocol: 1,
      accounts_protocol: 1,
      delivery_protocol: 1,
      rooms_live_protocol: 1,
      hosts_fleet_protocol: 1,
      room_send_timing_protocol: 1,
      owner: true,
      device_expires_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      read_sync_protocol: 1,
    });
    expect(me.json()).toHaveProperty('server_version');
    // The speech service the app dictates to; an installation that sets none sends null and the app hides the mic.
    expect(me.json().dictation_url).toBe('https://voice.example.org');
    const bare = Fastify();
    bare.decorate('requireAdmin', async () => {});
    bare.decorate('requireCapability', () => async () => {});
    await bare.register(envelopePlugin);
    await registerCompanionRoutes(bare, { ...ctx, env: { ...env, COMPANION_DICTATION_URL: undefined, COMPANION_FIREBASE_CREDENTIAL_FILE: undefined } });
    await bare.ready();
    expect((await bare.inject({ url: '/companion/v1/me', headers })).json().dictation_url).toBeNull();
    await bare.close();
    for (const value of [0, 7, '2', 1.5, null]) {
      const refused = await app.inject({ method: 'PATCH', url: '/companion/v1/device', headers, payload: { push_protocol: value } });
      expect(refused.statusCode).toBe(400);
      expect(refused.json().code).toBe('invalid_push_protocol');
    }
    const ok = await app.inject({ method: 'PATCH', url: '/companion/v1/device', headers, payload: { push_protocol: 4 } });
    expect(ok.statusCode).toBe(200);
    expect((await app.inject({ url: '/companion/v1/me', headers })).json().push_protocol).toBe(4);
    expect((await app.inject({ method: 'PATCH', url: '/companion/v1/device', headers, payload: { push_protocol: 6 } })).statusCode).toBe(200);
    await app.inject({ method: 'PATCH', url: '/companion/v1/device', headers, payload: { push_protocol: 1 } });
  });
  it('projects only active insecure windows, independently of daemon availability, with domain reopening hints', async () => {
    const fixtureIds: number[] = [];
    const domain = `${unique}.window.test`;
    const [allow] = await db.insert(insecureDomainAllows).values({ domain, windowMinutes: 60, enabledUntil: null, createdAt: nowIso(), updatedAt: nowIso() });
    await owner.sync();
    try {
      for (const [name, secure, seconds] of [['active', 0, 3600], ['expired', 0, -1], ['secure', 1, 3600], ['closed', 0, 0]] as const) {
        const [row] = await db.insert(hosts).values({ fqdn: `${name}.${domain}`, apiKey: randomBytes(32).toString('hex'), secure, status: 'active', insecureEnabledUntil: seconds ? new Date(Date.now() + seconds * 1000) : null, createdAt: nowIso(), updatedAt: nowIso() });
        await owner.sync();
        fixtureIds.push(row.insertId);
      }
      const response = await app.inject({ url: '/companion/v1/approvals', headers: { authorization: authorization() } });
      expect(response.statusCode, response.body).toBe(200);
      const data = response.json().data;
      expect(data.default_duration_minutes).toBe(480);
      expect(data.requests).toBeInstanceOf(Array);
      expect(data.fleet_window).toEqual({ open: false, enabled_until: null });
      const projected = data.active_windows.filter((w: { host_id: number }) => fixtureIds.includes(w.host_id));
      expect(projected).toEqual([{ host_id: fixtureIds[0], fqdn: `active.${domain}`, enabled_until: expect.any(String), domain_allow: domain }]);
      expect(response.body).not.toContain('apiKey');
      await db.update(insecureDomainAllows).set({ enabledUntil: isoOffsetSeconds(-1) }).where(eq(insecureDomainAllows.id, allow.insertId));
      await owner.sync();
      expect((await insecure.accessWindows()).active_windows.find((w) => w.host_id === fixtureIds[0])?.domain_allow).toBeNull();
      await db.update(insecureDomainAllows).set({ enabledUntil: null, revokedAt: nowIso() }).where(eq(insecureDomainAllows.id, allow.insertId));
      await owner.sync();
      expect((await insecure.accessWindows()).active_windows.find((w) => w.host_id === fixtureIds[0])?.domain_allow).toBeNull();
    } finally {
      for (const id of fixtureIds) await db.delete(hosts).where(eq(hosts.id, id)); await owner.sync();
      await db.delete(insecureDomainAllows).where(eq(insecureDomainAllows.id, allow.insertId));
      await owner.sync();
    }
  });
  it('closes host access idempotently, blocks automatic session renewal and audits the paired actor', async () => {
    await insecure.enable(hostId, 60);
    const post = (id: number | string) => app.inject({ method: 'POST', url: `/companion/v1/hosts/${id}/insecure/disable`, headers: { authorization: authorization() } });
    expect((await post('invalid')).statusCode).toBe(422);
    expect((await post(2_000_000_000)).statusCode).toBe(404);
    expect((await post(hostId)).json().data).toEqual({ host_id: hostId, enabled_until: null });
    expect((await post(hostId)).statusCode).toBe(200);
    const [host] = await db.select().from(hosts).where(eq(hosts.id, hostId));
    expect(host).toMatchObject({ insecureEnabledUntil: null, insecureGraceUntil: null, insecureSessionRenewalBlocked: 1 });
    const [log] = await db.select().from(logs).where(eq(logs.hostId, hostId)).orderBy(desc(logs.id)).limit(1);
    expect(JSON.parse(log!.details!)).toMatchObject({ actor: { admin_user_id: userId, device_id: connection.device_id } });
  });
  it('opens and extends a host window through the paired device', async () => {
    const enable = (id: number | string, payload?: object) => app.inject({ method: 'POST', url: `/companion/v1/hosts/${id}/insecure/enable`, headers: { authorization: authorization() }, payload });
    expect((await enable('invalid')).statusCode).toBe(422);
    expect((await enable(hostId, { duration_minutes: 481 })).statusCode).toBe(422);
    const first = await enable(hostId, { duration_minutes: 30 });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().data).toEqual({ host_id: hostId, enabled_until: expect.any(String) });
    const second = await enable(hostId, { duration_minutes: 30 });
    expect(new Date(second.json().data.enabled_until).getTime()).toBeGreaterThan(new Date(first.json().data.enabled_until).getTime());
    await insecure.disable(hostId);
  });
  // Plasma widget contract (plasmoid/…/main.qml): every key it had before app 1.0 stays.
  it('keeps the plasmoid approval and access responses supersets of their pre-1.0 shape (S8)', async () => {
    const headers = { authorization: authorization() };
    const keys = (value: object) => Object.keys(value).sort();
    const [request] = await db.insert(insecureAuthRequests).values({ hostId, status: 'pending', requestIp: '192.0.2.7', engine: 'claude', requestedAt: nowIso(), updatedAt: nowIso() });
    await owner.sync();
    try {
      const approvals = (await app.inject({ url: '/companion/v1/approvals', headers })).json().data;
      expect(keys(approvals)).toEqual(expect.arrayContaining(['requests', 'active_windows', 'fleet_window', 'default_duration_minutes', 'max_duration_minutes']));
      expect(approvals.default_duration_minutes).toBe(480);
      expect(approvals.max_duration_minutes).toBe(480);
      expect(keys(approvals.fleet_window)).toEqual(['enabled_until', 'open']);
      expect(approvals.generated_at).toMatch(/^\d{4}-\d\d-\d\dT/);
      const row = approvals.requests.find((r: { id: number }) => r.id === request.insertId);
      expect(keys(row)).toEqual(expect.arrayContaining(['id', 'host_id', 'fqdn', 'request_ip', 'requested_at', 'resolved_at', 'updated_at', 'status', 'expires_at', 'live']));
      expect(row).toMatchObject({ host_id: hostId, fqdn: `${unique}.example.test`, engine: 'claude', expires_at: expect.any(String) });
      const fleet = (await app.inject({ url: '/companion/v1/hosts?view=fleet', headers })).json().data;
      expect(fleet.hosts.find((h: { id: number }) => h.id === hostId)).toMatchObject({ pending_requests: 1, daemon: null, secure: false });
    } finally {
      await db.delete(insecureAuthRequests).where(eq(insecureAuthRequests.id, request.insertId));
      await owner.sync();
    }
    const enabled = await app.inject({ method: 'POST', url: `/companion/v1/hosts/${hostId}/insecure/enable`, headers, payload: { duration_minutes: 15 } });
    expect(keys(enabled.json().data)).toEqual(['enabled_until', 'host_id']);
    const [log] = await db.select().from(logs).where(eq(logs.hostId, hostId)).orderBy(desc(logs.id)).limit(1);
    expect(log!.action).toBe('admin.host.insecure_enable');
    expect(JSON.parse(log!.details!)).toMatchObject({ actor: { admin_user_id: userId, device_id: connection.device_id } });
    expect(JSON.parse(log!.details!)).not.toHaveProperty('source');
    const disabled = await app.inject({ method: 'POST', url: `/companion/v1/hosts/${hostId}/insecure/disable`, headers });
    expect(disabled.json().data).toEqual({ host_id: hostId, enabled_until: null });
    const closed = await app.inject({ method: 'POST', url: '/companion/v1/insecure/window/close', headers });
    expect(keys(closed.json().data)).toEqual(['closed', 'domains', 'hosts']);
  });
  it('lists the fleet view without internal or expired hosts and keeps the default daemon-only view (S8)', async () => {
    const headers = { authorization: authorization() };
    const ids: number[] = [];
    try {
      for (const [name, extra] of [
        ['internal', { internalRole: 'advisor' }],
        ['expired', { expiresAt: isoOffsetSeconds(-60) }],
        ['visible', {}],
      ] as const) {
        const [row] = await db.insert(hosts).values({ fqdn: `${name}.${unique}.fleet.test`, apiKey: randomBytes(32).toString('hex'), secure: 1, status: 'active', createdAt: nowIso(), updatedAt: nowIso(), ...extra });
        await owner.sync();
        ids.push(row.insertId);
      }
      const fleet = (await app.inject({ url: '/companion/v1/hosts?view=fleet', headers })).json().data;
      expect(fleet).toMatchObject({ generated_at: expect.any(String), fleet_window: { open: false, until: null } });
      const listed = fleet.hosts.map((h: { id: number }) => h.id);
      expect(listed).toContain(ids[2]);
      expect(listed).not.toContain(ids[0]);
      expect(listed).not.toContain(ids[1]);
      expect(fleet.hosts.find((h: { id: number }) => h.id === ids[2])).toEqual({
        id: ids[2], fqdn: `visible.${unique}.fleet.test`, short_name: 'visible', status: 'offline', reasons: [],
        secure: true, engines: expect.any(Array), daemon: null, access: null, pending_requests: 0, last_seen_at: null, installed: false,
      });
      for (const url of ['/companion/v1/hosts', '/companion/v1/hosts?view=other'])
        expect(Object.keys((await app.inject({ url, headers })).json().data)).toEqual(['hosts']);
    } finally {
      for (const id of ids) await db.delete(hosts).where(eq(hosts.id, id)); await owner.sync();
    }
  });
  it('exposes the fleet window, rejects per-host close and closes all standing grants with a device audit', async () => {
    const [domain] = await db.insert(insecureDomainAllows).values({ domain: `${unique}.fleet.test`, windowMinutes: 60, enabledUntil: null, createdAt: nowIso(), updatedAt: nowIso() });
    await owner.sync();
    const close = () => app.inject({ method: 'POST', url: '/companion/v1/insecure/window/close', headers: { authorization: authorization() } });
    try {
      await insecure.openFleetWindow(60);
      const overview = await app.inject({ url: '/companion/v1/approvals', headers: { authorization: authorization() } });
      expect(overview.json().data.fleet_window).toEqual({ open: true, enabled_until: expect.any(String) });
      const refused = await app.inject({ method: 'POST', url: `/companion/v1/hosts/${hostId}/insecure/disable`, headers: { authorization: authorization() } });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().code).toBe('insecure_fleet_window_open');
      const closed = await close();
      expect(closed.statusCode, closed.body).toBe(200);
      expect(closed.json().data).toMatchObject({ closed: true, hosts: expect.any(Number), domains: 1 });
      expect(await insecure.accessWindows()).toEqual({ active_windows: [], fleet_window: { open: false, enabled_until: null } });
      const [grant] = await db.select().from(insecureDomainAllows).where(eq(insecureDomainAllows.id, domain.insertId));
      expect(new Date(grant!.enabledUntil!).getTime()).toBeLessThanOrEqual(Date.now());
      const [log] = await db.select().from(logs).where(eq(logs.action, 'admin.insecure.fleet_window_close')).orderBy(desc(logs.id)).limit(1);
      expect(JSON.parse(log!.details!)).toMatchObject({ actor: { admin_user_id: userId, device_id: connection.device_id } });
      expect((await close()).json().data).toMatchObject({ closed: false, hosts: 0, domains: 0 });
    } finally {
      if ((await insecure.fleetWindowState()).open) await insecure.closeFleetWindow('manual');
      await db.delete(insecureDomainAllows).where(eq(insecureDomainAllows.id, domain.insertId));
      await owner.sync();
    }
  });
  it('preserves message retry identity and follows the conversation', async () => {
    const payload = { client_message_id: randomUUID(), content: 'Companion hello' };
    const request = {
      method: 'POST' as const,
      url: `/companion/v1/agents/${sessionId}/messages`,
      headers: { authorization: authorization() },
      payload,
    };
    const first = await app.inject(request);
    expect(first.statusCode, first.body).toBe(202);
    expect(first.json()).toMatchObject({ status: 'queued', waiting_for_receiver: false });
    expect((await app.inject(request)).json()).toEqual(first.json());
    expect(
      (await app.inject({ ...request, payload: { ...payload, content: 'Different content' } })).statusCode,
    ).toBe(409);
    expect(
      await db.select().from(companionFollows).where(eq(companionFollows.deviceId, connection.device_id)),
    ).toHaveLength(1);
  });
  it('cancels a queued message idempotently and refuses unknown ones', async () => {
    const sent = await app.inject({
      method: 'POST',
      url: `/companion/v1/agents/${sessionId}/messages`,
      headers: { authorization: authorization() },
      payload: { client_message_id: randomUUID(), content: 'Cancel me' },
    });
    expect(sent.statusCode, sent.body).toBe(202);
    const cancel = (messageId: string) =>
      app.inject({
        method: 'POST',
        url: `/companion/v1/agents/${sessionId}/messages/${messageId}/cancel`,
        headers: { authorization: authorization() },
        payload: {},
      });
    const messageId = String(sent.json().message_id);
    const first = await cancel(messageId);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({ message_id: messageId, status: 'canceled', already_canceled: false });
    expect((await cancel(messageId)).json()).toMatchObject({ status: 'canceled', already_canceled: true });
    const [event] = await db
      .select()
      .from(agentEvents)
      .where(eq(agentEvents.clientEventId, `portal:message-cancel:${messageId}`));
    expect(event?.eventType).toBe('message_canceled');
    expect((await cancel(randomUUID())).statusCode).toBe(404);
  });
  it('uploads attachment-only messages and authorizes byte-range media downloads', async () => {
    const attachment = randomUUID(); const base = `/companion/v1/agents/${sessionId}/attachments`;
    const post = (url:string,payload:unknown) => app.inject({method:'POST',url,headers:{authorization:authorization()},payload:payload as Record<string,unknown>});
    expect((await post(base,{id:attachment,name:'sample.txt',mime_type:'text/plain',size_bytes:6})).statusCode).toBe(200);
    expect((await post(`${base}/${attachment}/chunks`,{offset:0,content_b64:Buffer.from('abcdef').toString('base64')})).statusCode).toBe(200);
    expect((await post(`${base}/${attachment}/seal`,{})).statusCode).toBe(200);
    const message=await post(`/companion/v1/agents/${sessionId}/messages`,{client_message_id:randomUUID(),content:'',metadata:{attachments:[attachment]}});
    expect(message.statusCode,message.body).toBe(202);
    const partial=await app.inject({url:`${base}/${attachment}/content`,headers:{authorization:authorization(),range:'bytes=2-4'}});
    expect(partial.statusCode,partial.body).toBe(206); expect(partial.body).toBe('cde'); expect(partial.headers['content-range']).toBe('bytes 2-4/6');
    expect((await app.inject({url:`${base}/${attachment}/content`})).statusCode).toBe(401);
    expect((await app.inject({url:`${base}/${attachment}/content`,headers:{authorization:authorization(),range:'bytes=99-100'}})).statusCode).toBe(416);
  });
  it('serializes competing desktop and mobile decisions', async () => {
    const [r] = await db
      .insert(insecureAuthRequests)
      .values({ hostId, status: 'pending', requestedAt: isoOffsetSeconds(-2), updatedAt: nowIso() });
    await owner.sync();
    const results = await Promise.allSettled([insecure.approve(r.insertId, 60), insecure.deny(r.insertId)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason.status).toBe(409);
    const [request] = await db
      .select()
      .from(insecureAuthRequests)
      .where(eq(insecureAuthRequests.id, r.insertId));
    const [host] = await db.select().from(hosts).where(eq(hosts.id, hostId));
    if (request!.status === 'denied') expect(host!.insecureEnabledUntil).toBeNull();
    else expect(host!.insecureEnabledUntil).not.toBeNull();
  });
  it('rejects an expired request without granting access', async () => {
    const [r] = await db
      .insert(insecureAuthRequests)
      .values({ hostId, status: 'pending', requestedAt: isoOffsetSeconds(-360), updatedAt: nowIso() });
    await owner.sync();
    await expect(insecure.approve(r.insertId, 480)).rejects.toMatchObject({ status: 409 });
  });
  it('persists retry jobs, deduplicates and clears invalid FCM tokens', async () => {
    await db
      .update(companionDevices)
      .set({ fcmTokenEnc: encrypt('test-token', ctx.keyring) })
      .where(eq(companionDevices.id, connection.device_id));
    await owner.sync();
    const [originalEvent] = await db.insert(agentEvents).values({
      sessionId,
      clientEventId: randomUUID(),
      eventType: 'assistant_message',
      source: 'bridge',
      payloadEnc: encrypt(JSON.stringify({ text: 'reply', summary: 'Original result.' }), ctx.keyring),
      createdAt: nowIso(),
    });
    await owner.sync();
    const worker = new OwnerCompanionPush(ctx);
    const send = vi
      .spyOn(worker.transport, 'send')
      .mockRejectedValueOnce(new FcmSendError('offline', true))
      .mockResolvedValue('sent');
    expect(await pushNow(worker)).toEqual(['retry']);
    const rows = await db
      .select()
      .from(companionNotifications)
      .where(eq(companionNotifications.deviceId, connection.device_id));
    const reply = rows.find((r) => r.kind === 'reply')!;
    expect(reply).toMatchObject({ state: 'outbox', attempts: 1 });
    await db.insert(agentEvents).values({
      sessionId,
      clientEventId: randomUUID(),
      eventType: 'assistant_message',
      source: 'bridge',
      payloadEnc: encrypt(JSON.stringify({ text: 'later reply', summary: 'Later result.' }), ctx.keyring),
      createdAt: nowIso(),
    });
    await owner.sync();
    expect(await pushNow(worker)).toEqual(['delivered', 'delivered']);
    expect(await pushNow(worker)).toEqual([]);
    expect(send.mock.calls.filter((c) => c[1].notification_id === reply.id)).toHaveLength(2);
    expect(send.mock.calls.filter((c) => c[1].notification_id === reply.id).map((c) => c[1].summary)).toEqual(
      ['Original result.', 'Original result.'],
    );
    expect(
      send.mock.calls.filter((c) => c[1].notification_id === reply.id).map((c) => c[1].event_cursor),
    ).toEqual([String(originalEvent.insertId), String(originalEvent.insertId)]);
    expect(send.mock.calls[0]![1]).not.toHaveProperty('text');
    const [attentionEvent] = await db.insert(agentEvents).values({
      sessionId,
      clientEventId: randomUUID(),
      eventType: 'attention',
      source: 'bridge',
      payloadEnc: encrypt(JSON.stringify({ summary: 'needs you' }), ctx.keyring),
      createdAt: nowIso(),
    });
    await owner.sync();
    send.mockResolvedValue('invalid');
    await pushNow(worker);
    expect(send.mock.calls.find((c) => c[1].kind === 'attention')?.[1].event_cursor).toBe(
      String(attentionEvent.insertId),
    );
    expect(
      (await db.select().from(companionDevices).where(eq(companionDevices.id, connection.device_id)))[0]!
        .fcmTokenEnc,
    ).toBeNull();
  });
  it('has nothing to do and asks the database nothing when no notification work exists', async () => {
    const worker = new OwnerCompanionPush(ctx);
    await devices.patch(connection.device_id, { fcm_token: 'test-token' });
    await pushNow(worker);
    const query = vi.spyOn(handle!.pool, 'query');
    const transaction = vi.spyOn(handle!.pool, 'getConnection');
    try {
      expect(await pushNow(worker)).toEqual([]);
      expect(transaction).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
    } finally { query.mockRestore(); transaction.mockRestore(); }
  });
  it('does not repeat a push whose delivery is uncertain', async () => {
    const worker = new OwnerCompanionPush(ctx);
    const send = vi.spyOn(worker.transport, 'send').mockRejectedValue(new Error('connection lost'));
    await portal.addAgentEvent(sessionId, bridge, { clientEventId: randomUUID(), type: 'attention', source: 'engine', payload: { summary: 'Once' } });
    expect(await pushNow(worker)).toEqual(['uncertain']);
    expect(await pushNow(worker)).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('honours follow preferences for a highlighted message', async () => {
    await db.delete(companionFollows).where(eq(companionFollows.deviceId, connection.device_id));
    await owner.sync();
    await db.update(companionDevices).set({fcmTokenEnc:encrypt('test-token',ctx.keyring)}).where(eq(companionDevices.id,connection.device_id));
    await owner.sync();
    const worker = new OwnerCompanionPush(ctx);
    const send = vi.spyOn(worker.transport, 'send').mockResolvedValue('sent');
    await portal.addAgentEvent(sessionId, bridge, { clientEventId: randomUUID(), type: 'assistant_message', source: 'engine',
      payload: { text: 'Review this result.', important: true, summary: 'Flagged reply' } });
    await pushNow(worker);
    expect(send.mock.calls.some(c => c[1].summary === 'Flagged reply')).toBe(false);
  });
  it('does not reveal classified notice content after transcript access is revoked', async () => {
    const notice=randomUUID();await portal.addAgentEvent(sessionId,bridge,{clientEventId:randomUUID(),type:'attention',source:'engine',payload:{notice_id:notice,severity:'critical',summary:'Private classified summary'}});
    await db.update(adminUsers).set({accessLevel:'viewer'}).where(eq(adminUsers.id,userId));
    await owner.sync();
    try {
      const response=await app.inject({url:'/companion/v1/agents',headers:{authorization:authorization()}});
      expect(response.statusCode,response.body).toBe(200);expect(response.body).not.toContain('Private classified summary');
      expect(response.json().data.agents.find((a:{id:string})=>a.id===sessionId).notices).toEqual([]);
    } finally {
      await db.update(adminUsers).set({accessLevel:'owner'}).where(eq(adminUsers.id,userId));
      await owner.sync();
    }
  });
  it('projects renamed native sessions only with transcript permission without changing unread replies', async () => {
    const snapshot = async () => {
      const result = await app.inject({
        method: 'GET',
        url: '/companion/v1/agents',
        headers: { authorization: authorization() },
      });
      expect(result.statusCode).toBe(200);
      return result.json().data.agents.find((card: { id: string }) => card.id === sessionId);
    };
    const before = await snapshot();
    await Promise.all(
      ['API review', 'Other AI suggestion'].map((name) =>
        portal.addAgentEvent(sessionId, bridge, {
          clientEventId: randomUUID(),
          type: 'session_named',
          source: 'engine',
          payload: { name, only_if_missing: true },
        }),
      ),
    );
    const assigned = (await snapshot()).session_name;
    expect(['API review', 'Other AI suggestion']).toContain(assigned);
    await portal.addAgentEvent(sessionId, bridge, {
      clientEventId: randomUUID(),
      type: 'session_named',
      source: 'engine',
      payload: { name: 'Overwrite attempt', only_if_missing: true },
    });
    expect((await snapshot()).session_name).toBe(assigned);
    const event = randomUUID();
    await portal.addAgentEvent(sessionId, bridge, {
      clientEventId: event,
      type: 'session_named',
      source: 'engine',
      payload: { name: 'Release review', text: 'discard unrelated text' },
    });
    await portal.addAgentEvent(sessionId, bridge, {
      clientEventId: event,
      type: 'session_named',
      source: 'engine',
      payload: { name: 'Release review' },
    });
    expect(await snapshot()).toMatchObject({
      session_name: 'Release review',
      reply_cursor: before.reply_cursor,
      unread_reply_count: before.unread_reply_count,
    });
    await portal.addAgentEvent(sessionId, bridge, {
      clientEventId: randomUUID(),
      type: 'session_named',
      source: 'engine',
      payload: { name: 'Schema migration' },
    });
    expect(await snapshot()).toMatchObject({ session_name: 'Schema migration' });
    await db
      .update(agentSessions)
      .set({ upstreamSessionId: 'native-next' })
      .where(eq(agentSessions.id, sessionId));
    await owner.sync();
    try {
      expect(await snapshot()).toMatchObject({ session_name: null });
      await expect(
        portal.addAgentEvent(sessionId, bridge, {
          clientEventId: randomUUID(),
          type: 'session_named',
          source: 'engine',
          payload: { name: 'Stale native name', native_session_id: 'native-old' },
        }),
      ).rejects.toMatchObject({ code: 'agent_session_name_stale' });
      await portal.addAgentEvent(sessionId, bridge, {
        clientEventId: randomUUID(),
        type: 'session_named',
        source: 'engine',
        payload: { name: 'Next task', only_if_missing: true },
      });
      expect(await snapshot()).toMatchObject({ session_name: 'Next task' });
    } finally {
      await db.update(agentSessions).set({ upstreamSessionId: null }).where(eq(agentSessions.id, sessionId));
      await owner.sync();
    }
    await portal.addAgentEvent(sessionId, bridge, {
      clientEventId: randomUUID(),
      type: 'session_named',
      source: 'engine',
      payload: { name: 'Schema migration' },
    });
    await portal.addAgentEvent(sessionId, bridge, {
      clientEventId: randomUUID(),
      type: 'session_named',
      source: 'engine',
      payload: { name: 'AI suggestion', only_if_missing: true },
    });
    expect(await snapshot()).toMatchObject({ session_name: 'Schema migration' });
    await db.update(adminUsers).set({ accessLevel: 'viewer' }).where(eq(adminUsers.id, userId));
    await owner.sync();
    try {
      expect(await snapshot()).toMatchObject({ session_name: null, task_title: null, preview: null });
    } finally {
      await db.update(adminUsers).set({ accessLevel: 'owner' }).where(eq(adminUsers.id, userId));
      await owner.sync();
    }
  });
  it('projects the latest reply, prioritizes an active question and never reuses an older summary', async () => {
    const put = async (type: string, payload: Record<string, unknown>) => {
      const [result] = await db.insert(agentEvents).values({
        sessionId,
        clientEventId: randomUUID(),
        eventType: type,
        source: 'bridge',
        payloadEnc: encrypt(JSON.stringify(payload), ctx.keyring),
        createdAt: nowIso(),
      });
      await owner.sync();
      return result.insertId;
    };
    const firstReply = await put('assistant_message', { text: 'Full answer', summary: 'Build passed.' });
    const base = { id: sessionId, pending_prompt: null, attention: null };
    expect((await companionPreviews(ctx, [base]))[0]).toMatchObject({
      reply_cursor: firstReply,
      preview: { summary: 'Build passed.' },
    });
    const secondReply = await put('assistant_message', { text: 'New answer without summary' });
    expect((await companionPreviews(ctx, [base]))[0]).toMatchObject({
      reply_cursor: secondReply,
      preview: { summary: 'New reply from the agent.' },
    });
    const question = await put('waiting_input', {
      prompt_id: 'question',
      question: 'Full question',
      summary: 'Choose a target.',
    });
    const pending = { ...base, pending_prompt: { id: 'question' } };
    expect((await companionPreviews(ctx, [pending]))[0]).toMatchObject({
      reply_cursor: secondReply,
      preview: { cursor: question, summary: 'Choose a target.' },
    });
    const thirdReply = await put('assistant_message', {
      text: 'Reply after question',
      summary: 'More done.',
    });
    expect((await companionPreviews(ctx, [pending]))[0]).toMatchObject({
      reply_cursor: thirdReply,
      preview: { cursor: question, summary: 'Choose a target.' },
    });
    const attention = await put('attention', { summary: 'Review the result.' });
    const fourthReply = await put('assistant_message', { text: 'Reply after notice', summary: 'All done.' });
    expect((await companionPreviews(ctx, [{ ...base, attention: { since: nowIso() } }]))[0]).toMatchObject({
      reply_cursor: fourthReply,
      preview: { cursor: attention, summary: 'Review the result.' },
    });
    expect((await companionPreviews(ctx, [{ ...base, id: randomUUID() }]))[0]).toMatchObject({
      reply_cursor: 0,
      preview: null,
    });
    await db.update(adminUsers).set({ accessLevel: 'viewer' }).where(eq(adminUsers.id, userId));
    await owner.sync();
    const hidden = await app.inject({
      url: '/companion/v1/agents',
      headers: { authorization: authorization() },
    });
    expect(hidden.statusCode).toBe(200);
    expect(hidden.body).not.toContain('Build passed.');
    expect(hidden.json().data.agents.find((a: { id: string }) => a.id === sessionId)).toMatchObject({
      reply_cursor: null,
      unread_reply_count: null,
      preview: null,
    });
    await db.update(adminUsers).set({ accessLevel: 'owner' }).where(eq(adminUsers.id, userId));
    await owner.sync();
  });
  it('counts only unread replies in each session without persisting client read markers', async () => {
    const [host] = await db.select().from(hosts).where(eq(hosts.id, agentHostId));
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const registered = await portal.registerAgent(host!, {
        engine: 'codex',
        username: 'test',
        cwd: `/tmp/companion-count-${i}`,
        invocationKind: 'interactive',
      });
      if (!registered.enabled) throw new Error('Registration disabled');
      ids.push(registered.session_id);
    }
    const [first, other, empty] = ids as [string, string, string];
    const put = async (id: string, type: string) => {
      const [row] = await db.insert(agentEvents).values({
        sessionId: id,
        clientEventId: randomUUID(),
        eventType: type,
        source: 'bridge',
        payloadEnc: encrypt(JSON.stringify({ text: type, summary: 'Count fixture.' }), ctx.keyring),
        createdAt: nowIso(),
      });
      await owner.sync();
      return row.insertId;
    };
    const older = await put(first, 'assistant_message');
    await put(first, 'progress');
    await put(first, 'user_message');
    const foreign = await put(other, 'assistant_message');
    const latest = await put(first, 'assistant_message');
    await put(first, 'waiting_input');
    await put(first, 'attention');
    const before = await db
      .select()
      .from(companionDevices)
      .where(eq(companionDevices.id, connection.device_id));
    const snapshot = async (readCursors?: Record<string, number | string>) => {
      const result = await app.inject({
        method: readCursors ? 'POST' : 'GET',
        url: '/companion/v1/agents',
        headers: { authorization: authorization() },
        ...(readCursors ? { payload: { read_cursors: readCursors } } : {}),
      });
      expect(result.statusCode, result.body).toBe(200);
      return result.json().data.agents as Array<{
        id: string;
        unread_reply_count: number;
        reply_cursor: number;
      }>;
    };
    const cards = await snapshot();
    expect(cards.find((card) => card.id === first)).toMatchObject({
      reply_cursor: latest,
      unread_reply_count: 2,
    });
    expect(cards.find((card) => card.id === other)).toMatchObject({ unread_reply_count: 1 });
    expect(cards.find((card) => card.id === empty)).toMatchObject({ reply_cursor: 0, unread_reply_count: 0 });
    const marked = await snapshot({
      [first]: older,
      [other]: String(foreign),
      [randomUUID()]: Number.MAX_SAFE_INTEGER,
    });
    expect(marked.find((card) => card.id === first)).toMatchObject({ unread_reply_count: 1 });
    expect(marked.find((card) => card.id === other)).toMatchObject({ unread_reply_count: 0 });
    expect((await snapshot({ [first]: latest })).find((card) => card.id === first)).toMatchObject({
      unread_reply_count: 0,
    });
    expect((await snapshot()).find((card) => card.id === first)).toMatchObject({ unread_reply_count: 2 });
    expect((await snapshot()).find((card) => card.id === first)).toMatchObject({ unread_reply_count: 2 });
    expect(
      await db.select().from(companionDevices).where(eq(companionDevices.id, connection.device_id)),
    ).toEqual(before);
  });
  it('shares monotonic reply reads across paired devices and keeps accounts and future replies separate', async () => {
    const [host] = await db.select().from(hosts).where(eq(hosts.id, agentHostId));
    await portal.setEnabled(true);
    const registered = await portal.registerAgent(host!, { engine: 'codex', username: 'test', cwd: '/tmp/shared-read', invocationKind: 'interactive' });
    if (!registered.enabled) throw new Error('Registration disabled');
    const id = registered.session_id;
    const put = async (type = 'assistant_message') => {
      const [row] = await db.insert(agentEvents).values({ sessionId: id, clientEventId: randomUUID(), eventType: type, source: 'bridge', payloadEnc: encrypt(JSON.stringify({ text: 'Reply' }), ctx.keyring), createdAt: nowIso() });
      await owner.sync();
      return row.insertId;
    };
    const first = await put();
    const second = await put();
    const grant = await devices.pair(userId);
    const tablet = await devices.exchange(JSON.parse(grant.qr).token, 'Read-sync tablet');
    await devices.patch(tablet.device_id, { fcm_token: 'tablet-test-token', read_sync_protocol: 1 });
    const snapshot = async (token: string, markers?: Record<string, number>) => {
      const res = await app.inject({ method: markers ? 'POST' : 'GET', url: '/companion/v1/agents', headers: { authorization: `Bearer ${token}` }, ...(markers ? { payload: { read_cursors: markers, sync_reads: true } } : {}) });
      expect(res.statusCode, res.body).toBe(200);
      if (markers) expect(res.json().data.processed_read_cursors).toEqual(markers);
      return res.json().data.agents.find((row: { id: string }) => row.id === id);
    };
    try {
      expect(await snapshot(tablet.token)).toMatchObject({ read_cursor: 0, unread_reply_count: 2 });
      expect(await snapshot(connection.token, { [id]: first })).toMatchObject({ read_cursor: first, unread_reply_count: 1 });
      expect(await snapshot(tablet.token)).toMatchObject({ read_cursor: first, unread_reply_count: 1 });
      await Promise.all([snapshot(connection.token, { [id]: second }), snapshot(tablet.token, { [id]: first })]);
      expect(await snapshot(tablet.token)).toMatchObject({ read_cursor: second, unread_reply_count: 0 });
      const third = await put();
      expect(await snapshot(connection.token, { [id]: Number.MAX_SAFE_INTEGER })).toMatchObject({ read_cursor: second, reply_cursor: third, unread_reply_count: 1 });
      const unrelated = await db.insert(agentEvents).values({ sessionId, clientEventId: randomUUID(), eventType: 'assistant_message', source: 'bridge', payloadEnc: encrypt('{}', ctx.keyring), createdAt: nowIso() });
      await owner.sync();
      expect(await snapshot(tablet.token, { [id]: unrelated[0].insertId })).toMatchObject({ read_cursor: second, unread_reply_count: 1 });
      const [otherUser] = await db.insert(adminUsers).values({ name: 'Other reader', username: `reader-${randomUUID()}`, email: `${randomUUID()}@example.test`, passwordHash: 'test', accessLevel: 'owner', active: 1, createdAt: nowIso(), updatedAt: nowIso() });
      await owner.sync();
      try { expect(await companionReadCursors(ctx, otherUser.insertId, [{ id }], new Map())).toEqual({}); }
      finally { await db.delete(adminUsers).where(eq(adminUsers.id, otherUser.insertId)); await owner.sync(); }
      const jobs = await db.select().from(companionNotifications).where(eq(companionNotifications.deviceId, tablet.device_id));
      expect(jobs.filter(j => j.kind === 'read')).toHaveLength(2);
      expect(jobs.every(j => j.targetId === id)).toBe(true);
      await devices.revoke(userId, tablet.device_id);
      await expect(companionReadCursors(ctx, userId, [{ id }], new Map(), { [id]: third }, tablet.device_id)).rejects.toMatchObject({ code: 'device_revoked' });
      expect((await db.select().from(companionReads).where(eq(companionReads.sessionId, id)))[0]?.readCursor).toBe(second);
    } finally {
      await db.delete(companionNotifications).where(eq(companionNotifications.deviceId, tablet.device_id));
      await owner.sync();
      await db.delete(companionDevices).where(eq(companionDevices.id, tablet.device_id));
      await owner.sync();
    }
  });
  it('validates bounded UUID read maps and preserves snapshot permission and portal gates', async () => {
    const request = {
      method: 'POST' as const,
      url: '/companion/v1/agents',
      headers: { authorization: authorization() },
    };
    const tooMany = Object.fromEntries(Array.from({ length: 501 }, () => [randomUUID(), 0]));
    for (const payload of [
      {},
      { read_cursors: null },
      { read_cursors: [] },
      { read_cursors: { 'invalid-session': 0 } },
      { read_cursors: JSON.parse('{"__proto__":0}') },
      { read_cursors: { [sessionId]: -1 } },
      { read_cursors: { [sessionId]: 1.5 } },
      { read_cursors: { [sessionId]: true } },
      { read_cursors: { [sessionId]: Number.MAX_SAFE_INTEGER + 1 } },
      { read_cursors: { [sessionId]: '9007199254740992' } },
      { read_cursors: { [sessionId]: '0 OR 1=1' } },
      { read_cursors: tooMany },
    ]) {
      expect((await app.inject({ ...request, payload })).statusCode).toBe(400);
    }
    expect(
      (
        await app.inject({
          ...request,
          payload: { read_cursors: Object.fromEntries(Object.entries(tooMany).slice(0, 500)) },
        })
      ).statusCode,
    ).toBe(200);
    expect((await app.inject({ ...request, headers: {}, payload: { read_cursors: {} } })).statusCode).toBe(
      401,
    );
    await db.update(adminUsers).set({ accessLevel: 'viewer' }).where(eq(adminUsers.id, userId));
    await owner.sync();
    try {
      const hidden = await app.inject({ ...request, payload: { read_cursors: { [sessionId]: 0 } } });
      expect(hidden.statusCode).toBe(200);
      expect(hidden.json().data.agents.find((card: { id: string }) => card.id === sessionId)).toMatchObject({
        reply_cursor: null,
        unread_reply_count: null,
        preview: null,
      });
    } finally {
      await db.update(adminUsers).set({ accessLevel: 'owner' }).where(eq(adminUsers.id, userId));
      await owner.sync();
    }
    await portal.setEnabled(false);
    try {
      expect((await app.inject({ ...request, payload: { read_cursors: {} } })).statusCode).toBe(503);
    } finally {
      await portal.setEnabled(true);
    }
  });
  it('retains reply cursors and readable history for offline and ended conversations', async () => {
    const [host] = await db.select().from(hosts).where(eq(hosts.id, agentHostId));
    const registered = await portal.registerAgent(host!, {
      engine: 'codex',
      username: 'test',
      cwd: '/tmp/companion-retained',
      invocationKind: 'interactive',
    });
    if (!registered.enabled) throw new Error('Registration disabled');
    const id = registered.session_id;
    const [reply] = await db.insert(agentEvents).values({
      sessionId: id,
      clientEventId: randomUUID(),
      eventType: 'assistant_message',
      source: 'bridge',
      payloadEnc: encrypt(
        JSON.stringify({ text: 'Retained answer', summary: 'Work finished.' }),
        ctx.keyring,
      ),
      createdAt: nowIso(),
    });
    await owner.sync();
    await db
      .update(agentSessions)
      .set({ heartbeatAt: isoOffsetSeconds(-3600) })
      .where(eq(agentSessions.id, id));
    await owner.sync();
    const snapshot = async () => {
      const result = await app.inject({
        url: '/companion/v1/agents',
        headers: { authorization: authorization() },
      });
      expect(result.statusCode).toBe(200);
      return result.json().data.agents.find((a: { id: string }) => a.id === id);
    };
    expect(await snapshot()).toMatchObject({ presence: 'offline', reply_cursor: reply.insertId });
    await db
      .update(agentSessions)
      .set({ status: 'completed', endedAt: nowIso(), expiresAt: isoOffsetSeconds(3600) })
      .where(eq(agentSessions.id, id));
    await owner.sync();
    expect(await snapshot()).toMatchObject({
      presence: 'ended',
      read_only: true,
      reply_cursor: reply.insertId,
    });
    const history = await app.inject({
      url: `/companion/v1/agents/${id}/events?tail=1`,
      headers: { authorization: authorization() },
    });
    expect(history.statusCode).toBe(200);
    expect(history.json().data.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ cursor: reply.insertId, type: 'assistant_message' }),
      ]),
    );
  });
  it('renews native activity on phones without a state change or transcript event', async () => {
    const [host] = await db.select().from(hosts).where(eq(hosts.id, agentHostId));
    const registered = await portal.registerAgent(host!, {
      engine: 'codex', username: 'activity-test', cwd: '/tmp/companion-activity', invocationKind: 'interactive',
    });
    if (!registered.enabled) throw new Error('Registration disabled');
    const id = registered.session_id;
    const nativeId = randomUUID();
    const generation = randomUUID();
    await db.update(agentSessions).set({ upstreamSessionId: nativeId, receiver: {
      generation, native_session_id: nativeId, protocol: 'codex-queue-v1', heartbeat_at: nowIso(),
      failure: null, probes: { portal: {} },
    } }).where(eq(agentSessions.id, id));
    await owner.sync();
    (await connectNative(owner, id)).receiver(generation);
    const input = { generation, native_session_id: nativeId, binding_generation: 0, sequence: 1,
      state: 'working' as const, wait_reason: null, source: 'codex-thread' as const, evidence_age_ms: 10_000 };
    await portal.reportActivity(id, registered.bridge_token, input);
    const frames: Array<{ type: string; scopes?: string[] }> = [];
    const live = await openApp();
    const socket = await live.injectWS('/companion/v1/ws', { headers: { authorization: authorization() } }, {
      onInit: (ws) => ws.on('message', (raw: Buffer) => frames.push(JSON.parse(raw.toString()))),
    });
    try {
      // The initial subscription performs real database work too; use the same
      // bounded delivery budget as the subsequent activity notification.
      await vi.waitFor(() => expect(frames.some((f) => f.type === 'changed')).toBe(true), { timeout: 10_000 });
      frames.length = 0;
      const publish = vi.spyOn(wsPublisher, 'publish');
      try {
        await portal.reportActivity(id, registered.bridge_token, { ...input, sequence: 2, evidence_age_ms: 0 });
        expect(publish).not.toHaveBeenCalled();
      } finally { publish.mockRestore(); }
      await vi.waitFor(() => expect(frames.some((f) => f.scopes?.includes('agents'))).toBe(true), { timeout: 10_000 });
      const response = await app.inject({ url: '/companion/v1/agents', headers: { authorization: authorization() } });
      const row = response.json().data.agents.find((a: { id: string }) => a.id === id);
      expect(row.activity.state).toBe('working');
      expect(Date.parse(row.activity.expires_at)).toBeGreaterThan(Date.now() + 30_000);
      expect(row.active_turn_id).toBeNull();
    } finally {
      socket.terminate();
      await live.close();
      await db.delete(agentSessions).where(eq(agentSessions.id, id));
      await owner.sync();
    }
  });
  it('upgrades with a native bearer, invalidates immediately and closes on the kill switch', async () => {
    const frames: Array<{ type: string; scopes?: string[] }> = [];
    const socket = await app.injectWS(
      '/companion/v1/ws',
      { headers: { authorization: authorization() } },
      {
        onInit: (ws) => ws.on('message', (raw: Buffer) => frames.push(JSON.parse(raw.toString()))),
      },
    );
    await vi.waitFor(() => expect(frames.some((f) => f.type === 'hello')).toBe(true));
    await vi.waitFor(() => expect(frames.some((f) => f.type === 'changed')).toBe(true));
    frames.length = 0;
    wsPublisher.publish('agent_portal.sessions.changed', { session_id: sessionId });
    await vi.waitFor(() => expect(frames.some((f) => f.scopes?.includes('agents'))).toBe(true));
    const settings = new SettingsService(owner.db);
    try {
      await settings.setFlag('api_disabled', true);
      await vi.waitFor(() => expect(socket.readyState).toBe(3));
      expect(
        (await app.inject({ url: '/companion/v1/me', headers: { authorization: authorization() } }))
          .statusCode,
      ).toBe(503);
    } finally {
      socket.terminate();
      await settings.setFlag('api_disabled', false);
    }
  });
  it('revocation immediately rejects the old bearer and an existing socket', async () => {
    const socket = await app.injectWS('/companion/v1/ws', { headers: { authorization: authorization() } });
    await devices.revoke(userId, connection.device_id);
    await expect(devices.authenticate(authorization())).rejects.toMatchObject({ code: 'device_revoked' });
    await vi.waitFor(() => expect(socket.readyState).toBe(3));
  });
});

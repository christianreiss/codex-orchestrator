import { NativeStopService } from '../../../src/services/native-stop.js';
import { agentBusAddresses, agentNativeControls, agentSessions, agentWatchdogs, agentSchedules, versions } from '../../../src/db/schema.js';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { adminUsers, hostDaemonPortalBindings, hostDaemonSessions, hosts } from '../../../src/db/schema.js';
import { AgentPortalService, type PortalActor } from '../../../src/services/agent-portal.js';
import { CommunicatorRegistry } from '../../../src/services/topology/communicator-registry.js';
import { TopologyService } from '../../../src/services/topology/service.js';
import { getTestDb } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { connectNative, removeHost } from '../../helpers/native-session.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';

const handle = await getTestDb();
const PREFIX = 'ztest-topology';

describe.skipIf(!handle)('topology service against MySQL', () => {
  const db = handle?.db;
  let host: typeof hosts.$inferSelect;
  let other: typeof hosts.$inferSelect;
  let actor: PortalActor;
  let owner: SqlOwner;
  let portal: AgentPortalService;
  let registry: CommunicatorRegistry;
  let topology: TopologyService;
  const exec = async (text: string) => await db!.execute(sql.raw(text));

  beforeAll(async () => {
    const now = new Date().toISOString();
    for (const name of ['a', 'b']) {
      await exec(`INSERT INTO hosts (fqdn, api_key, status, engines, created_at, updated_at)
        VALUES ('${PREFIX}-${name}.example', '${(name === 'a' ? 'b' : 'c').repeat(64)}', 'active', 'codex,claude', '${now}', '${now}')`);
    }
    host = (await db!.select().from(hosts).where(eq(hosts.fqdn, `${PREFIX}-a.example`)))[0]!;
    other = (await db!.select().from(hosts).where(eq(hosts.fqdn, `${PREFIX}-b.example`)))[0]!;
    await exec(`INSERT INTO admin_users (name, username, email, password_hash, access_level, active, created_at, updated_at)
      VALUES ('Topology operator', '${PREFIX}', '${PREFIX}@example.test', 'x', 'owner', 1, '${now}', '${now}')`);
    const admin = (await db!.select().from(adminUsers).where(eq(adminUsers.username, PREFIX)))[0]!;
    actor = { kind: 'admin', user: { id: admin.id, displayName: admin.name } };
    const env = { ...loadTestEnv(), PUBLIC_BASE_URL: 'https://orch.example', AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS: 45, AGENT_PORTAL_RELAY_FRESH_SECONDS: 30 };
    await db!.insert(versions).values({ name: 'agent_portal_enabled', version: '1', updatedAt: now }).onDuplicateKeyUpdate({ set: { version: '1' } });
    owner = await sqlOwner(db!);
    portal = new AgentPortalService(owner.db, env, testKeyring());
    registry = new CommunicatorRegistry();
    topology = new TopologyService({ db: owner.db, env, keyring: testKeyring() }, registry);
  });

  beforeEach(async () => {
    for (const h of [host, other]) {
      await removeHost(db!, h.id);
      await db!.insert(hosts).values(h);
    }
    await owner.sync();
    registry.reset();
  });

  afterAll(async () => {
    await portal?.setEnabled(false);
    owner?.close();
    for (const h of [host, other]) if (h) await removeHost(db!, h.id);
    await exec(`DELETE FROM admin_users WHERE username = '${PREFIX}'`);
    await handle?.pool.end();
  });

  /** A session with its native process connected; `relay` is the open portal reply waiter. */
  async function live(h: typeof hosts.$inferSelect, engine: 'codex' | 'claude', relay = true) {
    const registered = await portal.registerAgent(h, { engine, username: 'topo', cwd: `/srv/${engine}`, invocationKind: 'interactive' });
    if (!registered.enabled) throw new Error('portal disabled in fixture');
    const native = await connectNative(owner, registered.session_id);
    if (relay) await portal.heartbeatAgent(registered.session_id, registered.bridge_token, { relayAction: 'poll' }, h.id);
    return { ...registered, native };
  }
  const connect = (id: string, h: typeof hosts.$inferSelect, username = 'topo') =>
    registry.register(
      { id, host_id: h.id, username, version: '0.9.74', connected_at: new Date().toISOString(), sessions: 0, requests: 0, synced_at: null },
      { close: () => undefined, remoteAddress: '192.0.2.7' },
    );

  it('parents sessions by traffic evidence and leaves the rest direct, with real names and hosts', async () => {
    const a = await live(host, 'claude');
    const b = await live(host, 'codex');
    const c = await live(other, 'claude');
    connect('conn-1', host);
    connect('conn-2', other);
    registry.observeDispatch('conn-1', 'POST', `/host/agent-sessions/${a.session_id}/heartbeat`, 200);
    // Same host and OS user as conn-1, but nothing proves b rides on it.
    registry.observeDispatch('conn-2', 'POST', `/host/agent-sessions/${c.session_id}/heartbeat`, 200);
    // A foreign host's evidence for a session of another host is not honoured.
    registry.observeDispatch('conn-2', 'POST', `/host/agent-sessions/${b.session_id}/heartbeat`, 200);

    const snapshot = await topology.snapshot();
    expect(snapshot.server).toMatchObject({ label: 'orch.example', portal_enabled: true });
    expect(snapshot.communicators.map((n) => [n.id, n.host])).toEqual(
      expect.arrayContaining([['conn-1', `${PREFIX}-a.example`], ['conn-2', `${PREFIX}-b.example`]]),
    );
    const byId = Object.fromEntries(snapshot.agents.map((n) => [n.id, n.association]));
    expect(byId[a.session_id]).toMatchObject({ state: 'attributed', parent_id: 'conn-1' });
    expect(byId[b.session_id]).toMatchObject({ state: 'unattributed', parent_id: 'server' });
    expect(byId[c.session_id]).toMatchObject({ state: 'attributed', parent_id: 'conn-2' });
    expect(snapshot.agents.find((n) => n.id === a.session_id)).toMatchObject({ engine: 'claude', presence: 'listening', host: `${PREFIX}-a.example` });
  });

  it('drops a session from the tree once it has finished', async () => {
    const a = await live(host, 'claude');
    connect('conn-1', host);
    registry.observeDispatch('conn-1', 'POST', `/host/agent-sessions/${a.session_id}/heartbeat`, 200);
    expect((await topology.snapshot()).agents.map((n) => n.id)).toContain(a.session_id);
    await portal.finishAgent(a.session_id, a.bridge_token, { status: 'completed' }, host.id);
    const after = await topology.snapshot();
    expect(after.agents.map((n) => n.id)).not.toContain(a.session_id);
    expect(after.communicators[0]!.agent_ids).toEqual([]);
  });

  it('knows which sessions a host daemon launched, and offers a process stop only for those', async () => {
    const managed = await live(host, 'claude');
    const interactive = await live(host, 'claude');
    const daemonSessionId = randomUUID();
    const now = new Date().toISOString();
    await db!.insert(hostDaemonSessions).values({
      id: daemonSessionId, hostId: host.id, owner: 'admin:1', engine: 'claude', username: 'topo', cwd: '/srv/claude',
      title: 'daemon task', status: 'running', lastActivityAt: now, createdAt: now,
    });
    await db!.insert(hostDaemonPortalBindings).values({ portalSessionId: managed.session_id, daemonSessionId });
    await owner.sync();

    const controls = new NativeStopService(owner.db), { instance } = managed.native;
    await expect(controls.request(managed.session_id, randomUUID(), { instance_id: instance, binding_generation: 0 }, 1)).rejects.toThrow('daemon session stop');
    const snapshot = await topology.snapshot();
    const byId = Object.fromEntries(snapshot.agents.map((n) => [n.id, n]));
    expect(byId[managed.session_id]!.daemon).toEqual({ session_id: daemonSessionId, status: 'running' });
    expect(byId[managed.session_id]!.actions.stop_process).toEqual({ allowed: true, reason: null });
    expect(byId[interactive.session_id]!.daemon).toBeNull();
    expect(byId[interactive.session_id]!.actions.stop_process).toEqual({ allowed: false, reason: 'not_daemon_managed' });
  });

  it('reflects a queued cooperative close and an agent that is not listening', async () => {
    const quiet = await live(host, 'codex', false);
    const listening = await live(host, 'claude');
    let snapshot = await topology.snapshot();
    let byId = Object.fromEntries(snapshot.agents.map((n) => [n.id, n]));
    expect(byId[quiet.session_id]!.actions.request_close).toEqual({ allowed: false, reason: 'agent_not_listening' });
    expect(byId[listening.session_id]!.actions.request_close.allowed).toBe(true);

    await portal.requestClose(actor, { sessionId: listening.session_id, clientMessageId: randomUUID(), note: 'wrap up' });
    snapshot = await topology.snapshot();
    byId = Object.fromEntries(snapshot.agents.map((n) => [n.id, n]));
    expect(byId[listening.session_id]!.close).toMatchObject({ state: 'pending' });
    expect(byId[listening.session_id]!.actions.request_close).toEqual({ allowed: false, reason: 'close_already_requested' });
    expect(byId[listening.session_id]!.actions.end_record.allowed).toBe(true);
  });

  it('shows a change or a lost connection in the very next snapshot', async () => {
    const a = await live(host, 'claude');
    const seen = async () => (await topology.snapshot()).agents.find((n) => n.id === a.session_id);
    expect(await seen()).toMatchObject({ presence: 'listening' });
    a.native.detach();
    expect((await seen())?.presence).not.toBe('listening');
    await portal.finishAgent(a.session_id, a.bridge_token, { status: 'completed' }, host.id);
    expect(await seen()).toBeUndefined();
  });

  it('reports portal-disabled honestly instead of an empty-looking tree', async () => {
    await portal.setEnabled(false);
    try {
      const snapshot = await topology.snapshot();
      expect(snapshot.server.portal_enabled).toBe(false);
      expect(snapshot.agents).toEqual([]);
    } finally {
      await portal.setEnabled(true);
    }
  });
  it('answers idle control polls without a write and stays available while the process is connected', async () => {
    const a = await live(host, 'codex'), { instance } = a.native;
    const control = new NativeStopService(owner.db);
    const initial = await control.poll(a.session_id, instance);
    const before = await control.get(a.session_id), revision = owner.runtime.state.revision().sequence;
    expect(before).toMatchObject({ available: true, status: 'ready' });
    for (let i = 0; i < 3; i++) expect(await control.poll(a.session_id, instance)).toEqual(initial);
    expect(owner.runtime.state.revision().sequence).toBe(revision);
    expect(await control.get(a.session_id)).toEqual(before);
    // Age alone proves nothing: only the connection says whether the process is there.
    await db!.update(agentNativeControls).set({ updatedAt: '2000-01-01T00:00:00Z' }).where(eq(agentNativeControls.sessionId, a.session_id));
    await owner.sync();
    expect((await control.get(a.session_id))?.available).toBe(true);
    a.native.detach();
    expect((await control.get(a.session_id))?.available).toBe(false);
    await expect(control.poll(a.session_id, randomUUID())).rejects.toThrow('binding changed');
  });

  it('binds native stop to a launch, serializes duplicate requests and preserves exit evidence', async () => {
    const a = await live(host, 'codex'), { instance } = a.native;
    const control = new NativeStopService(owner.db);
    const registration = await control.poll(a.session_id, instance);
    const expected = { instance_id: instance, binding_generation: registration.binding_generation };
    const key = randomUUID();
    const [first, duplicate] = await Promise.all([control.request(a.session_id, key, expected, 1), control.request(a.session_id, key, expected, 1)]);
    expect(first?.request_id).toBe(duplicate?.request_id);
    expect(first?.status).toBe('requested');
    await expect(control.request(a.session_id, randomUUID(), expected, 1)).rejects.toThrow('already exists');
    await expect(control.poll(a.session_id, randomUUID())).rejects.toThrow('binding changed');
    await expect(control.poll(a.session_id, instance, { request_id: randomUUID(), status: 'exited' })).rejects.toThrow('request changed');
    await control.poll(a.session_id, instance, { request_id: first!.request_id!, status: 'accepted' });
    await control.poll(a.session_id, instance, { request_id: first!.request_id!, status: 'exited' });
    await expect(control.poll(a.session_id, instance, { request_id: first!.request_id!, status: 'accepted' })).rejects.toThrow('settled');
    expect((await control.get(a.session_id))?.status).toBe('exited');
    a.native.detach();
    await owner.sync();
    expect((await control.get(a.session_id))?.status).toBe('exited');
  });

  it('fences a poll once the binding changed and hands a stop to the next poll', async () => {
    const moved = await live(host, 'codex'), control = new NativeStopService(owner.db);
    await db!.update(agentSessions).set({ bindingGeneration: 1 }).where(eq(agentSessions.id, moved.session_id));
    await owner.sync();
    await expect(control.poll(moved.session_id, moved.native.instance)).rejects.toThrow('binding changed');

    const stopped = await live(host, 'codex'), { instance } = stopped.native;
    const idle = await control.poll(stopped.session_id, instance);
    const [{ request_id }, during] = await Promise.all([
      control.request(stopped.session_id, randomUUID(), idle, 1),
      control.poll(stopped.session_id, instance),
    ]);
    expect([null, request_id]).toContain(during.request_id);
    expect((await control.poll(stopped.session_id, instance)).request_id).toBe(request_id);
  });

  it('refuses a control poll after the address moved to another session', async () => {
    const a = await live(host, 'codex'), control = new NativeStopService(owner.db);
    const addressId = randomUUID(), now = new Date().toISOString();
    await db!.insert(agentBusAddresses).values({ id: addressId, address: `agent:${addressId}`, hostId: host.id,
      engine: 'codex', username: 'topo', cwd: '/srv/codex', cwdHash: addressId.replaceAll('-', '').repeat(2),
      currentSessionId: a.session_id, bindingGeneration: 0, lastSeenAt: now, createdAt: now, updatedAt: now });
    await db!.update(agentSessions).set({ agentBusAddressId: addressId }).where(eq(agentSessions.id, a.session_id));
    await owner.sync();
    expect(await control.poll(a.session_id, a.native.instance)).toMatchObject({ request_id: null });
    await db!.update(agentBusAddresses).set({ currentSessionId: (await live(host, 'codex')).session_id }).where(eq(agentBusAddresses.id, addressId));
    await owner.sync();
    await expect(control.poll(a.session_id, a.native.instance)).rejects.toThrow('binding changed');
  });

  it('refuses disconnected and changed native bindings without queuing a stop', async () => {
    const a = await live(host, 'claude'), { instance } = a.native;
    const control = new NativeStopService(owner.db);
    await expect(control.request(a.session_id, randomUUID(), { instance_id: randomUUID(), binding_generation: 0 }, 1)).rejects.toThrow('binding changed');
    a.native.detach();
    await expect(control.request(a.session_id, randomUUID(), { instance_id: instance, binding_generation: 0 }, 1)).rejects.toThrow('Refresh session');
    await db!.update(agentSessions).set({ bindingGeneration: 1 }).where(eq(agentSessions.id, a.session_id));
    await owner.sync();
    await expect(control.poll(a.session_id, instance)).rejects.toThrow('binding changed');
    expect((await control.get(a.session_id))?.request_id).toBeNull();
  });

  it('reports an unknown outcome once the process is gone and accepts a delayed exit receipt', async () => {
    const a = await live(host, 'codex'), { instance } = a.native;
    const control = new NativeStopService(owner.db);
    const request = await control.request(a.session_id, randomUUID(), { instance_id: instance, binding_generation: 0 }, 1);
    expect((await control.get(a.session_id))?.status).toBe('requested');
    a.native.detach();
    expect((await control.get(a.session_id))?.status).toBe('unknown');
    await control.poll(a.session_id, instance, { request_id: request!.request_id!, status: 'exited' });
    expect((await control.get(a.session_id))?.status).toBe('exited');
  });

  it('disables the bound watchdog without pausing ordinary scheduled work', async () => {
    const a = await live(host, 'codex');
    const scheduleId = randomUUID(), ordinaryId = randomUUID(), targetId = randomUUID(), watchdogId = randomUUID();
    const now = new Date().toISOString();
    const schedule = { name: 'native stop fixture', targetAddressId: targetId, promptEnc: 'fixture', kind: 'once', timezone: 'UTC', createdBy: 'test', updatedBy: 'test', createdAt: now, updatedAt: now };
    await db!.insert(agentSchedules).values([{ ...schedule, id: scheduleId }, { ...schedule, id: ordinaryId }]);
    await db!.insert(agentWatchdogs).values({ id: watchdogId, targetAddressId: targetId, nativeSessionId: 'native', sessionId: a.session_id, taskKey: 'test', scheduleId, continuationSha: 'a'.repeat(64), deadlineAt: '2099-01-01T00:00:00Z', progressTimeoutSeconds: 600, lastProgressAt: now, createdBy: 'test', createdAt: now, updatedAt: now });
    try {
      await owner.sync();
      const control = new NativeStopService(owner.db), { instance } = a.native;
      await control.request(a.session_id, randomUUID(), { instance_id: instance, binding_generation: 0 }, 1);
      expect((await db!.select().from(agentWatchdogs).where(eq(agentWatchdogs.id, watchdogId)))[0]!.status).toBe('disabled');
      expect((await db!.select().from(agentSchedules).where(eq(agentSchedules.id, scheduleId)))[0]!.enabled).toBe(0);
      expect((await db!.select().from(agentSchedules).where(eq(agentSchedules.id, ordinaryId)))[0]!.enabled).toBe(1);
    } finally {
      await db!.delete(agentWatchdogs).where(eq(agentWatchdogs.id, watchdogId));
      for (const id of [scheduleId, ordinaryId]) await db!.delete(agentSchedules).where(eq(agentSchedules.id, id));
    }
  });

});

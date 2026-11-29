import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { CommandExecutor } from '../../../src/control-plane/commands.js';
import { DeadlineQueue } from '../../../src/control-plane/deadlines.js';
import {
  OwnerStateSnapshot,
  OwnerStateStore,
  type PreparedOwnerState,
} from '../../../src/control-plane/state/store.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { bindOwnerRuntime, type OwnerRuntime } from '../../../src/control-plane/state/runtime.js';
import type { PersistenceTransaction } from '../../../src/control-plane/persistence.js';
import { bindOwnerPresence, ConnectionPresence } from '../../../src/control-plane/presence.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { testKeyring, loadTestEnv } from '../../helpers/test-keyring.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { daemonSettingsSchema } from '../../../src/services/host-daemon/policy.js';
import { CompanionRemote } from '../../../src/services/companion/remote.js';
import { InsecureWindowAdminService } from '../../../src/services/insecure-window-admin.js';
import { makeAdminEventsWriter } from '../../../src/services/admin-events-writer.js';

// Owner mode (production): the fleet view, the daemon-only filters and start replay.
const queues: DeadlineQueue[] = [];
afterEach(() => {
  queues.splice(0).forEach((q) => q.close());
});
const at = () => new Date().toISOString();
const host = (id: number, fqdn: string, extra: Record<string, unknown> = {}) => ({
  id, fqdn, apiKey: 'test', apiKeyHash: null, status: 'active', configVersion: 0, secure: 1,
  engines: 'codex,claude', authDigest: 'd', claudeAuthDigest: 'd', internalRole: null, expiresAt: null,
  insecureEnabledUntil: null, lastContactAt: null, createdAt: at(), ...extra,
});
const daemon = (hostId: number, settings: Record<string, unknown> = {}) => ({
  hostId,
  settings: daemonSettingsSchema.parse({ enabled: true, username: 'user', default_cwd: '/srv', max_parallel: 2, ...settings }),
  runtime: null,
  enabledAt: at(),
  updatedAt: at(),
});

function harness(seed: Record<string, Record<string, unknown>[]>) {
  const full = { versions: [{ name: 'agent_messaging_enabled', version: '1' }], ...seed };
  const fake = createDbFake(
    new Map(
      Object.entries(full).map(([name, values]) => [
        (schema as unknown as Record<string, unknown>)[name],
        structuredClone(values),
      ]),
    ),
  );
  const state = new OwnerStateStore(
    new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, full as unknown as StateSeed),
  );
  const deadlines = new DeadlineQueue((e) => {
    throw e;
  });
  queues.push(deadlines);
  const executor = new CommandExecutor<OwnerStateSnapshot, PersistenceTransaction, PreparedOwnerState>({
    state,
    assertOwner() {},
    loseOwner(e) {
      throw e;
    },
    committed() {},
    notificationError(e) {
      throw e;
    },
    persistence: {
      async receipt() {
        return undefined;
      },
      async transaction(run) {
        await run(fake as unknown as PersistenceTransaction);
      },
      async record() {},
    },
  });
  const runtime: OwnerRuntime = { state, deadlines, assertOwner() {}, execute: (command) => executor.execute(command) };
  bindOwnerRuntime(fake, runtime);
  const presence = new ConnectionPresence((e) => {
    throw e;
  });
  bindOwnerPresence(runtime, presence);
  const ctx = { db: fake, keyring: testKeyring(), env: loadTestEnv() } as unknown as RouteContext;
  return { state, presence, ctx, fake, remote: new CompanionRemote(ctx) };
}

async function connect(h: ReturnType<typeof harness>, hostId: number, engines = ['codex', 'claude']) {
  const instance = randomUUID(), connectionId = randomUUID();
  await h.remote.daemon.connect(hostId, { instance_id: instance, username: 'user', version: 'test', engines, error: null });
  h.presence.attach({ connectionId, hostId, username: 'user', scope: { topic: 'daemon', native_instance_id: instance } as never });
  return connectionId;
}

describe('GET /companion/v1/hosts?view=fleet (owner mode)', () => {
  it('lists every visible host, filters internal and expired temporary hosts, and gives daemon-less hosts daemon: null', async () => {
    const h = harness({
      hosts: [
        host(1, 'ready.example.org'),
        host(2, 'plain.example.org'),
        host(3, 'advisor.internal', { internalRole: 'advisor' }),
        host(4, 'gone.example.org', { expiresAt: new Date(Date.now() - 60_000).toISOString() }),
        host(5, 'temp.example.org', { expiresAt: new Date(Date.now() + 3_600_000).toISOString() }),
      ],
      hostDaemons: [daemon(1), daemon(3), daemon(4)],
    });
    await connect(h, 1);
    const fleet = await h.remote.fleet(new Map([[1, 2]]));
    expect(fleet.generated_at).toEqual(expect.any(String));
    expect(fleet.fleet_window).toEqual({ open: false, until: null });
    expect(fleet.hosts.map((x) => x.id)).toEqual([2, 1, 5]);
    const ready = fleet.hosts.find((x) => x.id === 1)!;
    expect(ready).toMatchObject({
      fqdn: 'ready.example.org', short_name: 'ready', status: 'ready', reasons: [], secure: true,
      engines: ['codex', 'claude'], access: null, pending_requests: 2,
      daemon: { state: 'green', slots_total: 2, slots_free: 2, sessions_running: 0, startable: true, default_cwd: '/srv' },
    });
    expect(ready.last_seen_at).toEqual(expect.any(String));
    expect(fleet.hosts.find((x) => x.id === 2)).toMatchObject({
      status: 'offline', daemon: null, reasons: [], pending_requests: 0, last_seen_at: null,
    });
    // The default (daemon-only) view also drops internal and expired hosts.
    expect((await h.remote.hosts()).map((x) => x.host_id)).toEqual([1]);
    // No pending map: the caller may not see host-access requests.
    expect((await h.remote.fleet(null)).hosts.every((x) => x.pending_requests === null)).toBe(true);
  });

  it('degrades one failing daemon view to problem/daemon_error instead of failing the list', async () => {
    const h = harness({ hosts: [host(1, 'a.example.org'), host(2, 'b.example.org')], hostDaemons: [daemon(1), daemon(2)] });
    await connect(h, 1);
    await connect(h, 2);
    const view = h.remote.daemon.view.bind(h.remote.daemon);
    vi.spyOn(h.remote.daemon, 'view').mockImplementation(async (id) => {
      if (id === 2) throw new Error('boom');
      return view(id);
    });
    const fleet = await h.remote.fleet(null);
    expect(fleet.hosts.find((x) => x.id === 1)!.status).toBe('ready');
    expect(fleet.hosts.find((x) => x.id === 2)).toMatchObject({ status: 'problem', reasons: ['daemon_error'], daemon: null });
  });

  it('reports an expired timed daemon as no daemon, a migration as setting up, and a disconnected daemon on a connected host as a problem', async () => {
    const h = harness({
      hosts: [host(1, 'expired.example.org'), host(2, 'fenced.example.org'), host(3, 'quiet.example.org')],
      hostDaemons: [
        daemon(1, { lifetime_minutes: 60, expires_at: new Date(Date.now() - 1000).toISOString() }),
        { ...daemon(2), settings: { ...daemon(2).settings, migration: { request_id: 'm', fenced: true } } },
        daemon(3),
      ],
    });
    await connect(h, 1);
    await connect(h, 2);
    // Host 3: the daemon connection ends while another connection to the host stays.
    h.presence.disconnect(await connect(h, 3));
    h.presence.attach({ connectionId: randomUUID(), hostId: 3, username: 'user', scope: { topic: 'relay', relay_id: 'r' } as never });
    const fleet = await h.remote.fleet(null);
    expect(fleet.hosts.find((x) => x.id === 1)).toMatchObject({ status: 'no_remote_start', daemon: null });
    expect(fleet.hosts.find((x) => x.id === 2)).toMatchObject({ status: 'setting_up', reasons: ['migration_pending'] });
    expect(fleet.hosts.find((x) => x.id === 2)!.daemon!.startable).toBe(false);
    expect(fleet.hosts.find((x) => x.id === 3)).toMatchObject({ status: 'problem', reasons: ['reconnecting'] });
    // The default view keeps collapsing migration_pending to daemon_error.
    expect((await h.remote.hosts()).find((x) => x.host_id === 2)!.health.reasons).toEqual(['daemon_error']);
  });

  it('shows insecure host access and closed-window hosts', async () => {
    const until = new Date(Date.now() + 30 * 60_000);
    const h = harness({
      hosts: [
        host(1, 'open.example.org', { secure: 0, insecureEnabledUntil: until }),
        host(2, 'closed.example.org', { secure: 0 }),
      ],
      hostDaemons: [daemon(1), daemon(2)],
    });
    await connect(h, 1);
    await connect(h, 2);
    const fleet = await h.remote.fleet(null);
    expect(fleet.hosts.find((x) => x.id === 1)).toMatchObject({ status: 'ready', access: { open: true, until: until.toISOString(), fleet: false } });
    expect(fleet.hosts.find((x) => x.id === 2)).toMatchObject({
      status: 'no_remote_start', reasons: ['insecure_window_closed'], access: { open: false, until: null, fleet: false },
    });
  });

  it('reports an open fleet window on the list and on every insecure host', async () => {
    const fleetUntil = new Date(Date.now() + 60 * 60_000).toISOString();
    const h = harness({
      hosts: [host(1, 'closed.example.org', { secure: 0 }), host(2, 'secure.example.org')],
      hostDaemons: [],
      versions: [
        { name: 'agent_messaging_enabled', version: '1' },
        { name: 'insecure_fleet_window_until', version: fleetUntil, updatedAt: at() },
      ],
    });
    const fleet = await h.remote.fleet(null);
    expect(fleet.fleet_window).toEqual({ open: true, until: fleetUntil });
    expect(fleet.hosts.find((x) => x.id === 1)!.access).toEqual({ open: true, until: fleetUntil, fleet: true });
    expect(fleet.hosts.find((x) => x.id === 2)!.access).toBeNull();
  });
});

describe('daemon start replay (owner mode)', () => {
  it('returns the original operation for a replay after the host stopped being startable', async () => {
    const h = harness({ hosts: [host(1, 'a.example.org')], hostDaemons: [daemon(1, { max_parallel: 1 })] });
    await connect(h, 1);
    const input = { host_id: 1, engine: 'codex' as const, title: 'Contact', prompt: 'hello', client_message_id: randomUUID() };
    const portal = { deviceId: randomUUID(), content: '', author: 'Chris' };
    const first = await h.remote.daemon.start(input, 'admin:1', portal);
    // The accepted start fills the only slot: a new start is busy, the replay is not.
    await expect(h.remote.daemon.start({ ...input, client_message_id: randomUUID() }, 'admin:1', portal)).rejects.toMatchObject({ code: 'daemon_busy' });
    expect(await h.remote.daemon.start(input, 'admin:1', portal)).toEqual(first);
    // Then remote starts are switched off on the host: a replay still answers 202's body.
    await h.remote.daemon.configureEnabled(1, false);
    await expect(h.remote.daemon.start({ ...input, client_message_id: randomUUID() }, 'admin:1', portal)).rejects.toMatchObject({ status: 403 });
    expect(await h.remote.daemon.start(input, 'admin:1', portal)).toEqual(first);
    // A changed body under the same key is still refused.
    await expect(h.remote.daemon.start({ ...input, title: 'Other' }, 'admin:1', portal)).rejects.toMatchObject({ status: 409 });
  });
});

describe('host access from a device (owner mode)', () => {
  it('audits the device actor on enable and lists each request with its engine', async () => {
    const h = harness({
      hosts: [host(1, 'a.example.org', { secure: 0 })],
      insecureAuthRequests: [{ id: 9, hostId: 1, status: 'pending', requestIp: null, engine: 'kimi', requestedAt: at(), updatedAt: at(), resolvedAt: null }],
    });
    const insecure = new InsecureWindowAdminService({ db: h.ctx.db, env: h.ctx.env, events: makeAdminEventsWriter(h.ctx.db) });
    expect(await insecure.listPending()).toEqual([
      expect.objectContaining({ id: 9, host_id: 1, fqdn: 'a.example.org', engine: 'kimi', expires_at: expect.any(String) }),
    ]);
    await insecure.enable(1, 15, { admin_user_id: 7, device_id: 'device-1' });
    const logs = (h.fake.tables.get(schema.logs) ?? []) as Array<{ action: string; details: string }>;
    const details = JSON.parse(logs.find((row) => row.action === 'admin.host.insecure_enable')!.details);
    expect(details).toMatchObject({ host_id: 1, actor: { admin_user_id: 7, device_id: 'device-1' } });
    expect(details).not.toHaveProperty('source');
  });
});

describe('daemon conversations in the agent snapshot (owner mode)', () => {
  const conversation = (hostId: number, id: string, sessionId: string | null) => ({
    id, hostId, owner: 'admin:1', engine: 'codex', username: 'user', cwd: '/srv', title: 'Task',
    addressId: randomUUID(), sessionId, activeMessageId: null, model: null, permissionMode: null,
    status: 'idle', lastActivityAt: at(), createdAt: at(),
  });
  const delivery = { state: 'replied', reason: null };
  const bound = (id: string, extra: Record<string, unknown> = {}) => ({
    id, upstream_session_id: 'native', presence: 'offline', relay_ready: false, read_only: false,
    notices: [], attention: null, pending_prompt: null, liveness: 'live',
    needs_operator: null, active_turn_started_at: '2026-11-29T10:00:00.000Z',
    last_operator_message: { message_id: 'm1', client_message_id: 'c1', created_at: '2026-11-29T09:59:00.000Z', delivery },
    ...extra,
  });

  it('passes the S5 fields of the bound Portal session through and sets liveness itself', async () => {
    const h = harness({
      hosts: [host(1, 'a.example.org')],
      hostDaemons: [daemon(1)],
      hostDaemonSessions: [conversation(1, 'logical', 'portal'), conversation(1, 'fresh', null)],
      hostDaemonPortalBindings: [{ daemonSessionId: 'logical', portalSessionId: 'portal' }],
    });
    await connect(h, 1);
    const { sessions } = await h.remote.project(1, [bound('portal')]);
    expect(sessions.find((s) => s.id === 'logical')).toMatchObject({
      liveness: 'sleeping',
      needs_operator: null,
      active_turn_started_at: '2026-11-29T10:00:00.000Z',
      last_operator_message: { message_id: 'm1', client_message_id: 'c1', delivery },
    });
    // Not yet bound: the owned path reports the fields as null, never absent.
    expect(sessions.find((s) => s.id === 'fresh')).toMatchObject({
      needs_operator: null, active_turn_started_at: null, last_operator_message: null,
    });
  });

  it('derives needs_operator from the notices of every binding', async () => {
    const h = harness({
      hosts: [host(1, 'a.example.org')],
      hostDaemons: [daemon(1)],
      hostDaemonSessions: [conversation(1, 'logical', 'current')],
      hostDaemonPortalBindings: [
        { daemonSessionId: 'logical', portalSessionId: 'older' },
        { daemonSessionId: 'logical', portalSessionId: 'current' },
      ],
    });
    await connect(h, 1);
    const notice = { id: 'n1', severity: 'blocker', since: '2026-11-29T09:00:00.000Z', summary: 'Needs credentials' };
    const { sessions } = await h.remote.project(1, [bound('older', { notices: [notice] }), bound('current')]);
    expect(sessions.find((s) => s.id === 'logical')).toMatchObject({
      notices: [notice],
      needs_operator: { kind: 'blocker', since: notice.since, summary: 'Needs credentials', severity: 'blocker' },
    });
  });

  it('never offers an expired timed daemon for a start or a resume', async () => {
    const h = harness({
      hosts: [host(1, 'expired.example.org')],
      hostDaemons: [daemon(1, { lifetime_minutes: 60, expires_at: new Date(Date.now() - 1000).toISOString() })],
      hostDaemonSessions: [conversation(1, 'logical', 'portal')],
      hostDaemonPortalBindings: [{ daemonSessionId: 'logical', portalSessionId: 'portal' }],
    });
    await connect(h, 1);
    const [card] = await h.remote.hosts();
    // The card keeps its keys; only `startable` follows the fleet view's rule.
    expect(card).toMatchObject({ host_id: 1, startable: false });
    expect(Object.keys(card!).sort()).toEqual(['access', 'default_cwd', 'engines', 'fqdn', 'free_slots', 'health', 'host_id', 'permission_modes', 'startable']);
    // Its waiting conversation is not offered as resumable (the deadline sweep may already have closed it).
    const projected = (await h.remote.project(1, [bound('portal')])).sessions.find((s) => s.id === 'logical')!;
    expect(projected.liveness).not.toBe('sleeping');
    expect(projected.relay_ready).toBe(false);
  });
});

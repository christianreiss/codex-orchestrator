import { LegacyDrainRegistry } from '../../../src/control-plane/legacy-drain.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { memoryOwner, persisted, type MemoryOwner } from '../../helpers/memory-owner.js';
import { hosts } from '../../../src/db/schema.js';
import { hashApiKey } from '../../../src/util/api-key-helpers.js';
import { bindOwnerPresence, ConnectionPresence } from '../../../src/control-plane/presence.js';
import { requestHost } from '../../../src/control-plane/state/admission.js';
import { stopHostActivity } from '../../../src/control-plane/state/host-activity.js';
import {
  checkpointConnectedHost,
  reconcileHostTransport,
  pruneHosts,
  recordHostContact,
} from '../../../src/services/host-lifecycle.js';
import {
  hostPruneGrace,
  hostPruneDeadlines,
  hostListenerReady,
  awaitHostReconnects,
  HOST_CHECKPOINTS_SINCE,
} from '../../../src/services/host-pruning.js';

const KEY = 'sk-host-key';
const day = 86_400_000;
const t = Date.parse('2026-12-03T02:15:12Z');
const iso = (x: number) => new Date(x).toISOString();
const instances: MemoryOwner[] = [];

function fixture(row: Record<string, unknown> = {}, since = t - 10 * day) {
  const h = memoryOwner({
    hosts: [
      {
        id: 7,
        fqdn: 'owner.test',
        status: 'active',
        engines: 'codex',
        apiKeyHash: hashApiKey(KEY),
        apiCalls: 1,
        createdAt: iso(t - 90 * day),
        lastContactAt: iso(t - 35 * day),
        expiresAt: null,
        ...row,
      },
    ],
    versions: [
      { name: HOST_CHECKPOINTS_SINCE, version: iso(since), updatedAt: iso(since) },
      { name: 'inactivity_window_days', version: '1', updatedAt: iso(since) },
    ],
  });
  instances.push(h);
  const presence = new ConnectionPresence((e) => {
    throw e;
  });
  bindOwnerPresence(h.owner, presence);
  return { ...h, presence, authenticated: (key = KEY) => requestHost(h.state.snapshot().hosts.get(7)!, key) };
}
afterEach(() => {
  for (const h of instances.splice(0)) {
    stopHostActivity(h.owner);
    h.close();
  }
});

describe('authenticated contacts under the owner', () => {
  it('accepts a keyless session but rechecks both rotated credentials and presented keys', async () => {
    const h = fixture();
    await expect(recordHostContact(h.db, h.authenticated(''), new Date(t))).resolves.toMatchObject({ id: 7 });
    const rotated = fixture({ apiKeyHash: hashApiKey('replacement') });
    await expect(recordHostContact(rotated.db, h.authenticated(''), new Date(t))).rejects.toMatchObject({
      code: 'invalid_api_key',
    });
    await expect(recordHostContact(h.db, h.authenticated('sk-other'), new Date(t))).rejects.toMatchObject({
      code: 'invalid_api_key',
    });
    const disabled = fixture({ status: 'disabled' });
    await expect(recordHostContact(disabled.db, h.authenticated(), new Date(t))).rejects.toMatchObject({
      code: 'host_disabled',
    });
  });

  it('acknowledges same-second temporary contacts with exact live timestamps and one persisted deadline', async () => {
    const h = fixture({ expiresAt: iso(t + 60_000) });
    await Promise.all([10, 20, 33].map((n) => recordHostContact(h.db, h.authenticated(), new Date(t + n))));
    expect(h.fake.updates).toHaveLength(1);
    expect((await recordHostContact(h.db, h.authenticated(), new Date(t + 999))).lastContactAt).toBe(
      iso(t + 999),
    );
    expect(h.fake.updates).toHaveLength(1);
    const next = await recordHostContact(h.db, h.authenticated(), new Date(t + 1001));
    expect(Date.parse(next.expiresAt!)).toBe(t + 7_201_000);
    expect(h.fake.updates).toHaveLength(2);
    // Hydrate a fresh owner from acknowledged SQL only.
    const restarted = fixture(persisted(h.fake, hosts)[0]!);
    await recordHostContact(restarted.db, restarted.authenticated(), new Date(t + 1002));
    expect(restarted.fake.updates).toHaveLength(0);
    await recordHostContact(restarted.db, restarted.authenticated(), new Date(t + 100));
    expect(restarted.fake.updates).toHaveLength(0);
    await expect(
      recordHostContact(restarted.db, restarted.authenticated(), new Date(t + 7_201_000)),
    ).rejects.toMatchObject({ code: 'host_expired' });
  });

  it('revalidates rotation and true expiry inside a queued temporary checkpoint', async () => {
    const rotating = fixture({ expiresAt: iso(t + 1000) });
    const admitted = rotating.authenticated();
    const execute = rotating.owner.execute.bind(rotating.owner);
    vi.spyOn(rotating.owner, 'execute').mockImplementationOnce(async (command) => {
      await mutateOwnerState(rotating.owner, {
        kind: 'test.rotate_host',
        payload: null,
        prepare(ctx) {
          ctx.draft.upsert('hosts', { ...ctx.snapshot.hosts.get(7)!, apiKeyHash: hashApiKey('replacement') });
          return null;
        },
      });
      return execute(command);
    });
    await expect(recordHostContact(rotating.db, admitted, new Date(t))).rejects.toMatchObject({
      code: 'invalid_api_key',
    });
    expect(rotating.fake.updates).toHaveLength(0);
    const expiring = fixture({ expiresAt: iso(t + 1000) });
    const run = expiring.owner.execute.bind(expiring.owner);
    vi.useFakeTimers();
    vi.setSystemTime(t);
    try {
      vi.spyOn(expiring.owner, 'execute').mockImplementationOnce((command) => {
        vi.setSystemTime(t + 1001);
        return run(command);
      });
      await expect(
        recordHostContact(expiring.db, expiring.authenticated(), new Date(t)),
      ).rejects.toMatchObject({ code: 'host_expired' });
      expect(expiring.fake.updates).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('survives a restart with fresh evidence, late reconnect, then really expires an abandoned host', async () => {
    const h = fixture();
    await recordHostContact(h.db, h.authenticated(), new Date(t));
    await recordHostContact(h.db, h.authenticated(), new Date(t + 2 * 3_600_000));
    expect(h.fake.updates).toHaveLength(1);
    const restarted = fixture(persisted(h.fake, hosts)[0]!);
    awaitHostReconnects(restarted.owner);
    expect(hostPruneGrace(restarted.owner)).toBe(Infinity);
    expect(await pruneHosts(restarted.db, undefined, new Date(t + 27 * 3_600_000))).toBe(0);
    hostListenerReady(restarted.owner, t + 27 * 3_600_000);
    // Several hours beyond even the post-listen grace: a recent lost RAM observation remains protected.
    expect(await pruneHosts(restarted.db, undefined, new Date(t + 29 * 3_600_000))).toBe(0);
    await recordHostContact(restarted.db, restarted.authenticated(), new Date(t + 29 * 3_600_000));
    expect(restarted.fake.updates).toHaveLength(1);
    expect(await pruneHosts(restarted.db, undefined, new Date(t + 60 * 3_600_000))).toBe(1);
  });

  it('bounds unknown legacy freshness once and gives explicit expiry precedence over startup grace', async () => {
    const legacy = fixture({}, t);
    hostListenerReady(legacy.owner, t + 6 * 3_600_000);
    expect(await pruneHosts(legacy.db, undefined, new Date(t + day - 1))).toBe(0);
    expect(await pruneHosts(legacy.db, undefined, new Date(t + day + 1))).toBe(1);
    const temp = fixture({ expiresAt: iso(t) });
    awaitHostReconnects(temp.owner);
    expect(await pruneHosts(temp.db, undefined, new Date(t))).toBe(1);
  });

  it.each([0, 1])('stores only first open and last close for overlapping permanent transports (api_calls=%s)', async (apiCalls) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(t);
    try {
      const h = fixture({ apiCalls });
      const attach = (key: string) => h.presence.attach({
        hostId: 7, connectionId: key, username: 'test', scope: { topic: 'session', session_id: key },
      });
      const first = attach('first');
      await reconcileHostTransport(h.owner, 7);
      const second = attach('second');
      await reconcileHostTransport(h.owner, 7);
      expect(h.state.snapshot().hosts.get(7)?.transportPruneGuard).toBe('open');
      clock.mockReturnValue(t + 8 * 3_600_000);
      await checkpointConnectedHost(h.db, 7, new Date(Date.now()));
      await recordHostContact(h.db, h.authenticated(), new Date(Date.now()));
      first.detach();
      await reconcileHostTransport(h.owner, 7);
      expect(h.fake.updates).toHaveLength(1);
      expect(await pruneHosts(h.db, undefined, new Date(Date.now()))).toBe(0);
      second.detach();
      await reconcileHostTransport(h.owner, 7);
      await reconcileHostTransport(h.owner, 7);
      expect(h.fake.updates).toHaveLength(2);
      expect(h.state.snapshot().hosts.get(7)).toMatchObject({
        transportPruneGuard: iso(Date.now()), lastContactAt: iso(Date.now()),
      });
      const detached = h.state.snapshot().hosts.get(7)!;
      const due = hostPruneDeadlines(detached, 7, null, 0, iso(t - 10 * day));
      expect(apiCalls ? due.inactive : due.never_provisioned).toBe(Date.now() + (apiCalls ? 7 * day : 1_800_000) + 1);
      // First later HTTP contact replaces the precise close bound with the normal coarse window.
      clock.mockReturnValue(Date.now() + 1000);
      await recordHostContact(h.db, h.authenticated(), new Date(Date.now()));
      expect(h.state.snapshot().hosts.get(7)?.transportPruneGuard).toBeNull();
      expect(h.fake.updates).toHaveLength(3);
    } finally { clock.mockRestore(); }
  });

  it('rechecks a queued last-close and a competing prune against a replacement transport', async () => {
    const h = fixture({ apiCalls: 0 });
    const attach = (id: string) => h.presence.attach({
      hostId: 7, connectionId: id, username: 'test', scope: { topic: 'session', session_id: id },
    });
    const initial = attach('initial');
    await reconcileHostTransport(h.owner, 7);
    initial.detach();
    const run = h.owner.execute.bind(h.owner);
    let replacement: ReturnType<typeof attach> | undefined;
    vi.spyOn(h.owner, 'execute').mockImplementationOnce((command) => {
      replacement = attach('replacement');
      return run(command);
    });
    await reconcileHostTransport(h.owner, 7);
    await reconcileHostTransport(h.owner, 7);
    expect(h.fake.updates).toHaveLength(1);
    expect(h.state.snapshot().hosts.get(7)?.transportPruneGuard).toBe('open');
    expect(await pruneHosts(h.db, undefined, new Date(Date.now() + 10 * day))).toBe(0);
    replacement!.detach();
    await reconcileHostTransport(h.owner, 7);
    // Prune selected a stale row. Its fenced recheck sees the new authenticated connection.
    vi.spyOn(h.owner, 'execute').mockImplementationOnce((command) => {
      attach('in-prune-queue');
      return run(command);
    });
    expect(await pruneHosts(h.db, undefined, new Date(Date.now() + 10 * day))).toBe(0);
  });

  it('persists the observed disconnect when a legacy lease is still fresh at delayed reconciliation', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(t);
    const h = fixture({ apiCalls: 0 });
    const legacy = new LegacyDrainRegistry(h.owner, [], { session: 60_000, relay: 60_000 });
    try {
      vi.spyOn(legacy, 'hostActivity').mockReturnValue({ connected: true, lastAt: t - 1000 });
      const socket = h.presence.attach({ hostId: 7, connectionId: 'old', username: 'test', scope: { topic: 'session', session_id: 'old' } });
      await reconcileHostTransport(h.owner, 7);
      clock.mockReturnValue(t + 1000);
      socket.detach();
      clock.mockReturnValue(t + 20_000);
      await reconcileHostTransport(h.owner, 7);
      const host = h.state.snapshot().hosts.get(7)!;
      expect(host.lastContactAt).toBe(iso(t + 1000));
      expect(host.transportPruneGuard).toBe(iso(t + 1000));
    } finally { legacy.close(); clock.mockRestore(); }
  });

  it('resumes coarse crash protection when a legacy lease is the only remaining contact', async () => {
    const h = fixture({ apiCalls: 0, lastContactAt: iso(t), transportPruneGuard: iso(t) });
    const legacy = new LegacyDrainRegistry(h.owner, [], { session: 60_000, relay: 60_000 });
    try {
      vi.spyOn(legacy, 'hostActivity').mockReturnValue({ connected: true, lastAt: t + 300_000 });
      await checkpointConnectedHost(h.db, 7, new Date(t + 300_000));
      const host = h.state.snapshot().hosts.get(7)!;
      expect(host.transportPruneGuard).toBeNull();
      expect(host.lastContactAt).toBe(iso(t + 300_000));
      const reboot = hostPruneDeadlines(host, 0, null, 0, iso(t - day));
      expect(reboot.never_provisioned).toBe(t + 300_000 + 300_000 + 1_800_001);
    } finally { legacy.close(); }
  });

  it('holds a new connection ACK behind a prepared old close until the replacement open is durable', async () => {
    const h = fixture({ apiCalls: 0 });
    const attach = (id: string) => h.presence.attach({
      hostId: 7, connectionId: id, username: 'test', scope: { topic: 'session', session_id: id },
    });
    const first = attach('first');
    await reconcileHostTransport(h.owner, 7);
    first.detach();
    let entered!: () => void, release!: () => void;
    const running = new Promise<void>((resolve) => { entered = resolve; });
    const fence = new Promise<void>((resolve) => { release = resolve; });
    const run = h.owner.execute.bind(h.owner);
    vi.spyOn(h.owner, 'execute').mockImplementationOnce((command) => run({
      ...command,
      async prepare(snapshot, revision) {
        const prepared = await command.prepare(snapshot, revision);
        return { ...prepared, async persist(tx) {
          const state = await prepared.persist(tx);
          entered();
          await fence;
          return state;
        } };
      },
    }));
    const close = reconcileHostTransport(h.owner, 7);
    await running;
    attach('replacement');
    let acknowledged = false;
    const reopen = reconcileHostTransport(h.owner, 7).then(() => { acknowledged = true; });
    try {
      await Promise.resolve();
      expect(acknowledged).toBe(false);
      expect(h.state.snapshot().hosts.get(7)?.transportPruneGuard).toBe('open');
    } finally { release(); }
    await Promise.all([close, reopen]);
    expect(acknowledged).toBe(true);
    expect(h.fake.updates).toHaveLength(3);
    expect(persisted(h.fake, hosts)[0]?.transportPruneGuard).toBe('open');
  });

  it('clears an open guard after suspension without manufacturing a fresh contact', async () => {
    const h = fixture({ apiCalls: 0 });
    const old = h.presence.attach({ hostId: 7, connectionId: 'old', username: 'test', scope: { topic: 'session', session_id: 'old' } });
    await reconcileHostTransport(h.owner, 7);
    const last = h.state.snapshot().hosts.get(7)?.lastContactAt;
    await mutateOwnerState(h.owner, { kind: 'test.suspend', payload: {}, prepare(ctx) {
      ctx.draft.upsert('hosts', { ...ctx.snapshot.hosts.get(7)!, status: 'disabled' });
      return null;
    } });
    await reconcileHostTransport(h.owner, 7);
    const host = h.state.snapshot().hosts.get(7)!;
    expect(Number.isFinite(Date.parse(host.transportPruneGuard!))).toBe(true);
    expect(host.lastContactAt).toBe(last);
    old.detach();
    await expect(recordHostContact(h.db, h.authenticated())).rejects.toMatchObject({ code: 'host_disabled' });
  });

  it('never promotes temporary authority or extends its expiry through a transport or a recovery bound', async () => {
    const h = fixture({ apiCalls: 0, expiresAt: iso(t + 60_000), transportPruneGuard: iso(t + day) });
    h.presence.attach({ hostId: 7, connectionId: 'tmp', username: 'test', scope: { topic: 'session', session_id: 'tmp' } });
    await reconcileHostTransport(h.owner, 7);
    expect(h.fake.updates).toHaveLength(0);
    expect(await pruneHosts(h.db, undefined, new Date(t + 60_000))).toBe(1);
  });
});

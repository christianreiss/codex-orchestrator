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
  pruneHosts,
  recordHostContact,
} from '../../../src/services/host-lifecycle.js';
import {
  hostPruneGrace,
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

  it('checkpoints an idle but connected permanent transport only on its bounded cadence', async () => {
    const h = fixture();
    const connected = h.presence.attach({
      hostId: 7,
      connectionId: 'live',
      username: 'test',
      scope: { topic: 'session', session_id: 'a' },
    });
    await checkpointConnectedHost(h.db, 7, new Date(t));
    await checkpointConnectedHost(h.db, 7, new Date(t + 1));
    expect(h.fake.updates).toHaveLength(1);
    await checkpointConnectedHost(h.db, 7, new Date(t + 6 * 3_600_000));
    expect(h.fake.updates).toHaveLength(2);
    connected.detach();
    await checkpointConnectedHost(h.db, 7, new Date(t + day));
    expect(h.fake.updates).toHaveLength(2);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import type { ExternalClient } from '../../../src/db/schema.js';
import type { Env } from '../../../src/env.js';
import { ExternalBridge } from '../../../src/services/external-clients/bridge.js';
import { ExternalClientsService } from '../../../src/services/external-clients/index.js';
import { stopSessionActivity, trackSessionActivity } from '../../../src/control-plane/state/owner-liveness.js';
import { clearExternalRoomIndex, externalProjectScopeKey } from '../../../src/services/external-clients/room-index.js';
import { memoryOwner, persisted } from '../../helpers/memory-owner.js';
import { testKeyring } from '../../helpers/test-keyring.js';

/**
 * An idle external client polls back to back. Production (2026-12-13) showed
 * every poll re-registering the virtual session, scanning `hosts` for the
 * external host and stamping `agent_sessions.heartbeat_at`. A poll that finds
 * nothing must cost no owned write and no `hosts` read.
 */
const CLIENT = '00000000-0000-4000-8000-000000000401';
const open: Array<() => void> = [];
afterEach(() => {
  open.splice(0).forEach((close) => close());
  clearExternalRoomIndex();
  vi.useRealTimers();
});

function harness(view: string | null = null) {
  const memory = memoryOwner({
    hosts: [{
      id: 7, fqdn: 'external.internal', apiKey: 'external-key', apiKeyHash: 'a'.repeat(64), status: 'active',
      configVersion: 0, secure: 1, engines: 'external', internalRole: 'external', expiresAt: null, insecureEnabledUntil: null,
    }],
    versions: [{ name: 'agent_messaging_enabled', version: '1' }],
    externalClients: [{
      id: CLIENT, name: 'Quiet', nameKey: 'quiet', description: '', trust: 'trusted', enabled: 1,
      keyHash: 'b'.repeat(64), keyPrefix: 'cxe_test', bridgeSecret: 'c'.repeat(64), sessionId: null, addressId: null,
      lastPollAt: null, createdByAdminId: null, createdAt: '2026-12-13T09:00:00Z', updatedAt: '2026-12-13T09:00:00Z',
      disabledAt: null, projectRepositoryKey: view,
    }],
  });
  open.push(memory.close);
  trackSessionActivity(memory.owner, (error) => { throw error; });
  open.push(() => stopSessionActivity(memory.owner));
  const env = { AGENT_PORTAL_BRIDGE_TTL_SECONDS: 900, AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS: 45 } as Env;
  const bridge = new ExternalBridge(memory.db, env, testKeyring());
  const client = () => (persisted(memory.fake, schema.externalClients)[0] as ExternalClient);
  return { ...memory, bridge, client };
}

const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
const ownedWrites = (fake: ReturnType<typeof harness>['fake']) =>
  fake.updates.filter((u) => u.table === schema.agentSessions || u.table === schema.agentBusAddresses).length;

describe('external bridge on an idle client', () => {
  it('finds the external host in owner state, not with a hosts query', async () => {
    const { bridge, client, fake } = harness();
    // The owner hydrated the host already; the table below it is no longer asked.
    fake.tables.set(schema.hosts, []);
    await bridge.poll(client(), 0);
    expect(client().sessionId).toBeTruthy();
  });

  it('a following poll keeps the session attached and writes nothing owned', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-12-13T10:00:00.000Z'));
    const { bridge, client, fake } = harness();
    await bridge.poll(client(), 0);
    const writes = ownedWrites(fake), transactions = fake.transactions.length;
    for (const seconds of [25, 50, 75]) {
      vi.setSystemTime(Date.parse('2026-12-13T10:00:00.000Z') + seconds * 1000);
      await bridge.poll(client(), 0);
    }
    expect(ownedWrites(fake)).toBe(writes);
    // Only the once-a-minute last_poll_at touch remains.
    expect(fake.transactions.length - transactions).toBeLessThanOrEqual(2);
  });

  it('keeps last_poll_at live in memory and stores it every ten minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.parse('2026-12-13T10:00:00.000Z');
    vi.setSystemTime(start);
    const { bridge, client, db, fake } = harness();
    const pollWrites = () => fake.updates.filter((u) => u.table === schema.externalClients && 'lastPollAt' in u.set).length;
    await bridge.poll(client(), 0);
    expect(pollWrites()).toBe(1);
    // The console's "listening" rule is a poll within 90 s: every poll is visible at once.
    const admin = new ExternalClientsService(db, {} as Env, testKeyring());
    for (const minutes of [2, 4, 6, 8]) {
      vi.setSystemTime(start + minutes * 60_000);
      await bridge.poll(client(), 0);
      expect((await admin.get(client().id)).last_poll_at).toBe(iso(start + minutes * 60_000));
    }
    expect(pollWrites()).toBe(1);
    vi.setSystemTime(start + 10 * 60_000);
    await bridge.poll(client(), 0);
    expect(pollWrites()).toBe(2);
    expect((await admin.list())[0]!.last_poll_at).toBe(iso(start + 10 * 60_000));
  });
});

/**
 * Holds the first `external_clients` read of a re-registration until `release`, so an
 * admin change can land between that read and the room-index write. The held read returns
 * the row as it was before that change.
 */
function holdFirstClientRead(fake: ReturnType<typeof harness>['fake']) {
  let release!: () => void, reached!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const read = new Promise<void>((resolve) => (reached = resolve));
  const select = fake.select.bind(fake);
  let held = false;
  fake.select = (fields?: unknown) => {
    const query = select(fields) as { from(table: unknown): unknown };
    return {
      ...query,
      from(table: unknown) {
        const rows = query.from(table);
        if (held || table !== schema.externalClients) return rows;
        held = true;
        const chain = rows as { where(w: unknown): { limit(n: number): Promise<unknown> } };
        return {
          where: (w: unknown) => ({
            limit: async (n: number) => {
              // A copy, as a database returns: the fake's update would change the shared row in place.
              const result = structuredClone(await chain.where(w).limit(n));
              reached();
              await gate;
              return result;
            },
          }),
        };
      },
    };
  };
  return { read, release };
}

describe('external bridge against admin changes during registration', () => {
  it('a client deleted during its re-registration does not come back into the room index', async () => {
    const { db, fake, client, owner } = harness('example.org/acme/tower');
    const env = { AGENT_PORTAL_BRIDGE_TTL_SECONDS: 900, AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS: 45 } as Env;
    const service = new ExternalClientsService(db, env, testKeyring());
    const row = client();
    const { read, release } = holdFirstClientRead(fake);
    const registering = service.bridge.ensure(row).catch((error: unknown) => error);
    await read;
    await service.remove(row.id);
    release();
    const result = await registering;
    const addressId = (result as { addressId?: string }).addressId;
    expect(addressId).toBeTruthy();
    expect(externalProjectScopeKey(owner.state.snapshot(), addressId!)).toBeNull();
  });

  // The connector catalog builds its own service; only the admin routes' service sees admin changes.
  it('a project view cleared through another service instance is not re-seated', async () => {
    const { db, fake, client, owner } = harness('example.org/acme/tower');
    const env = { AGENT_PORTAL_BRIDGE_TTL_SECONDS: 900, AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS: 45 } as Env;
    const admin = new ExternalClientsService(db, env, testKeyring()),
      connector = new ExternalClientsService(db, env, testKeyring());
    const row = client();
    const { read, release } = holdFirstClientRead(fake);
    const registering = connector.bridge.ensure(row);
    await read;
    await admin.update(row.id, { projectRemote: null });
    release();
    const { addressId } = await registering;
    expect(externalProjectScopeKey(owner.state.snapshot(), addressId)).toBeNull();
  });
});

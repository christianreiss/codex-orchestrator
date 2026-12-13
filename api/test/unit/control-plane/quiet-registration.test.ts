import { afterEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { registerOwnedMessagingSession } from '../../../src/control-plane/state/session-registration.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { stageUpdate } from '../../../src/control-plane/state/rows.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import type { Env } from '../../../src/env.js';
import type { Host } from '../../../src/db/schema.js';
import { memoryOwner } from '../../helpers/memory-owner.js';

/**
 * A repeat registration of an unchanged session (the external bridge refreshes
 * its virtual session every 30 s) must not write: production saw ~2,800 a day
 * each of launch_name, binding and bridge-expiry rewrites with nothing changed.
 */
const TTL = 3600;
const env = { AGENT_PORTAL_BRIDGE_TTL_SECONDS: TTL } as Env;
const SESSION = '0f0e0d0c-0b0a-4908-8706-050403020100';
const open: Array<() => void> = [];
afterEach(() => {
  open.splice(0).forEach((close) => close());
  vi.useRealTimers();
});

function harness() {
  const { fake, owner, presence, close } = memoryOwner({
    hosts: [{
      id: 2, fqdn: 'external.internal', apiKey: 'key-2', apiKeyHash: null, status: 'active', configVersion: 0,
      secure: 1, engines: 'external', internalRole: 'external', expiresAt: null, insecureEnabledUntil: null,
    }],
    versions: [{ name: 'agent_messaging_enabled', version: '1' }],
  });
  open.push(close);
  const host = (fake.tables.get(schema.hosts) as Host[])[0]!;
  const register = () =>
    registerOwnedMessagingSession(owner, host, {
      engine: 'external' as 'claude',
      username: 'external-client',
      cwd: '/external/client',
      invocationKind: 'interactive',
      sessionId: SESSION,
      bridgeToken: `token-${'x'.repeat(48)}`,
      continuity: 'reset',
      fixedName: 'Quiet',
      adapterProtocol: 'external-rest-v1',
      adapterCapabilities: { execution_contract_version: 2, shared_room_chat_version: 1 },
    }, env);
  const events: string[] = [];
  open.push(wsPublisher.subscribe((event) => events.push(event.type)));
  /** The session's own connection, as the wrapper's control stream or an external poll holds it. */
  const attach = () => {
    const session = owner.state.snapshot().sessions.get(SESSION)!;
    presence.attach({
      connectionId: 'fixture', hostId: 2, username: 'external-client',
      scope: { topic: 'session', session_id: SESSION, binding_generation: session.bindingGeneration },
    });
  };
  return { fake, owner, register, events, attach };
}

describe('repeat registration of an unchanged session', () => {
  it('writes nothing, publishes nothing and answers the stored bridge expiry', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-12-13T10:00:00.000Z'));
    const { fake, owner, register, events, attach } = harness();
    const first = await register();
    expect(first.name_status).toBe('assigned');
    attach();
    const writes = fake.updates.length + fake.inserts.length, transactions = fake.transactions.length, published = events.length;
    const revision = owner.state.revision().sequence;

    vi.setSystemTime(Date.parse('2026-12-13T10:00:30.000Z'));
    const second = await register();

    expect(fake.updates.length + fake.inserts.length).toBe(writes);
    expect(fake.transactions.length).toBe(transactions);
    expect(owner.state.revision().sequence).toBe(revision);
    expect(events.slice(published)).toEqual([]);
    expect(second.expires_at).toBe(first.expires_at);
    expect(second.address).toEqual(first.address);
    expect(owner.state.snapshot().sessions.get(SESSION)!.bridgeExpiresAt).toBe(first.expires_at);
  });

  it('renews the bridge expiry of a connected session once less than half the TTL is left', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-12-13T10:00:00.000Z'));
    const { owner, register, attach } = harness();
    const first = await register();
    attach();
    vi.setSystemTime(Date.parse('2026-12-13T10:29:00.000Z'));
    expect((await register()).expires_at).toBe(first.expires_at);
    vi.setSystemTime(Date.parse('2026-12-13T10:31:00.000Z'));
    const renewed = await register();
    expect(renewed.expires_at).toBe('2026-12-13T11:31:00Z');
    const session = owner.state.snapshot().sessions.get(SESSION)!;
    expect(session.bridgeExpiresAt).toBe(renewed.expires_at);
    // The heartbeat was written at 10:29 (older than five minutes then), not again two minutes later.
    expect(session.heartbeatAt).toBe('2026-12-13T10:29:00Z');
  });

  it('still resets a live receiver heartbeat and refreshes an old last-seen time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-12-13T10:00:00.000Z'));
    const { fake, owner, register, events, attach } = harness();
    await register();
    attach();
    const addressId = owner.state.snapshot().sessions.get(SESSION)!.agentBusAddressId!;
    await mutateOwnerState(owner, { kind: 'test.receiver', payload: {}, prepare(context) {
      stageUpdate(context, 'agentBusAddresses', addressId, { receiveHeartbeatAt: '2026-12-13T10:00:05.000Z' });
      return null;
    } });
    const writes = fake.updates.length, published = events.length;
    vi.setSystemTime(Date.parse('2026-12-13T10:00:30.000Z'));
    await register();
    expect(owner.state.snapshot().table('agentBusAddresses').get(addressId)!.receiveHeartbeatAt).toBeNull();
    expect(fake.updates.length).toBeGreaterThan(writes);
    expect(events.slice(published)).toContain('agent_messaging.address.changed');

    // An address last seen long ago is seen again.
    vi.setSystemTime(Date.parse('2026-12-13T10:20:00.000Z'));
    await register();
    expect(owner.state.snapshot().table('agentBusAddresses').get(addressId)!.lastSeenAt).toBe('2026-12-13T10:20:00Z');
  });

  it('a session that is not connected is seen again at every registration', async () => {
    // Its last-seen time is how long it keeps claims, Git leases and its
    // address against a newer launch: a registration is proof of life.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-12-13T10:00:00.000Z'));
    const { owner, register } = harness();
    await register();
    vi.setSystemTime(Date.parse('2026-12-13T10:04:00.000Z'));
    await register();
    const session = owner.state.snapshot().sessions.get(SESSION)!;
    expect(session.heartbeatAt).toBe('2026-12-13T10:04:00Z');
    expect(owner.state.snapshot().table('agentBusAddresses').get(session.agentBusAddressId!)!.lastSeenAt).toBe('2026-12-13T10:04:00Z');
  });
});

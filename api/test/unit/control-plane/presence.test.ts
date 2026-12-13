import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { ConnectionPresence } from '../../../src/control-plane/presence.js';

describe('connection-owned presence', () => {
  it('starts empty and distinguishes native session, receiver and upstream connection', () => {
    const presence = new ConnectionPresence(vi.fn()),
      session = randomUUID(),
      connection = randomUUID();
    const base = { connectionId: connection, hostId: 1, username: 'user' };
    expect(presence.hasSession(session, 1)).toBe(false);
    const native = presence.attach({
      ...base,
      scope: { topic: 'session', session_id: session, binding_generation: 1 },
    });
    const receiver = presence.attach({
      ...base,
      scope: {
        topic: 'receiver',
        session_id: session,
        binding_generation: 1,
        receiver_generation: 'receiver-1',
      },
    });
    expect(presence.hasSession(session, 1)).toBe(true);
    expect(presence.hasReceiver(session, 1, 'receiver-1')).toBe(true);
    receiver.detach();
    expect(presence.hasSession(session, 1)).toBe(true);
    expect(presence.hasReceiver(session, 1, 'receiver-1')).toBe(false);
    native.detach();
    expect(presence.size()).toBe(0);
  });
  it('a delayed old-generation detach never evicts a replacement', () => {
    const presence = new ConnectionPresence(vi.fn()),
      session = randomUUID();
    const old = presence.attach({
      connectionId: 'old',
      hostId: 1,
      username: 'u',
      scope: { topic: 'session', session_id: session, binding_generation: 1 },
    });
    const fresh = presence.attach({
      connectionId: 'new',
      hostId: 1,
      username: 'u',
      scope: { topic: 'session', session_id: session, binding_generation: 2 },
    });
    presence.disconnect('old');
    old.detach();
    expect(presence.hasSession(session, 1)).toBe(false);
    expect(presence.hasSession(session, 2)).toBe(true);
    fresh.detach();
    expect(presence.size()).toBe(0);
  });
  it('retains exact relay/provider membership and clears it on owner loss', () => {
    const presence = new ConnectionPresence(vi.fn()),
      changed = vi.fn();
    presence.subscribe(changed);
    presence.attach({
      connectionId: 'upstream',
      hostId: 1,
      username: 'u',
      scope: { topic: 'relay', relay_id: 'relay-id' },
    });
    presence.attach({
      connectionId: 'upstream',
      hostId: 1,
      username: 'u',
      scope: { topic: 'provider', provider_session_id: 'provider-id' },
    });
    expect(presence.hasRelay('relay-id')).toBe(true);
    expect(presence.hasProvider('provider-id')).toBe(true);
    presence.close();
    expect(presence.hasRelay('relay-id')).toBe(false);
    expect(presence.hasProvider('provider-id')).toBe(false);
    expect(changed).toHaveBeenCalledTimes(4);
  });
});

describe('presence edges that flip nothing', () => {
  it('a second connection of a connected session or daemon and dropping one of two are not flips', () => {
    const presence = new ConnectionPresence(vi.fn()),
      session = randomUUID();
    const flips: boolean[] = [];
    presence.subscribe((change) => flips.push(presence.flipsConnected(change)), { metadata: true });
    const on = (connectionId: string, scope: Parameters<ConnectionPresence['attach']>[0]['scope']) =>
      presence.attach({ connectionId, hostId: 1, username: 'u', scope });
    const sessionScope = { topic: 'session' as const, session_id: session, binding_generation: 1 };
    const first = on('a', sessionScope);
    const second = on('b', sessionScope);
    first.detach();
    second.detach();
    expect(flips).toEqual([true, false, false, true]);
    flips.length = 0;
    const daemon = { topic: 'daemon' as const, native_instance_id: 'inst' };
    const d1 = on('c', daemon);
    const d2 = on('d', daemon);
    d2.detach();
    d1.detach();
    expect(flips).toEqual([true, false, false, true]);
    flips.length = 0;
    // A receiver or relay edge is always reported: the tick reads them per generation.
    const r = on('e', { topic: 'receiver', session_id: session, binding_generation: 1, receiver_generation: 'g' });
    on('f', { topic: 'receiver', session_id: session, binding_generation: 1, receiver_generation: 'h' });
    r.detach();
    expect(flips).toEqual([true, true, true]);
  });

  it('dropping the native instance of a session is a flip while a plain connection stays', () => {
    const presence = new ConnectionPresence(vi.fn()),
      session = randomUUID();
    const flips: boolean[] = [];
    presence.subscribe((change) => flips.push(presence.flipsConnected(change)), { metadata: true });
    const scope = { topic: 'session' as const, session_id: session, binding_generation: 1 };
    const on = (connectionId: string, native_instance_id?: string) =>
      presence.attach({ connectionId, hostId: 1, username: 'u', scope: native_instance_id ? { ...scope, native_instance_id } : scope });
    // The portal state feed carries no instance id, the native control feed does.
    on('state');
    const native = on('control', 'inst');
    // A second connection of the same instance (an external client's next poll) is still no flip.
    const again = on('control-2', 'inst');
    again.detach();
    native.detach();
    expect(flips).toEqual([true, true, false, false, true]);
  });
});

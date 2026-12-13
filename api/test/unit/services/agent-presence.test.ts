/**
 * Unit coverage for derived agent presence.
 *
 * Every way it can be wrong is silent. Presence that reads too generous does
 * not throw: it routes a call to an agent that is not there and strands the
 * caller until the message expires. Presence that reads too strict reclaims a
 * lease from under an agent that was merely quiet.
 *
 * The regression behind these tests: the stored `readiness` alone reported
 * peers as reachable a month after they died, because it is written once at
 * registration. Presence follows the live connection; neither `readiness` nor a
 * stored time may stand in for it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { ownedAddressPresence } from '../../../src/control-plane/state/presence-notices.js';
import { isFreshPresenceTimestamp, isPresent } from '../../../src/services/agent-presence.js';
import { memoryOwner } from '../../helpers/memory-owner.js';
import { bridgeSession, busAddress } from '../../helpers/owner-rows.js';

const open: Array<() => void> = [];
afterEach(() => open.splice(0).forEach((close) => close()));

const RECEIVER = {
  generation: 'generation-1',
  protocol: 'codex-queue-v1',
  native_session_id: 'native',
  heartbeat_at: '2026-01-01T00:00:00Z',
  failure: null,
  probes: { peer: {} },
};

/** One address with its session, and the connections the test opens for it. */
function fixture(address: Record<string, unknown> = {}, session: Record<string, unknown> | null = {}) {
  const { owner, state, presence, close } = memoryOwner({
    agentSessions: session
      ? [{ ...bridgeSession('session-1', 'bridge', { id: 1, apiKey: 'fixture' }, { agentBusAddressId: 'address-1' }), ...session }]
      : [],
    agentBusAddresses: [{
      ...busAddress('address-1', 1, { readiness: 'resumable', currentSessionId: 'session-1', bindingGeneration: 1 }),
      ...address,
    }],
  });
  open.push(close);
  const attach = (scope: Parameters<typeof presence.attach>[0]['scope']) =>
    presence.attach({ connectionId: String(scope.topic), hostId: 1, username: 'worker', scope });
  return {
    connect: () => attach({ topic: 'session', session_id: 'session-1', binding_generation: 1, native_instance_id: 'instance' }),
    receive: (generation = RECEIVER.generation) =>
      attach({ topic: 'receiver', session_id: 'session-1', binding_generation: 1, receiver_generation: generation }),
    read: () => ownedAddressPresence(owner, state.snapshot(), state.snapshot().addresses.get('address-1')!),
  };
}

describe('ownedAddressPresence', () => {
  it('reports a connected session as online even though readiness says resumable', () => {
    const f = fixture();
    expect(f.read()).toBe('offline');
    f.connect();
    expect(f.read()).toBe('online');
  });

  it('promotes to listening only while the receiver can take a pushed message now', () => {
    const f = fixture({}, { receiver: RECEIVER });
    f.connect();
    expect(f.read()).toBe('online');
    const receiver = f.receive();
    expect(f.read()).toBe('listening');
    receiver.detach();
    expect(f.read()).toBe('online');
  });

  it.each([
    ['a failed receiver', { ...RECEIVER, failure: 'adapter_disconnected' }],
    ['a receiver without the peer source', { ...RECEIVER, probes: { portal: {} } }],
    ['another receiver generation', { ...RECEIVER, generation: 'generation-2' }],
    ['no registered receiver', null],
  ])('falls back to online with %s under a live session', (_name, receiver) => {
    const f = fixture({}, { receiver });
    f.connect();
    f.receive();
    expect(f.read()).toBe('online');
  });

  it('drops a session whose connection ended, which is the crash path, whatever its stored times say', () => {
    const f = fixture({ receiveHeartbeatAt: new Date().toISOString() }, { heartbeatAt: new Date().toISOString() });
    const connection = f.connect();
    connection.detach();
    expect(f.read()).toBe('offline');
  });

  it('drops a finished session immediately even while its connection is still open', () => {
    const f = fixture({}, { endedAt: new Date().toISOString(), receiver: RECEIVER });
    f.connect();
    f.receive();
    expect(f.read()).toBe('offline');
  });

  it('does not count a session bound to an older address generation', () => {
    const f = fixture({ bindingGeneration: 2 });
    f.connect();
    expect(f.read()).toBe('offline');
  });

  it('treats a reaped binding with no session row as gone', () => {
    expect(fixture({ currentSessionId: null }, null).read()).toBe('offline');
    expect(fixture({}, null).read()).toBe('offline');
  });

  it('separates resumable from offline on the upstream session id alone', () => {
    expect(fixture({ lastUpstreamSessionId: 'upstream-1' }).read()).toBe('resumable');
    expect(fixture({ lastUpstreamSessionId: null }).read()).toBe('offline');
  });

  it.each([{ readiness: 'disabled' }, { enabled: 0 }, { archivedAt: '2026-09-04T12:00:30Z' }])(
    'reports disabled for %j, and no live connection resurrects it',
    (off) => {
      const f = fixture(off, { receiver: RECEIVER });
      expect(f.read()).toBe('disabled');
      f.connect();
      f.receive();
      expect(f.read()).toBe('disabled');
    },
  );
});

describe('isFreshPresenceTimestamp', () => {
  const cutoff = Date.parse('2026-09-04T12:00:00Z');
  const now = Date.parse('2026-09-04T12:00:30Z');
  const fresh = (value: string | null) => isFreshPresenceTimestamp(value, cutoff, now);

  it('holds the boundary closed: contact exactly at the cutoff is stale', () => {
    expect(fresh('2026-09-04T12:00:00Z')).toBe(false);
    expect(fresh('2026-09-04T11:59:30Z')).toBe(false);
    expect(fresh('2026-09-04T12:00:30Z')).toBe(true);
  });

  it('compares RFC3339 instants rather than timestamp text', () => {
    // Fractional seconds at the cutoff are newer even though '.' sorts before 'Z'.
    expect(fresh('2026-09-04T12:00:00.500Z')).toBe(true);
    // A positive offset can sort later while describing an older instant.
    expect(fresh('2026-09-04T12:30:00+01:00')).toBe(false);
  });

  it.each([null, 'invalid', '2026-02-30T12:00:00Z', '2026-09-04T12:01:00Z'])(
    'rejects missing, invalid or future contact %s',
    (value) => {
      expect(fresh(value)).toBe(false);
    },
  );
});

describe('isPresent', () => {
  it('counts only the two states with a wrapper actually behind them', () => {
    expect(isPresent('listening')).toBe(true);
    expect(isPresent('online')).toBe(true);
  });

  it('excludes resumable, which is a session that ended and could be resumed', () => {
    // Treating this as present is the original bug: it is what let
    // `agent_list(online: true)` return agents last seen a month earlier.
    expect(isPresent('resumable')).toBe(false);
    expect(isPresent('offline')).toBe(false);
    expect(isPresent('disabled')).toBe(false);
  });
});

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConnectionPresence, bindOwnerPresence } from '../../../src/control-plane/presence.js';
import { OwnerStateSnapshot } from '../../../src/control-plane/state/store.js';
import type { OwnerRuntime } from '../../../src/control-plane/state/runtime.js';
import type { StateRow } from '../../../src/control-plane/state/catalog.js';
import {
  acceptOwnedClaudeTurnProof,
  ownedClaudeTurnBusy,
  CLAUDE_ACTIVE_STALE_MS,
  type ReceiverTurnProof,
} from '../../../src/control-plane/state/receiver-turn-proof.js';

function fixture() {
  const id = randomUUID(),
    instance = randomUUID(),
    generation = randomUUID();
  let session = {
    id,
    hostId: 1,
    username: 'fixture',
    engine: 'claude',
    bindingGeneration: 1,
    upstreamSessionId: 'native',
    endedAt: null,
    activity: null,
    receiver: {
      generation,
      native_session_id: 'native',
      protocol: 'claude-channel-v1',
      failure: null,
      heartbeat_at: '2000-01-01T00:00:00.000Z',
      probes: { peer: {} },
    },
  } as unknown as StateRow<'agentSessions'>;
  const owner = { assertOwner() {} } as OwnerRuntime;
  const presence = new ConnectionPresence((error) => {
    throw error;
  });
  bindOwnerPresence(owner, presence);
  const attach = () =>
    presence.attach({
      connectionId: randomUUID(),
      hostId: 1,
      username: 'fixture',
      scope: { topic: 'session', session_id: id, binding_generation: 1, native_instance_id: instance },
    });
  const live = attach();
  const receiver = presence.attach({
    connectionId: randomUUID(),
    hostId: 1,
    username: 'fixture',
    scope: { topic: 'receiver', session_id: id, binding_generation: 1, receiver_generation: generation },
  });
  const input: ReceiverTurnProof = {
    epoch: randomUUID(),
    sequence: 1,
    state: 'unknown',
    native_instance_id: instance,
    binding_generation: 1,
  };
  const apply = (proof: ReceiverTurnProof) => {
    const accepted = acceptOwnedClaudeTurnProof(owner, session, proof);
    session = { ...session, activity: { turn_proof: accepted, expires_at: '2000-01-01T00:00:00.000Z' } };
    return accepted;
  };
  const busy = (now?: number) => ownedClaudeTurnBusy(owner, {} as OwnerStateSnapshot, session, now);
  return {
    owner,
    presence,
    live,
    receiver,
    attach,
    input,
    apply,
    busy,
    change(patch: Partial<typeof session>) {
      session = { ...session, ...patch };
    },
  };
}
describe('Claude native turn boundary proof', () => {
  it('stores ordered native evidence as reported', () => {
    const h = fixture();
    expect(h.apply(h.input)?.state).toBe('unknown');
    expect(h.apply({ ...h.input, sequence: 2, state: 'idle' })?.state).toBe('idle');
    expect(h.apply({ ...h.input, sequence: 3, state: 'active' })?.state).toBe('active');
    expect(h.apply({ ...h.input, sequence: 4, state: 'unknown' })?.state).toBe('unknown');
    h.presence.close();
  });
  it('requires unknown bootstrap for a new epoch and never accepts a stale or contradictory idle event', () => {
    const h = fixture();
    expect(h.apply({ ...h.input, sequence: 2, state: 'idle' })?.state).toBe('unknown');
    expect(h.apply({ ...h.input, sequence: 3, state: 'idle' })?.state).toBe('idle');
    h.apply({ ...h.input, sequence: 4, state: 'active' });
    expect(h.apply({ ...h.input, sequence: 3, state: 'idle' })).toMatchObject({ state: 'unknown', sequence: 4 });
    expect(h.apply({ ...h.input, sequence: 4, state: 'idle' })?.state).toBe('unknown');
    expect(h.apply({ ...h.input, epoch: randomUUID(), sequence: 8, state: 'idle' })?.state).toBe('unknown');
    h.presence.close();
  });
  it('does not revive cached evidence after exact-instance reconnect', () => {
    const h = fixture();
    h.apply(h.input);
    const before = h.apply({ ...h.input, sequence: 2, state: 'idle' });
    expect(before?.state).toBe('idle');
    h.live.detach();
    h.attach();
    const after = h.apply({ ...h.input, sequence: 2, state: 'idle' });
    expect(after?.state).toBe('unknown');
    expect(after?.attachment_id).not.toBe(before?.attachment_id);
    expect(h.apply({ ...h.input, sequence: 3, state: 'idle' })?.state).toBe('idle');
    h.presence.close();
  });
  it.each(['binding', 'native', 'ended', 'receiver', 'instance'] as const)('fences %s changes', (change) => {
    const h = fixture();
    h.apply(h.input);
    h.apply({ ...h.input, sequence: 2, state: 'active' });
    expect(h.busy()).toBe(true);
    if (change === 'binding') h.change({ bindingGeneration: 2 });
    if (change === 'native') h.change({ upstreamSessionId: 'other' });
    if (change === 'ended') h.change({ endedAt: new Date().toISOString() });
    if (change === 'receiver') h.receiver.detach();
    if (change === 'instance') h.live.detach();
    expect(() => h.apply({ ...h.input, sequence: 3, state: 'idle' })).toThrow('Native turn proof binding changed');
    if (change === 'binding' || change === 'ended' || change === 'instance') expect(h.busy()).toBe(false);
    h.presence.close();
  });
  // 2026-11-05 10:13:54: a reconnect wave left every idle Claude session with an
  // unknown proof, and after_turn admission required proven idle, so nothing was
  // delivered until a human typed. Only fresh, bound `active` may defer now.
  it('defers after_turn only for fresh bound active proof and fails open otherwise', () => {
    const h = fixture();
    expect(h.busy()).toBe(false);
    h.apply(h.input);
    expect(h.busy()).toBe(false);
    h.apply({ ...h.input, sequence: 2, state: 'active' });
    expect(h.busy()).toBe(true);
    expect(h.busy(Date.now() + CLAUDE_ACTIVE_STALE_MS)).toBe(false);
    // An unchanged re-report does not refresh the evidence age.
    h.apply({ ...h.input, sequence: 2, state: 'active' });
    expect(h.busy(Date.now() + CLAUDE_ACTIVE_STALE_MS)).toBe(false);
    h.live.detach();
    expect(h.busy()).toBe(false);
    h.attach();
    h.apply({ ...h.input, sequence: 3, state: 'active' });
    expect(h.busy()).toBe(false);
    h.presence.close();
  });
});

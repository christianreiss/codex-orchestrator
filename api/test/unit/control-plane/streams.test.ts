import { claimOwnedDelivery } from '../../../src/services/agent-messaging/owned-claim.js';
import { acceptOwnedClaudeTurnProof } from '../../../src/control-plane/state/receiver-turn-proof.js';
import { ConnectionCredentials } from '../../../src/control-plane/credentials.js';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EntityView, OwnerStateSnapshot, OwnerStateStore } from '../../../src/control-plane/state/store.js';
import type { StateSeed, StateRow } from '../../../src/control-plane/state/catalog.js';
import type { OwnerRuntime } from '../../../src/control-plane/state/runtime.js';
import { DeadlineQueue } from '../../../src/control-plane/deadlines.js';
import { bindOwnerPresence, ConnectionPresence } from '../../../src/control-plane/presence.js';
import { OwnerStateProvider } from '../../../src/control-plane/streams/provider.js';
import { StreamAuthorization } from '../../../src/control-plane/streams/authorization.js';
import { ControlStateStreams, type StateFrame } from '../../../src/control-plane/protocol.js';
import type { Host } from '../../../src/db/schema.js';
import { schedulePolicy, watchdogPolicy } from '../../../src/control-plane/streams/policies.js';
import { sha256Hex } from '../../../src/security/hash.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.useRealTimers();
});
function harness(extra: StateSeed = {}) {
  const host = {
    id: 1,
    apiKey: 'fixture',
    apiKeyHash: null,
    status: 'active',
    secure: 1,
    engines: 'codex,claude,grok,kimi',
    ip4: null,
    ip6: null,
    allowRoamingIps: 0,
    reverseDnsMode: 0,
    expiresAt: null,
  } as Host;
  const id = randomUUID(),
    address = randomUUID(),
    receiver = 'receiver-generation';
  const session = {
    id,
    hostId: 1,
    username: 'user',
    engine: 'codex',
    bindingGeneration: 3,
    agentBusAddressId: address,
    bridgeTokenHash: sha256Hex('bridge'),
    hostAuthFingerprint: sha256Hex('fixture'),
    bridgeExpiresAt: new Date(Date.now() + 600000).toISOString(),
    expiresAt: null,
    endedAt: null,
    upstreamSessionId: 'native',
    activeTurnId: null,
    closeRequestedAt: null,
    receiver: {
      generation: receiver,
      protocol: 'codex-queue-v1',
      native_session_id: 'native',
      heartbeat_at: new Date().toISOString(),
      failure: null,
      probes: { peer: {}, portal: {} },
    },
  } as StateRow<'agentSessions'>;
  const seed = {
    hosts: [host],
    agentSessions: [session],
    agentBusAddresses: [
      {
        id: address,
        hostId: 1,
        username: 'user',
        engine: 'codex',
        enabled: 1,
        archivedAt: null,
        currentSessionId: id,
        bindingGeneration: 3,
      },
    ],
    versions: [
      { name: 'agent_messaging_enabled', version: '1' },
      { name: 'agent_portal_enabled', version: '1' },
    ],
    ...extra,
  } as StateSeed;
  const state = new OwnerStateStore(new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, seed));
  const deadlines = new DeadlineQueue((error) => {
    throw error;
  });
  cleanups.push(() => deadlines.close());
  const execute = vi.fn(() => Promise.reject(new Error('Unexpected persistence')));
  const runtime: OwnerRuntime = { state, deadlines, assertOwner() {}, execute };
  const presence = new ConnectionPresence((error) => {
    throw error;
  });
  bindOwnerPresence(runtime, presence);
  const credentials = new ConnectionCredentials(runtime, presence, { session: 600000, relay: 600000 });
  cleanups.push(() => credentials.close());
  const provider = new OwnerStateProvider(
    runtime,
    new StreamAuthorization(runtime, 1, host),
    'connection',
    'user',
  );
  const publish = (table: 'agentSessions' | 'agentBusMessages' | 'versions', row: unknown) => {
    const draft = state.begin();
    draft.upsert(table, row as never);
    state.publish(draft.seal({ ...state.revision(), sequence: state.revision().sequence + 1n }));
  };
  return { state, provider, presence, runtime, execute, id, address, receiver, session, host, publish };
}
describe('owner state projections', () => {
  it.each([5, 20, 100, 200, 500])(
    'routes a message and a moved message directly across %i receivers',
    async (n) => {
      for (const sharedHost of [true, false]) {
        const h = harness();
        const draft = h.state.begin();
        const members = Array.from({ length: n }, (_, i) => {
          const id = randomUUID(),
            address = randomUUID(),
            hostId = sharedHost ? 1 : i + 2;
          if (!sharedHost) draft.upsert('hosts', { ...h.host, id: hostId });
          draft.upsert('agentSessions', { ...h.session, id, hostId, agentBusAddressId: address });
          draft.upsert('agentBusAddresses', {
            ...h.state.snapshot().addresses.get(h.address)!,
            id: address,
            hostId,
            currentSessionId: id,
          });
          return { id, address, hostId };
        });
        h.state.publish(draft.seal({ ...h.state.revision(), sequence: 1n }));
        const notified = new Set<number>();
        const close: Array<() => void> = [];
        for (const [i, member] of members.entries()) {
          const provider = sharedHost
            ? h.provider
            : new OwnerStateProvider(
                h.runtime,
                new StreamAuthorization(h.runtime, member.hostId, { ...h.host, id: member.hostId }),
                'socket-' + i,
                'user',
              );
          const view = await provider.open(
            { topic: 'receiver', session_id: member.id, receiver_generation: h.receiver },
            { bridge_token: 'bridge' },
          );
          const off = view.subscribe(() => notified.add(i));
          close.push(() => {
            off();
            void view.detach();
          });
        }
        const authorize = vi.spyOn(StreamAuthorization.prototype, 'session'),
          by = vi.spyOn(EntityView.prototype, 'by');
        try {
          h.publish('versions', { name: 'unrelated', version: '1' });
          expect(by).not.toHaveBeenCalled();
          expect(authorize).not.toHaveBeenCalled();
          const message = {
            id: randomUUID(),
            targetAddressId: members[0]!.address,
            status: 'queued',
            updatedAt: new Date().toISOString(),
          };
          h.publish('agentBusMessages', message);
          expect([...notified]).toEqual([0]);
          expect(authorize).toHaveBeenCalledTimes(1);
          notified.clear();
          authorize.mockClear();
          h.publish('agentBusMessages', { ...message, targetAddressId: members[1]!.address });
          expect([...notified].sort()).toEqual([0, 1]);
          expect(authorize).toHaveBeenCalledTimes(2);
          expect(h.execute).not.toHaveBeenCalled();
          process.stdout.write(
            JSON.stringify({
              benchmark: 'receiver projections',
              streams: n,
              hosts: sharedHost ? 1 : n,
              unrelated: 0,
              targeted: 1,
              moved: notified.size,
            }) + '\n',
          );
        } finally {
          authorize.mockRestore();
          by.mockRestore();
          for (const stop of close) stop();
        }
      }
    },
  );

  it('keeps gate age refresh in RAM and wakes only semantic metadata observers on genuine transitions', async () => {
    vi.useFakeTimers();
    const h = harness();
    const members = vi.fn(),
      metadata = vi.fn();
    h.presence.subscribe(members);
    h.presence.subscribe(metadata, { metadata: true });
    const receiver = await h.provider.open(
      { topic: 'receiver', session_id: h.id, receiver_generation: h.receiver },
      { bridge_token: 'bridge' },
    );
    const native = h.presence.session(h.id, 3, 'receiver')[0]!;
    const update = (state: string, seconds: number) =>
      receiver.update({ generation: h.receiver, gate: { state, seconds }, capacity: true });
    await update('thread_active', 10);
    // A newer wrapper's additional fields are dropped, wrong values still refused.
    await receiver.update({ generation: h.receiver, gate: { state: 'thread_active', seconds: 10, future: 1 }, capacity: true, future: 1 });
    expect(JSON.stringify(h.presence.details(native.id))).not.toContain('future');
    await expect(async () => receiver.update({ generation: h.receiver, gate: { state: 'nope', seconds: 1 } })).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(5000);
    await update('thread_active', 15);
    expect(h.presence.details(native.id)).toMatchObject({
      gate: { state: 'thread_active', seconds: 15 },
      observed_at: new Date().toISOString(),
    });
    expect(members.mock.calls.map(([c]) => c.kind)).toEqual(['attach']);
    expect(metadata.mock.calls.map(([c]) => c.kind)).toEqual(['attach', 'metadata']);
    await update('open', 0);
    await receiver.detach();
    expect(members.mock.calls.map(([c]) => c.kind)).toEqual(['attach', 'detach']);
    expect(metadata.mock.calls.map(([c]) => c.kind)).toEqual(['attach', 'metadata', 'metadata', 'detach']);
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('bounds empty peer claims and accepted claim replay to the target and claim buckets', async () => {
    const h = harness(),
      instance = randomUUID(),
      replay = randomUUID();
    const native = h.presence.attach({
      connectionId: 'native',
      hostId: 1,
      username: 'user',
      scope: { topic: 'session', session_id: h.id, binding_generation: 3, native_instance_id: instance },
    });
    const draft = h.state.begin();
    draft.upsert('agentNativeControls', {
      sessionId: h.id,
      instanceId: instance,
      bindingGeneration: 3,
      status: 'ready',
    } as never);
    for (let i = 0; i < 500; i++)
      draft.upsert('agentBusMessages', {
        id: 'foreign-' + i,
        targetAddressId: 'other',
        claimId: 'other-' + i,
        status: 'leased',
      } as never);
    draft.upsert('agentBusMessages', {
      id: 'accepted',
      targetAddressId: h.address,
      claimId: replay,
      leaseOwner: 'session:' + h.id,
      status: 'accepted',
      kind: 'message',
    } as never);
    h.state.publish(draft.seal({ ...h.state.revision(), sequence: 1n }));
    const receiver = await h.provider.open(
      { topic: 'receiver', session_id: h.id, receiver_generation: h.receiver },
      { bridge_token: 'bridge' },
    );
    const all = vi.spyOn(EntityView.prototype, 'all'),
      by = vi.spyOn(EntityView.prototype, 'by');
    const claim = (claimId: string) =>
      claimOwnedDelivery({} as never, h.runtime, {} as never, {
        claimId,
        targetAddressIds: [h.address],
        leaseOwner: 'session:' + h.id,
        relayGeneration: null,
        skipReceiveCapable: false,
        receiverGeneration: h.receiver,
        informationalOnly: false,
        smartQueue: true,
        peerBatch: true,
      });
    try {
      expect(await claim(randomUUID())).toBeNull();
      expect(by.mock.calls.filter(([field]) => field === 'targetAddressId')).toHaveLength(2);
      expect(by.mock.calls.filter(([field]) => field === 'claimId')).toHaveLength(1);
      by.mockClear();
      expect(await claim(replay)).toBeNull();
      expect(by.mock.calls.filter(([field]) => field === 'claimId')).toHaveLength(1);
      expect(by.mock.calls.filter(([field]) => field === 'targetAddressId')).toHaveLength(0);
      expect(all).not.toHaveBeenCalled();
      expect(h.execute).not.toHaveBeenCalled();
    } finally {
      by.mockRestore();
      all.mockRestore();
      native.detach();
      await receiver.detach();
    }
  });

  it('does no projection authorization for unrelated publications across 100 streams', async () => {
    const h = harness();
    const authorize = vi.spyOn(h.provider.authorization, 'session');
    const changed = vi.fn();
    for (let n = 0; n < 100; n++) {
      const projection = await h.provider.open(
        { topic: 'session', session_id: h.id },
        { bridge_token: 'bridge' },
      );
      const off = projection.subscribe(changed);
      cleanups.push(() => {
        off();
        void projection.detach();
      });
    }
    authorize.mockClear();
    changed.mockClear();
    const started = performance.now();
    for (let n = 0; n < 100; n++) h.publish('versions', { name: 'unrelated', version: String(n) });
    process.stdout.write(
      JSON.stringify({
        benchmark: '100 streams x 100 unrelated publications',
        authorizationCalls: authorize.mock.calls.length,
        elapsedMs: performance.now() - started,
      }) + '\n',
    );
    expect(authorize.mock.calls.length).toBe(0);
    expect(changed).not.toHaveBeenCalled();
    h.publish('versions', { name: 'api_disabled', version: '1' });
    expect(authorize).toHaveBeenCalled();
    expect(changed.mock.calls.length).toBeGreaterThanOrEqual(100);
  });
  it.each(['api_disabled', 'codex_engine_disabled', 'agent_messaging_enabled', 'agent_portal_enabled'])(
    'observes global %s changes through the publication filter',
    async (key) => {
      const h = harness();
      const projection = await h.provider.open(
        { topic: 'receiver', session_id: h.id, receiver_generation: h.receiver },
        { bridge_token: 'bridge' },
      );
      const changed = vi.fn(),
        off = projection.subscribe(changed);
      cleanups.push(() => {
        off();
        void projection.detach();
      });
      h.publish('versions', { name: key, version: key.endsWith('_enabled') ? '0' : '1' });
      expect(changed).toHaveBeenCalled();
    },
  );
  it('ignores foreign receiver work but observes source and own work changes', async () => {
    const h = harness();
    const projection = await h.provider.open(
      { topic: 'receiver', session_id: h.id, receiver_generation: h.receiver },
      { bridge_token: 'bridge' },
    );
    const changed = vi.fn(),
      off = projection.subscribe(changed);
    cleanups.push(() => {
      off();
      void projection.detach();
    });
    const authorize = vi.spyOn(h.provider.authorization, 'session');
    const message = {
      id: randomUUID(),
      targetAddressId: randomUUID(),
      status: 'queued',
      updatedAt: new Date().toISOString(),
      nextAttemptAt: null,
      leaseUntil: null,
    };
    h.publish('agentBusMessages', message);
    expect(authorize.mock.calls.length).toBe(0);
    expect(changed).not.toHaveBeenCalled();
    h.publish('agentBusMessages', { ...message, targetAddressId: h.address });
    expect(changed).toHaveBeenCalledTimes(1);
    h.publish('agentSessions', { ...h.session, receiver: { ...h.session.receiver!, portal_closed: true } });
    expect(changed).toHaveBeenCalledTimes(2);
    expect((projection.snapshot() as { sources: string[] }).sources).toEqual(['peer']);
  });
  it('keeps credential renewal and absolute expiry callbacks independent of table changes', async () => {
    vi.useFakeTimers();
    const h = harness();
    const streams = new ControlStateStreams(h.provider, {
      send: vi.fn(),
      bufferedBytes: () => 0,
      error: vi.fn(),
    });
    streams.delegateTransportLiveness();
    cleanups.push(() => streams.close());
    await streams.receive({
      type: 'state_open',
      protocol: 1,
      stream_id: randomUUID(),
      scope: { topic: 'session', session_id: h.id },
      auth: { bridge_token: 'bridge' },
    });
    const authorize = vi.spyOn(h.provider.authorization, 'session');
    await vi.advanceTimersByTimeAsync(300000);
    expect(authorize).toHaveBeenCalled();
    expect(streams.size()).toBe(1);
    h.publish('agentSessions', { ...h.session, expiresAt: new Date(Date.now() + 5000).toISOString() });
    await vi.advanceTimersByTimeAsync(5000);
    expect(streams.size()).toBe(0);
  });

  it('keeps idle transport pings free of persistence and exposes generation-bound presence', async () => {
    vi.useFakeTimers();
    const h = harness();
    const frames: StateFrame[] = [];
    const streams = new ControlStateStreams(h.provider, {
      send: (frame) => frames.push(frame),
      bufferedBytes: () => 0,
      error: () => {},
    });
    cleanups.push(() => streams.close());
    const stream = randomUUID();
    await streams.receive({
      type: 'state_open',
      protocol: 1,
      stream_id: stream,
      scope: { topic: 'session', session_id: h.id },
      auth: { bridge_token: 'bridge' },
    });
    expect(frames[0]?.type).toBe('state_snapshot');
    expect(h.presence.hasSession(h.id, 3)).toBe(true);
    for (let n = 0; n < 10; n++) {
      await vi.advanceTimersByTimeAsync(15000);
      await streams.receive({
        type: 'state_pong',
        protocol: 1,
        stream_id: stream,
        owner_epoch: h.provider.epoch,
      });
    }
    expect(frames.filter((f) => f.type === 'state_snapshot' || f.type === 'state_delta')).toHaveLength(1);
    expect(h.execute).not.toHaveBeenCalled();
    h.publish('agentSessions', { ...h.session, bindingGeneration: 4 });
    await Promise.resolve();
    expect(frames.at(-1)?.type).toBe('state_close');
    expect(h.presence.hasSession(h.id, 3)).toBe(false);
  });
  it('wakes deferred Claude work when only the authoritative idle proof commits after an empty claim', async () => {
    const h = harness(),
      instance = randomUUID(),
      epoch = randomUUID();
    h.publish('agentSessions', {
      ...h.session,
      engine: 'claude',
      receiver: {
        ...(h.session.receiver as Record<string, unknown>),
        protocol: 'claude-channel-v1',
        delivery_timing_v1: true,
      },
    });
    const native = h.presence.attach({
      connectionId: randomUUID(),
      hostId: 1,
      username: 'user',
      scope: {
        topic: 'session',
        session_id: h.id,
        binding_generation: 3,
        native_instance_id: instance,
      },
    });
    const draft = h.state.begin();
    draft.upsert('agentNativeControls', {
      sessionId: h.id,
      instanceId: instance,
      bindingGeneration: 3,
      status: 'ready',
    } as never);
    h.state.publish(draft.seal({ ...h.state.revision(), sequence: h.state.revision().sequence + 1n }));
    const p = await h.provider.open(
      { topic: 'receiver', session_id: h.id, binding_generation: 3, receiver_generation: h.receiver },
      { bridge_token: 'bridge' },
    );
    const changed = vi.fn(),
      off = p.subscribe(changed);
    cleanups.push(() => {
      off();
      native.detach();
      void p.detach();
    });
    const proof = (state: 'unknown' | 'active' | 'idle', sequence: number) => {
      const current = h.state.snapshot().sessions.get(h.id)!;
      const accepted = acceptOwnedClaudeTurnProof(h.runtime, current, {
        epoch,
        state,
        sequence,
        native_instance_id: instance,
        binding_generation: 3,
      });
      h.publish('agentSessions', { ...current, activity: { turn_proof: accepted } });
    };
    proof('unknown', 1);
    proof('active', 2);
    h.publish('agentBusMessages', {
      id: randomUUID(),
      targetAddressId: h.address,
      kind: 'message',
      workKind: null,
      deliveryTiming: 'after_turn',
      status: 'queued',
      dispatchOrder: 1,
      nextAttemptAt: '2000-01-01T00:00:00Z',
      expiresAt: '2099-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });
    const before = (p.snapshot() as { work_revision: string }).work_revision;
    // Local Stop opens the wrapper gate before the asynchronous activity POST
    // commits. The actual owner claim must remain an empty RAM read meanwhile.
    expect(
      await claimOwnedDelivery({} as never, h.runtime, {} as never, {
        targetAddressIds: [h.address],
        leaseOwner: `session:${h.id}`,
        claimId: randomUUID(),
        relayGeneration: null,
        skipReceiveCapable: false,
        receiverGeneration: h.receiver,
        informationalOnly: false,
        deliveryTimingEnabled: true,
        smartQueue: false,
        peerBatch: false,
      }),
    ).toBeNull();
    expect(h.execute).not.toHaveBeenCalled();
    changed.mockClear();
    proof('idle', 3);
    expect(h.state.snapshot().sessions.get(h.id)!.activity).toMatchObject({ turn_proof: { state: 'idle', sequence: 3 } });
    expect((p.snapshot() as { work_revision: string }).work_revision).not.toBe(before);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(h.execute).not.toHaveBeenCalled();
    const idleRevision = (p.snapshot() as { work_revision: string }).work_revision;
    // Heartbeat/proof freshness alone is not another reason to poll the queue.
    changed.mockClear();
    proof('idle', 4);
    const idle = h.state.snapshot().sessions.get(h.id)!;
    h.publish('agentSessions', {
      ...idle,
      activity: {
        ...(idle.activity as Record<string, unknown>),
        observed_at: new Date().toISOString(),
        expires_at: '2099-01-01T00:00:00Z',
      },
    });
    expect((p.snapshot() as { work_revision: string }).work_revision).toBe(idleRevision);
    expect(changed).not.toHaveBeenCalled();
    proof('active', 5);
    expect(changed).toHaveBeenCalledTimes(1);
    const activeRevision = (p.snapshot() as { work_revision: string }).work_revision;
    changed.mockClear();
    proof('active', 6);
    expect((p.snapshot() as { work_revision: string }).work_revision).toBe(activeRevision);
    expect(changed).not.toHaveBeenCalled();
    expect(h.execute).not.toHaveBeenCalled();
  });
  it('wakes receiver on committed work and real retry deadline, but not unrelated settings', async () => {
    vi.useFakeTimers();
    const h = harness();
    const p = await h.provider.open(
      { topic: 'receiver', session_id: h.id, binding_generation: 3, receiver_generation: h.receiver },
      { bridge_token: 'bridge' },
    );
    const changed = vi.fn();
    const off = p.subscribe(changed);
    cleanups.push(() => {
      off();
      void p.detach();
    });
    const first = p.snapshot() as { work_revision: string };
    h.publish('versions', { name: 'unrelated', version: '1' });
    expect(changed).not.toHaveBeenCalled();
    h.publish('agentBusMessages', {
      id: randomUUID(),
      targetAddressId: h.address,
      status: 'queued',
      updatedAt: new Date().toISOString(),
      nextAttemptAt: new Date(Date.now() + 5000).toISOString(),
      leaseUntil: null,
    });
    expect(changed).toHaveBeenCalledTimes(1);
    expect((p.snapshot() as { work_revision: string }).work_revision).not.toBe(first.work_revision);
    await vi.advanceTimersByTimeAsync(5000);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(h.execute).not.toHaveBeenCalled();
  });
  it('rejects timed provider grants, even if their historical expiry is in the future', async () => {
    const id = 'a'.repeat(32);
    const h = harness({
      providerAccountSessions: [
        {
          id,
          hostId: 1,
          engine: 'codex',
          accountId: 1,
          ownershipMode: 'timed',
          expiresAt: '2099-01-01T00:00:00Z',
        },
      ] as never,
    });
    await expect(
      h.provider.open({ topic: 'provider', provider_session_id: id, engine: 'codex' }, {}),
    ).rejects.toThrow('does not support connection ownership');
    expect(h.presence.size()).toBe(0);
  });
  it('keeps a connection grant attached past its legacy timestamp and revokes on host policy change', async () => {
    const id = 'b'.repeat(32);
    const h = harness({
      providerAccounts: [{ id: 1, engine: 'claude', state: 'enabled' }] as never,
      providerAccountSessions: [
        {
          id,
          hostId: 1,
          engine: 'claude',
          accountId: 1,
          ownershipMode: 'connection',
          expiresAt: '2000-01-01T00:00:00Z',
        },
      ] as never,
    });
    const p = await h.provider.open({ topic: 'provider', provider_session_id: id, engine: 'claude' }, {});
    expect(h.presence.hasProvider(id)).toBe(true);
    expect(p.authorize().deadline).toBeNull();
    h.publish('versions', { name: 'api_disabled', version: '1' });
    expect(() => p.authorize()).toThrow('authorization changed');
    await p.detach();
  });
  it('carries the scope pause to exactly the lease it is for, and wakes that stream when the round changes', async () => {
    const id = 'c'.repeat(32);
    const other = 'd'.repeat(32);
    const lease = (leaseId: string) => ({ id: leaseId, hostId: 1, engine: 'claude', scopeId: 's'.repeat(32), accountId: 1, ownershipMode: 'connection', expiresAt: '2000-01-01T00:00:00Z' });
    const h = harness({
      providerAccounts: [{ id: 1, engine: 'claude', state: 'enabled' }] as never,
      providerAccountSessions: [lease(id), lease(other)] as never,
    });
    const p = await h.provider.open({ topic: 'provider', provider_session_id: id, engine: 'claude' }, {});
    // What the wrapper reads: `pause` at the top level of the snapshot, null outside a round.
    expect(p.snapshot()).toEqual({ provider_session_id: id, engine: 'claude', account_id: 1, pause: null });
    let woken = 0;
    const unsubscribe = p.subscribe(() => {
      woken += 1;
    });
    const change = (leaseId: string, patch: Record<string, unknown>) => {
      const draft = h.state.begin();
      draft.upsert('providerAccountSessions', { ...h.state.snapshot().table('providerAccountSessions').get(leaseId)!, ...patch } as never);
      h.state.publish(draft.seal({ ...h.state.revision(), sequence: h.state.revision().sequence + 1n }));
    };
    const deadline = '2026-11-27T12:01:30.000Z';
    change(id, { pauseRound: 'r'.repeat(36), pauseDeadline: deadline, pauseState: 'requested' });
    expect(woken).toBe(1);
    expect((p.snapshot() as { pause: unknown }).pause).toEqual({ round: 'r'.repeat(36), deadline, ready: false });
    // The session's own report does not change what it is told; ready does.
    change(id, { pauseState: 'paused', pauseReportedAt: '2026-11-27T12:00:05.000Z' });
    expect((p.snapshot() as { pause: unknown }).pause).toEqual({ round: 'r'.repeat(36), deadline, ready: false });
    change(id, { pauseReadyAt: '2026-11-27T12:00:09.000Z' });
    expect((p.snapshot() as { pause: unknown }).pause).toEqual({ round: 'r'.repeat(36), deadline, ready: true });
    // A sibling's row is not this stream's business.
    const before = woken;
    change(other, { pauseState: 'paused' });
    expect(woken).toBe(before);
    // Resume.
    change(id, { pauseRound: null, pauseDeadline: null, pauseState: null, pauseReportedAt: null, pauseReadyAt: null });
    expect(woken).toBeGreaterThan(before);
    expect((p.snapshot() as { pause: unknown }).pause).toBeNull();
    unsubscribe();
    await p.detach();
  });
  it('suppresses schedule and watchdog timeouts for open prompts and excludes watchdog schedules', () => {
    const h = harness();
    const draft = h.state.begin();
    draft.upsert('agentSchedules', {
      id: 'schedule',
      targetAddressId: h.address,
      enabled: 1,
      persistent: 1,
      deletedAt: null,
      progressTimeoutSeconds: 10,
      nextDueAt: '2099-01-01T00:00:00Z',
    } as never);
    draft.upsert('agentWatchdogs', {
      id: 'watchdog',
      scheduleId: 'schedule',
      targetAddressId: h.address,
      nativeSessionId: 'native',
      status: 'watching',
      deadlineAt: '2099-01-01T00:00:00Z',
      progressTimeoutSeconds: 20,
      sessionId: h.id,
      quotaAccountId: null,
      lastError: 'hang',
    } as never);
    draft.upsert('agentPrompts', { id: 'prompt', sessionId: h.id, status: 'open' } as never);
    h.state.publish(draft.seal({ ...h.state.revision(), sequence: 1n }));
    expect(
      schedulePolicy(h.state.snapshot(), { ...h.session, activeTurnId: 'turn' }).progress_timeout_seconds,
    ).toBeNull();
    const watchdog = watchdogPolicy(h.state.snapshot(), h.session);
    expect(watchdog.progress_timeout_seconds).toBeNull();
    expect(watchdog.terminate_requested).toBe(false);
  });
});

describe('insecure host transport admission', () => {
  function insecure(insecureEnabledUntil: string | null) {
    const host = {
      id: 7,
      apiKey: 'fixture',
      apiKeyHash: null,
      status: 'active',
      secure: 0,
      engines: 'codex',
      ip4: null,
      ip6: null,
      allowRoamingIps: 0,
      reverseDnsMode: 0,
      expiresAt: null,
      insecureEnabledUntil,
    } as Host;
    const state = new OwnerStateStore(
      new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, { hosts: [host] } as StateSeed),
    );
    const deadlines = new DeadlineQueue((error) => {
      throw error;
    });
    cleanups.push(() => deadlines.close());
    const runtime: OwnerRuntime = { state, deadlines, assertOwner() {}, execute: vi.fn() };
    return new StreamAuthorization(runtime, 7, host);
  }

  it('keeps the tunnel of an insecure host without a window, so /cron/* can update it', () => {
    const auth = insecure(null);
    expect(auth.transport().deadline).toBeNull();
    expect(() => auth.host()).toThrow(expect.objectContaining({ code: 'state_host_expired' }));
  });

  it('refuses state topics once the window closed, never the transport', () => {
    const auth = insecure(new Date(Date.now() - 1000).toISOString());
    expect(() => auth.transport()).not.toThrow();
    expect(() => auth.host()).toThrow(expect.objectContaining({ code: 'state_host_expired' }));
  });

  it('bounds state topics by an open window while the transport has no window deadline', () => {
    const until = new Date(Date.now() + 60_000).toISOString();
    const auth = insecure(until);
    expect(auth.transport().deadline).toBeNull();
    expect(auth.host().deadline).toBe(Date.parse(until));
  });
});

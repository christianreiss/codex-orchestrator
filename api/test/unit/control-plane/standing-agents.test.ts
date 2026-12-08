import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { CommandExecutor } from '../../../src/control-plane/commands.js';
import { DeadlineQueue } from '../../../src/control-plane/deadlines.js';
import { OwnerStateSnapshot, OwnerStateStore, type PreparedOwnerState } from '../../../src/control-plane/state/store.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { bindOwnerRuntime, mutateOwnerState, type OwnerRuntime } from '../../../src/control-plane/state/runtime.js';
import type { PersistenceTransaction } from '../../../src/control-plane/persistence.js';
import { bindOwnerPresence, ConnectionPresence } from '../../../src/control-plane/presence.js';
import { registerOwnedRelay, ownedRelayTargets } from '../../../src/control-plane/streams/relay.js';
import { stageLaunchName, translateOwnedAgent } from '../../../src/control-plane/state/names.js';
import { daemonSweepObligations } from '../../../src/control-plane/streams/daemon-deadlines.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { testKeyring, loadTestEnv } from '../../helpers/test-keyring.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { HostDaemonService } from '../../../src/services/host-daemon/service.js';
import { daemonSettingsSchema } from '../../../src/services/host-daemon/policy.js';
import {
  daemonSessionDeliverable,
  daemonSessionNeedsOperator,
} from '../../../src/services/host-daemon/standing.js';
import { deliveryHint, deliveryReceiptFields } from '../../../src/services/agent-messaging/presence-feedback.js';
import { claimOwnedDelivery } from '../../../src/services/agent-messaging/owned-claim.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { recordMessagingRowChange } from '../../../src/control-plane/state/messaging-totals.js';

const queues: DeadlineQueue[] = [];
afterEach(() => {
  queues.splice(0).forEach((q) => q.close());
  vi.useRealTimers();
});

const LONG_AGO = '2026-11-01T10:00:00.000Z';

function harness(extra: Record<string, Record<string, unknown>[]> = {}) {
  const now = new Date().toISOString();
  const seed = {
    hosts: [
      {
        id: 1,
        fqdn: 'fixture',
        apiKey: 'test',
        apiKeyHash: null,
        status: 'active',
        configVersion: 0,
        secure: 1,
        engines: 'codex,claude,grok,kimi',
        internalRole: null,
        expiresAt: null,
        insecureEnabledUntil: null,
      },
    ],
    hostDaemons: [
      {
        hostId: 1,
        settings: daemonSettingsSchema.parse({ enabled: true, username: 'user', idle_minutes: 60 }),
        runtime: null,
        enabledAt: now,
        updatedAt: now,
      },
    ],
    versions: [{ name: 'agent_messaging_enabled', version: '1' }],
    ...extra,
  };
  const fake = createDbFake(
    new Map(
      Object.entries(seed).map(([name, values]) => [
        (schema as unknown as Record<string, unknown>)[name],
        structuredClone(values),
      ]),
    ),
  );
  const state = new OwnerStateStore(
    new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, seed as unknown as StateSeed),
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
  const service = new HostDaemonService(ctx);
  return { state, runtime, presence, fake, ctx, service };
}

/** One daemon helper (Daniele) whose native transcript exists, plus its name lease. */
function standingFixture(status: string, standingName: string | null, extra: Record<string, Record<string, unknown>[]> = {}) {
  const address = randomUUID(),
    daemonSession = randomUUID(),
    nativeSession = randomUUID();
  const h = harness({
    hostDaemonSessions: [
      {
        id: daemonSession,
        hostId: 1,
        owner: 'agent:spawner',
        engine: 'claude',
        username: 'user',
        cwd: '/work',
        title: 'werkstatt',
        addressId: address,
        sessionId: nativeSession,
        activeMessageId: null,
        model: null,
        permissionMode: null,
        standingName,
        status,
        lastActivityAt: LONG_AGO,
        createdAt: LONG_AGO,
      },
    ],
    agentSessions: [
      { id: nativeSession, hostId: 1, engine: 'claude', agentBusAddressId: address, bindingGeneration: 1, endedAt: LONG_AGO },
    ],
    agentBusAddresses: [
      {
        id: address,
        address: `agent:${address}`,
        hostId: 1,
        engine: 'claude',
        username: 'user',
        enabled: 1,
        archivedAt: null,
        displayAlias: null,
        currentSessionId: null,
        launchName: 'Daniele',
        lastUpstreamSessionId: randomUUID(),
        continuity: 'native',
        bindingGeneration: 1,
      },
      ...(extra.agentBusAddresses ?? []),
    ],
    agentNamePool: [
      { nameKey: 'daniele', name: 'Daniele', currentSessionId: nativeSession },
      ...(extra.agentNamePool ?? []),
    ],
    agentNameLeases: [
      {
        id: 1,
        sessionId: nativeSession,
        nameKey: 'daniele',
        name: 'Daniele',
        addressId: address,
        startedAt: '2026-10-31T10:00:00.000Z',
        endedAt: LONG_AGO,
        cooldownUntil: '2026-11-02T10:00:00.000Z',
      },
    ],
    ...Object.fromEntries(Object.entries(extra).filter(([k]) => !['agentBusAddresses', 'agentNamePool'].includes(k))),
  });
  return { h, address, daemonSession, nativeSession };
}

describe('standing agent predicate', () => {
  it('delivers to a standing session in every resting state and to a helper only while idle or waiting', () => {
    for (const status of ['idle', 'waiting']) {
      expect(daemonSessionDeliverable({ status })).toBe(true);
      expect(daemonSessionDeliverable({ status, standingName: 'Daniele' })).toBe(true);
    }
    for (const status of ['closed', 'failed', 'unknown']) {
      expect(daemonSessionDeliverable({ status })).toBe(false);
      expect(daemonSessionDeliverable({ status, standingName: 'Daniele' })).toBe(true);
      expect(daemonSessionNeedsOperator({ status })).toBe(true);
      expect(daemonSessionNeedsOperator({ status, standingName: 'Daniele' })).toBe(false);
    }
    // A running or stopping process still owns the transcript; nobody else may start a turn.
    for (const status of ['running', 'stopping', 'queued']) {
      expect(daemonSessionDeliverable({ status, standingName: 'Daniele' })).toBe(false);
    }
  });
  it('tells the sender that a closed helper needs an operator, instead of promising a background worker', () => {
    const hint = deliveryHint('resumable', { daemonRelay: 'connected', daemonSessionEnded: 'closed' });
    expect(hint).toContain('nothing resumes it automatically');
    expect(hint).not.toContain('background worker');
    expect(deliveryReceiptFields('resumable', { daemonRelay: 'connected', daemonSessionEnded: 'closed' })).toMatchObject({
      recipient_daemon_relay: 'connected',
      recipient_daemon_session: 'closed',
    });
  });
});

describe('standing agent delivery (owner runtime)', () => {
  async function relayFor(h: ReturnType<typeof harness>) {
    const host = h.fake.tables.get(schema.hosts)![0] as typeof schema.hosts.$inferSelect;
    const instance = randomUUID();
    const registration = await registerOwnedRelay(h.runtime, host, {
      username: 'user:daemon',
      instanceId: instance,
      wrapperVersion: 'test',
      capabilities: { control_state_protocol: 1, host_daemon: true },
    });
    const id = String(registration.relay_id),
      token = String(registration.relay_token),
      generation = Number(registration.generation);
    h.presence.attach({
      connectionId: `relay-${id}`,
      hostId: 1,
      username: 'user:daemon',
      scope: { topic: 'relay', relay_id: id, native_instance_id: instance, binding_generation: generation },
    });
    return { id, token };
  }
  async function queueFor(h: ReturnType<typeof harness>, address: string) {
    const now = new Date();
    await mutateOwnerState(h.runtime, {
      kind: 'fixture.queue',
      payload: {},
      prepare(c) {
        c.draft.upsert('agentBusMessages', {
          id: randomUUID(),
          kind: 'request',
          targetAddressId: address,
          status: 'queued',
          attempts: 0,
          dispatchOrder: 1,
          nextAttemptAt: new Date(now.getTime() - 1000).toISOString(),
          expiresAt: new Date(now.getTime() + 86_400_000).toISOString(),
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
        } as never);
        return null;
      },
    });
  }
  it('offers queued mail for a timeout-closed standing session to the daemon relay', async () => {
    const { h, address } = standingFixture('closed', 'Daniele');
    const relay = await relayFor(h);
    expect(ownedRelayTargets(h.runtime, relay.id, relay.token)).toBeNull();
    await queueFor(h, address);
    expect(ownedRelayTargets(h.runtime, relay.id, relay.token)?.ids).toEqual([address]);
  });
  it('keeps an ordinary closed helper unreachable for the relay', async () => {
    const { h, address } = standingFixture('closed', null);
    const relay = await relayFor(h);
    await queueFor(h, address);
    expect(ownedRelayTargets(h.runtime, relay.id, relay.token)).toBeNull();
  });
  async function claimVia(h: ReturnType<typeof harness>, address: string, ageMs: number) {
    const relay = await relayFor(h);
    const generation = h.state.snapshot().table('agentBusRelays').get(relay.id)!.generation;
    const sender = randomUUID(),
      message = randomUUID(),
      created = new Date(Date.now() - ageMs).toISOString();
    await mutateOwnerState(h.runtime, {
      kind: 'fixture.mail',
      payload: {},
      prepare(c) {
        c.draft.upsert('agentBusAddresses', {
          id: sender, address: `agent:${sender}`, hostId: 1, engine: 'claude', username: 'other', enabled: 1,
          archivedAt: null, displayAlias: null, currentSessionId: null, bindingGeneration: 1,
        } as never);
        const row = {
          id: message, kind: 'request', senderAddressId: sender, targetAddressId: address, conversationId: randomUUID(),
          sequence: 1, status: 'queued', attempts: 0, dispatchOrder: 1, executionContractVersion: 1,
          contentEnc: encrypt('Auftrag #7 liegt bereit', h.ctx.keyring), contentBytes: 23,
          deliveryClass: 'information', deliveryTiming: 'after_turn',
          nextAttemptAt: created, expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          createdAt: created, updatedAt: created,
        };
        recordMessagingRowChange(c.draft, 'agentBusMessages', null, row as never);
        c.draft.upsert('agentBusMessages', row as never);
        // The body is cold: the claim reads it from the database, not the owner snapshot.
        const cold = h.fake.tables.get(schema.agentBusMessages) ?? [];
        cold.push({ ...row, forwardedEnc: null });
        h.fake.tables.set(schema.agentBusMessages, cold);
        return null;
      },
    });
    const delivery = await claimOwnedDelivery(h.fake as never, h.runtime, h.ctx.keyring, {
      claimId: randomUUID(),
      targetAddressIds: [address],
      leaseOwner: `relay:${relay.id}:${generation}`,
      relayGeneration: generation,
      skipReceiveCapable: true,
      informationalOnly: false,
      smartQueue: true,
      peerBatch: true,
    });
    return { delivery, message: h.state.snapshot().messages.get(message)! };
  }
  it('claims mail for a closed standing session, runs it and leaves it idle after the turn', async () => {
    const { h, address, daemonSession } = standingFixture('closed', 'Daniele');
    const { delivery, message } = await claimVia(h, address, 0);
    expect(delivery?.target.daemon_session_id).toBe(daemonSession);
    expect(message.status).toBe('leased');
    expect(h.state.snapshot().table('hostDaemonSessions').get(daemonSession)).toMatchObject({
      status: 'running',
      activeMessageId: message.id,
    });
    // The turn ends: the daemon reports the slot free and the session rests idle again.
    await mutateOwnerState(h.runtime, {
      kind: 'fixture.completed',
      payload: {},
      prepare(c) {
        const row = c.draft.table('agentBusMessages').get(message.id)!;
        const next = { ...row, status: 'completed' };
        recordMessagingRowChange(c.draft, 'agentBusMessages', row as never, next as never);
        c.draft.upsert('agentBusMessages', next as never);
        return null;
      },
    });
    await h.service.peerFinished(1, daemonSession, message.id);
    expect(h.state.snapshot().table('hostDaemonSessions').get(daemonSession)).toMatchObject({
      status: 'idle',
      activeMessageId: null,
      standingName: 'Daniele',
    });
  });
  it('keeps mail that waited longer than ten minutes for a standing agent, and expires it for a helper', async () => {
    const standing = standingFixture('idle', 'Daniele');
    const kept = await claimVia(standing.h, standing.address, 11 * 60_000);
    expect(kept.delivery).not.toBeNull();
    expect(kept.message.status).toBe('leased');
    const helper = standingFixture('idle', null);
    const dropped = await claimVia(helper.h, helper.address, 11 * 60_000);
    expect(dropped.delivery).toBeNull();
    expect(dropped.message.status).toBe('expired');
  });
  it('never claims mail for an ordinary closed helper', async () => {
    const { h, address, daemonSession } = standingFixture('closed', null);
    const { delivery, message } = await claimVia(h, address, 0);
    expect(delivery).toBeNull();
    expect(message.status).toBe('queued');
    expect(h.state.snapshot().table('hostDaemonSessions').get(daemonSession)?.status).toBe('closed');
  });
  it('never closes an idle standing session for inactivity, but still closes an ordinary one', async () => {
    const standing = standingFixture('idle', 'Daniele');
    expect(daemonSweepObligations(standing.h.state.snapshot(), Date.now(), 24)).toEqual([]);
    await standing.h.service.sweep(1);
    expect(standing.h.state.snapshot().table('hostDaemonSessions').get(standing.daemonSession)?.status).toBe('idle');
    const helper = standingFixture('idle', null);
    expect(daemonSweepObligations(helper.h.state.snapshot(), Date.now(), 24)).toHaveLength(1);
    await helper.h.service.sweep(1);
    expect(helper.h.state.snapshot().table('hostDaemonSessions').get(helper.daemonSession)?.status).toBe('closed');
  });
});

describe('standing agent designation and name', () => {
  it('reserves the current launch name, is idempotent and can be lifted again', async () => {
    const { h, daemonSession } = standingFixture('closed', null);
    await expect(h.service.setStanding(daemonSession, true, 'admin:1')).resolves.toMatchObject({
      standing: true,
      standing_name: 'Daniele',
      changed: true,
    });
    await expect(h.service.setStanding(daemonSession, true, 'admin:1')).resolves.toMatchObject({ changed: false });
    expect((await h.service.session(daemonSession)).standingName).toBe('Daniele');
    await expect(h.service.setStanding(daemonSession, false, 'admin:1')).resolves.toMatchObject({
      standing: false,
      standing_name: null,
      changed: true,
    });
    expect(h.state.snapshot().table('hostDaemonSessions').get(daemonSession)?.standingName).toBeNull();
  });
  it('refuses a session without a native transcript', async () => {
    const { h, daemonSession, address } = standingFixture('idle', null);
    await mutateOwnerState(h.runtime, {
      kind: 'fixture.no_transcript',
      payload: {},
      prepare(c) {
        c.draft.upsert('agentBusAddresses', { ...c.draft.table('agentBusAddresses').get(address)!, lastUpstreamSessionId: null } as never);
        return null;
      },
    });
    await expect(h.service.setStanding(daemonSession, true, 'admin:1')).rejects.toMatchObject({
      code: 'standing_agent_identity_missing',
    });
  });
  it('refuses a name that another agent took after the quarantine', async () => {
    const other = randomUUID(),
      otherSession = randomUUID();
    const { h, daemonSession } = standingFixture('closed', null, {
      agentSessions: [
        { id: otherSession, hostId: 1, engine: 'claude', agentBusAddressId: other, bindingGeneration: 1, endedAt: null },
      ],
      agentBusAddresses: [
        { id: other, address: `agent:${other}`, hostId: 1, engine: 'claude', username: 'user', enabled: 1, archivedAt: null, displayAlias: null, currentSessionId: otherSession, launchName: 'Daniele' },
      ],
    });
    // The pool slot moved to the other agent after Daniele's quarantine ended.
    await mutateOwnerState(h.runtime, {
      kind: 'fixture.taken',
      payload: {},
      prepare(c) {
        c.draft.upsert('agentNamePool', { nameKey: 'daniele', name: 'Daniele', currentSessionId: otherSession } as never);
        c.draft.upsert('agentNameLeases', {
          id: 2, sessionId: otherSession, nameKey: 'daniele', name: 'Daniele', addressId: other,
          startedAt: new Date().toISOString(), endedAt: null, cooldownUntil: null,
        } as never);
        return null;
      },
    });
    await expect(h.service.setStanding(daemonSession, true, 'admin:1')).rejects.toMatchObject({
      code: 'standing_agent_name_taken',
    });
  });
  it('keeps the reserved name out of the pool and resolves it after the quarantine', async () => {
    const intruder = randomUUID(),
      intruderSession = randomUUID();
    const { h, address } = standingFixture('closed', 'Daniele', {
      agentSessions: [
        { id: intruderSession, hostId: 1, engine: 'claude', agentBusAddressId: intruder, bindingGeneration: 1, endedAt: null },
      ],
      agentBusAddresses: [
        { id: intruder, address: `agent:${intruder}`, hostId: 1, engine: 'claude', username: 'user', enabled: 1, archivedAt: null, displayAlias: null, currentSessionId: intruderSession },
      ],
    });
    const now = new Date().toISOString();
    // Daniele's quarantine (2026-11-02) has long passed; an ordinary launch must not get the name.
    await expect(
      mutateOwnerState(h.runtime, {
        kind: 'test.launch_name',
        payload: {},
        prepare: (context) => stageLaunchName(context, intruderSession, intruder, now),
      }),
    ).resolves.toBeNull();
    expect(translateOwnedAgent(h.state.snapshot(), 'Daniele', now)).toMatchObject({ uuid: address, name: 'Daniele' });
  });
});

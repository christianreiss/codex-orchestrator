import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { stageUpdate } from '../../../src/control-plane/state/rows.js';
import { stageQueuedMessage } from '../../../src/control-plane/state/messages.js';
import { stagePortalSessionFinish } from '../../../src/control-plane/state/portal-lifecycle.js';
import { registerOwnedRelay, ownedRelayTargets } from '../../../src/control-plane/streams/relay.js';
import { claimOwnedDelivery } from '../../../src/services/agent-messaging/owned-claim.js';
import { acknowledgeOwnedDelivery, type OwnedAckInput } from '../../../src/services/agent-messaging/owned-delivery.js';
import { replyOwnedMessage } from '../../../src/services/agent-messaging/owned-reply.js';
import { newQueuedMessage } from '../../../src/services/agent-messaging/views.js';
import type { MessageDelivery } from '../../../src/services/agent-messaging/types.js';
import { tickOwnedSchedules } from '../../../src/services/schedules/owner.js';
import { HostDaemonService } from '../../../src/services/host-daemon/service.js';
import { daemonSettingsSchema } from '../../../src/services/host-daemon/policy.js';
import { daemonMessageDeliverable } from '../../../src/services/host-daemon/standing.js';
import { encrypt } from '../../../src/security/secret-box.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { supervisorFixture } from '../../helpers/supervisor.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

/**
 * Feedback d693ac89: a persistent interval schedule wakes a host-daemon helper.
 * A scheduled native turn hit the usage limit, its child session finished
 * `failed`, and the relay's ambiguous ACK was refused as binding-stale; the
 * helper then rested `unknown`, which only a standing agent left again, so
 * every later wake stayed queued and the schedule stalled for good.
 */
const HOST = 94251,
  SCHEDULE = 'schedule',
  LONG_AGO = '2026-11-01T10:00:00.000Z',
  MINUTE = 60_000;
const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});
const at = (ms: number) => new Date(Date.now() + ms).toISOString();

function helperFixture(status: string) {
  const keyring = testKeyring(),
    now = new Date().toISOString(),
    prompt = encrypt('Check the workshop queue.', keyring);
  const ids = {
    helper: randomUUID(),
    tower: randomUUID(),
    native: randomUUID(),
    earlier: randomUUID(),
    daemon: randomUUID(),
  };
  const address = (id: string, username: string, extra: Record<string, unknown> = {}) => ({
    id,
    address: `agent:${id}`,
    hostId: HOST,
    engine: 'claude',
    username,
    cwd: '/repo',
    launchName: null,
    displayAlias: null,
    enabled: 1,
    archivedAt: null,
    currentSessionId: null,
    lastUpstreamSessionId: null,
    bindingGeneration: 1,
    continuity: 'reset',
    adapterCapabilities: null,
    readiness: 'offline',
    lastSeenAt: now,
    createdAt: now,
    updatedAt: now,
    ...extra,
  });
  const f = supervisorFixture('claude', {
    hostDaemons: [
      {
        hostId: HOST,
        settings: daemonSettingsSchema.parse({ enabled: true, username: 'root' }),
        runtime: null,
        enabledAt: now,
        updatedAt: now,
      },
    ],
    agentBusAddresses: [
      // A spawned helper (not standing) with a known native transcript.
      address(ids.helper, 'root', {
        launchName: 'Daniele',
        lastUpstreamSessionId: ids.native,
        continuity: 'native',
        readiness: 'resumable',
      }),
      // Tower: an ordinary peer that mails the helper.
      address(ids.tower, 'tower'),
    ],
    agentSessions: [
      {
        id: ids.earlier,
        hostId: HOST,
        engine: 'claude',
        username: 'root',
        cwd: '/repo',
        agentBusAddressId: ids.helper,
        upstreamSessionId: ids.native,
        invocationKind: 'peer_delivery',
        status: 'completed',
        bindingGeneration: 1,
        closeRequestedAt: null,
        startedAt: LONG_AGO,
        heartbeatAt: LONG_AGO,
        endedAt: LONG_AGO,
        createdAt: LONG_AGO,
        updatedAt: LONG_AGO,
      },
    ],
    hostDaemonSessions: [
      {
        id: ids.daemon,
        hostId: HOST,
        owner: 'agent:spawner',
        engine: 'claude',
        username: 'root',
        cwd: '/repo',
        title: 'workshop helper',
        addressId: ids.helper,
        sessionId: ids.earlier,
        activeMessageId: null,
        model: null,
        permissionMode: null,
        standingName: null,
        status,
        lastActivityAt: LONG_AGO,
        createdAt: LONG_AGO,
      },
    ],
    agentSchedules: [
      {
        id: SCHEDULE,
        name: 'Workshop wake',
        targetAddressId: ids.helper,
        // The fake database returns whole rows to column-aliased selects.
        promptEnc: prompt,
        encrypted: prompt,
        prompt,
        kind: 'interval',
        atTime: null,
        cronExpression: null,
        intervalMinutes: 15,
        timezone: 'Europe/Berlin',
        enabled: 1,
        persistent: 1,
        progressTimeoutSeconds: 600,
        maxRecoveryAttempts: null,
        nextDueAt: at(-MINUTE),
        pauseReason: null,
        version: 1,
        deletedAt: null,
        createdBy: 'test',
        updatedBy: 'test',
        createdAt: at(-60 * MINUTE),
        updatedAt: at(-60 * MINUTE),
      },
    ],
  } as unknown as StateSeed);
  closers.push(f.close);
  const service = new HostDaemonService({ db: f.db, keyring: f.keyring, env: loadTestEnv() } as unknown as RouteContext);
  return { ...f, ids, service };
}
type Fixture = ReturnType<typeof helperFixture>;
type Relay = Awaited<ReturnType<typeof relayFor>>;

const message = (f: Fixture, id: string) => f.state.snapshot().messages.get(id)!;
const daemonSession = (f: Fixture) => f.state.snapshot().table('hostDaemonSessions').get(f.ids.daemon)!;
const helperAddress = (f: Fixture) => f.state.snapshot().addresses.get(f.ids.helper)!;
const runs = (f: Fixture) => f.state.snapshot().table('agentScheduleRuns').by('scheduleId', SCHEDULE);

async function relayFor(f: Fixture) {
  const host = f.fake.tables.get(schema.hosts)![0] as typeof schema.hosts.$inferSelect;
  const instance = randomUUID();
  const registration = await registerOwnedRelay(f.owner, host, {
    username: 'root:daemon',
    instanceId: instance,
    wrapperVersion: 'test',
    capabilities: { control_state_protocol: 1, host_daemon: true, execution_contract_version: 2 },
  });
  const id = String(registration.relay_id),
    token = String(registration.relay_token),
    generation = Number(registration.generation);
  f.presence.attach({
    connectionId: `relay-${id}`,
    hostId: HOST,
    username: 'root:daemon',
    scope: { topic: 'relay', relay_id: id, native_instance_id: instance, binding_generation: generation },
  });
  return { id, token, generation, leaseOwner: `relay:${id}:${generation}` };
}
/** The daemon relay's claim with production options (`claimForRelay`: no smart queue, no peer batch). */
function claimFor(f: Fixture, relay: Relay, targetAddressIds: string[]) {
  return claimOwnedDelivery(f.db, f.owner, f.keyring, {
    targetAddressIds,
    leaseOwner: relay.leaseOwner,
    claimId: randomUUID(),
    relayGeneration: relay.generation,
    skipReceiveCapable: true,
    informationalOnly: false,
    smartQueue: false,
    peerBatch: false,
  });
}
/** What the relay poll does: offer, then claim for the offered addresses. */
async function relayClaim(f: Fixture, relay: Relay) {
  const targets = ownedRelayTargets(f.owner, relay.id, relay.token);
  return targets ? claimFor(f, relay, targets.ids) : null;
}
function ack(f: Fixture, relay: Relay, delivery: MessageDelivery, outcome: OwnedAckInput['outcome'], extra: Partial<OwnedAckInput> = {}, generation = relay.generation) {
  return acknowledgeOwnedDelivery(
    f.db,
    f.owner,
    f.keyring,
    delivery.message_id,
    { claimId: delivery.claim_id, outcome, ...extra },
    relay.leaseOwner,
    generation,
    null,
  );
}
/** An ordinary peer message from Tower to the helper (queued like any send). */
async function mailFromTower(f: Fixture, kind: 'request' | 'message') {
  const id = randomUUID(),
    now = new Date().toISOString();
  await mutateOwnerState(f.owner, {
    kind: 'fixture.tower_mail',
    payload: {},
    prepare(c) {
      const sender = c.draft.table('agentBusAddresses').get(f.ids.tower)!,
        target = c.draft.table('agentBusAddresses').get(f.ids.helper)!,
        conversationId = randomUUID();
      c.draft.upsert('agentBusConversations', {
        id: conversationId,
        status: 'active',
        addressAId: sender.id,
        addressBId: target.id,
        createdByAddressId: sender.id,
        nextSequence: 2,
        lastToASequence: 0,
        lastToBSequence: 0,
        lastActivityAt: now,
        canceledAt: null,
        canceledBy: null,
        cancelReason: null,
        createdAt: now,
        updatedAt: now,
      } as never);
      stageQueuedMessage(
        c,
        newQueuedMessage({
          id,
          conversationId,
          sequence: 1,
          sender,
          senderSessionId: null,
          target,
          kind,
          content: 'Wake up, a job is waiting',
          contentEnc: encrypt('Wake up, a job is waiting', f.keyring),
          clientMessageId: randomUUID(),
          expiresAt: at(24 * 60 * MINUTE),
          now,
        }),
      );
      return null;
    },
  });
  return id;
}
/**
 * The relay's native child registers (session-registration.ts: next binding
 * generation, the accepted delivery follows it) and then ends at the usage
 * limit: the shared Portal finish releases the binding as `failed`.
 */
async function childFails(f: Fixture, messageId: string) {
  const child = randomUUID();
  await mutateOwnerState(f.owner, {
    kind: 'fixture.child_registered',
    payload: {},
    prepare(c) {
      const now = new Date().toISOString(),
        address = c.draft.table('agentBusAddresses').get(f.ids.helper)!,
        generation = address.bindingGeneration + 1;
      c.draft.upsert('agentSessions', {
        id: child,
        hostId: HOST,
        engine: 'claude',
        username: 'root',
        cwd: '/repo',
        agentBusAddressId: address.id,
        upstreamSessionId: address.lastUpstreamSessionId,
        invocationKind: 'peer_delivery',
        status: 'active',
        bindingGeneration: generation,
        closeRequestedAt: null,
        startedAt: now,
        heartbeatAt: now,
        endedAt: null,
        createdAt: now,
        updatedAt: now,
      } as never);
      stageUpdate(c, 'agentBusAddresses', address.id, { currentSessionId: child, bindingGeneration: generation });
      stageUpdate(c, 'agentBusMessages', messageId, { targetBindingGeneration: generation, deliverySessionId: child });
      return null;
    },
  });
  await mutateOwnerState(f.owner, {
    kind: 'fixture.child_failed',
    payload: {},
    prepare(c) {
      const now = new Date().toISOString(),
        session = c.draft.table('agentSessions').get(child)!;
      expect(stagePortalSessionFinish(c, session as never, 'failed', now, now, f.keyring)).toBe(true);
      return null;
    },
  });
  // The binding moved on; a failed child carries no accepted receipt over.
  expect(helperAddress(f).bindingGeneration).toBe(message(f, messageId).targetBindingGeneration! + 1);
  return child;
}
async function makeDue(f: Fixture) {
  await mutateOwnerState(f.owner, {
    kind: 'fixture.due',
    payload: {},
    prepare(c) {
      stageUpdate(c, 'agentSchedules', SCHEDULE, { nextDueAt: at(-MINUTE) });
      return null;
    },
  });
}

describe('persistent wake predicate (feedback d693ac89)', () => {
  it('resumes an ordinary helper from failed or unknown only for a persistent schedule wake', () => {
    for (const status of ['failed', 'unknown']) {
      expect(daemonMessageDeliverable({ status }, { kind: 'schedule' }, true)).toBe(true);
      expect(daemonMessageDeliverable({ status }, { kind: 'schedule' }, false)).toBe(false);
      for (const kind of ['message', 'request', 'task', 'reply', 'publication'])
        expect(daemonMessageDeliverable({ status }, { kind }, true)).toBe(false);
    }
    // A deliberate stop or the idle timeout, and a process that still owns the transcript, stay excluded.
    for (const status of ['closed', 'running', 'stopping', 'queued'])
      expect(daemonMessageDeliverable({ status }, { kind: 'schedule' }, true)).toBe(false);
    // Unchanged: idle/waiting helpers take everything, standing agents every resting state.
    for (const status of ['idle', 'waiting'])
      expect(daemonMessageDeliverable({ status }, { kind: 'message' }, false)).toBe(true);
    for (const status of ['closed', 'failed', 'unknown'])
      expect(daemonMessageDeliverable({ status, standingName: 'Daniele' }, { kind: 'message' }, false)).toBe(true);
  });
});

describe('persistent wake for a helper whose last run failed (owner runtime)', () => {
  it.each(['unknown', 'failed'])('offers and claims a persistent wake for a helper in %s', async (status) => {
    const f = helperFixture(status);
    await tickOwnedSchedules(f.db, f.keyring);
    const [run] = runs(f);
    expect(run).toMatchObject({ status: 'queued', persistent: 1 });
    const relay = await relayFor(f);
    expect(ownedRelayTargets(f.owner, relay.id, relay.token)?.ids).toEqual([f.ids.helper]);
    const delivery = await relayClaim(f, relay);
    expect(delivery).toMatchObject({ message_id: run!.messageId, kind: 'schedule' });
    expect(delivery?.target).toMatchObject({ daemon_session_id: f.ids.daemon, schedule_persistent: true });
    expect(message(f, run!.messageId!).status).toBe('leased');
    expect(daemonSession(f)).toMatchObject({ status: 'running', activeMessageId: run!.messageId });
  });

  it('keeps a closed helper unreachable for a persistent wake', async () => {
    const f = helperFixture('closed');
    await tickOwnedSchedules(f.db, f.keyring);
    const [run] = runs(f);
    const relay = await relayFor(f);
    expect(ownedRelayTargets(f.owner, relay.id, relay.token)).toBeNull();
    expect(await claimFor(f, relay, [f.ids.helper])).toBeNull();
    expect(message(f, run!.messageId!).status).toBe('queued');
    expect(daemonSession(f).status).toBe('closed');
  });

  it('never offers or claims ordinary mail for an unknown helper', async () => {
    const f = helperFixture('unknown');
    const request = await mailFromTower(f, 'request');
    const relay = await relayFor(f);
    expect(ownedRelayTargets(f.owner, relay.id, relay.token)).toBeNull();
    expect(await claimFor(f, relay, [f.ids.helper])).toBeNull();
    expect(message(f, request)).toMatchObject({ status: 'queued', attempts: 0, lastErrorCode: null });
    expect(daemonSession(f).status).toBe('unknown');
  });

  it.each(['unknown', 'idle'])('does not expire a wake that waited longer than ten minutes (%s helper)', async (status) => {
    const f = helperFixture(status);
    await tickOwnedSchedules(f.db, f.keyring);
    const [run] = runs(f);
    await mutateOwnerState(f.owner, {
      kind: 'fixture.age',
      payload: {},
      prepare(c) {
        stageUpdate(c, 'agentBusMessages', run!.messageId!, { createdAt: at(-11 * MINUTE) });
        return null;
      },
    });
    const relay = await relayFor(f);
    const delivery = await relayClaim(f, relay);
    expect(delivery?.message_id).toBe(run!.messageId);
    expect(message(f, run!.messageId!).status).toBe('leased');
  });

  it('claims the wake past older mail the helper cannot take, and leaves that mail untouched', async () => {
    const f = helperFixture('unknown');
    const request = await mailFromTower(f, 'request'),
      note = await mailFromTower(f, 'message');
    await tickOwnedSchedules(f.db, f.keyring);
    const [run] = runs(f);
    const wake = message(f, run!.messageId!);
    expect(wake.dispatchOrder).toBeGreaterThan(message(f, note).dispatchOrder);
    const relay = await relayFor(f);
    expect(ownedRelayTargets(f.owner, relay.id, relay.token)?.ids).toEqual([f.ids.helper]);
    const delivery = await relayClaim(f, relay);
    expect(delivery?.message_id).toBe(wake.id);
    for (const id of [request, note])
      expect(message(f, id)).toMatchObject({
        status: 'queued',
        attempts: 0,
        lastErrorCode: null,
        quotaEmulationWait: null,
      });
  });

  it('offers the wake although older mail the helper cannot take is not due yet', async () => {
    const f = helperFixture('unknown');
    const request = await mailFromTower(f, 'request');
    // A retry backoff (or a quota wait) from before the helper's run failed.
    await mutateOwnerState(f.owner, {
      kind: 'fixture.backoff',
      payload: {},
      prepare(c) {
        stageUpdate(c, 'agentBusMessages', request, { nextAttemptAt: at(10 * MINUTE) });
        return null;
      },
    });
    await tickOwnedSchedules(f.db, f.keyring);
    const [run] = runs(f);
    const relay = await relayFor(f);
    expect(ownedRelayTargets(f.owner, relay.id, relay.token)?.ids).toEqual([f.ids.helper]);
    expect((await relayClaim(f, relay))?.message_id).toBe(run!.messageId);
  });

  it('still holds the wake back while other work for the helper is in flight', async () => {
    const f = helperFixture('unknown');
    const request = await mailFromTower(f, 'request');
    await mutateOwnerState(f.owner, {
      kind: 'fixture.in_flight',
      payload: {},
      prepare(c) {
        stageUpdate(c, 'agentBusMessages', request, { status: 'accepted', acceptedAt: new Date().toISOString() });
        return null;
      },
    });
    await tickOwnedSchedules(f.db, f.keyring);
    const [run] = runs(f);
    const relay = await relayFor(f);
    expect(ownedRelayTargets(f.owner, relay.id, relay.token)).toBeNull();
    expect(await claimFor(f, relay, [f.ids.helper])).toBeNull();
    expect(message(f, run!.messageId!).status).toBe('queued');
  });
});

describe('relay terminal ACK after the native binding moved (feedback d693ac89)', () => {
  async function acceptedRequest() {
    const f = helperFixture('idle');
    const relay = await relayFor(f);
    const request = await mailFromTower(f, 'request');
    const delivery = (await relayClaim(f, relay))!;
    expect(delivery.message_id).toBe(request);
    await ack(f, relay, delivery, 'accepted');
    await childFails(f, request);
    return { f, relay, delivery };
  }

  it.each([
    ['ambiguous', 'native_outcome_ambiguous', 'unknown'],
    ['dead', 'native_start_failed_after_accept', 'idle'],
  ] as const)('settles accepted work %s with the relay code after its child failed', async (outcome, code, rests) => {
    const { f, relay, delivery } = await acceptedRequest();
    const native = helperAddress(f).lastUpstreamSessionId;
    await ack(f, relay, delivery, outcome, { errorCode: code, upstreamSessionId: randomUUID() });
    expect(message(f, delivery.message_id)).toMatchObject({
      status: outcome,
      lastErrorCode: code,
      claimId: delivery.claim_id,
      taskResultStatus: null,
    });
    // The report does not rewrite the native session of a binding that moved on.
    expect(helperAddress(f).lastUpstreamSessionId).toBe(native);
    await f.service.peerFinished(HOST, f.ids.daemon, delivery.message_id);
    expect(daemonSession(f)).toMatchObject({ status: rests, activeMessageId: null });
  });

  it('still refuses a reply, a task result and a completed ACK after the child failed', async () => {
    const { f, relay, delivery } = await acceptedRequest();
    const taskResult = { status: 'succeeded' as const, summary: 'Must not be stored' };
    await expect(
      replyOwnedMessage(f.db, f.owner, f.keyring, { kind: 'relay', id: relay.id, token: relay.token }, delivery.message_id, {
        content: 'Buffered result',
        clientMessageId: randomUUID(),
        claimId: delivery.claim_id,
        taskResult,
      }),
    ).rejects.toMatchObject({ code: 'agent_messaging_binding_stale' });
    await expect(ack(f, relay, delivery, 'completed', { taskResult })).rejects.toMatchObject({
      code: 'agent_messaging_binding_stale',
    });
    await expect(ack(f, relay, delivery, 'completed')).rejects.toMatchObject({
      code: 'agent_messaging_binding_stale',
    });
    // Every other claim check still holds for a terminal ACK.
    await expect(ack(f, relay, { ...delivery, claim_id: randomUUID() }, 'ambiguous')).rejects.toMatchObject({
      code: 'agent_messaging_lease_lost',
    });
    await expect(ack(f, relay, delivery, 'ambiguous', {}, relay.generation + 1)).rejects.toMatchObject({
      code: 'agent_messaging_lease_lost',
    });
    expect(message(f, delivery.message_id)).toMatchObject({ status: 'accepted', taskResultStatus: null });
    expect(f.state.snapshot().table('agentTaskResults').by('messageId', delivery.message_id)).toEqual([]);
  });
});

describe('persistent interval schedule after a capacity failure (feedback d693ac89)', () => {
  it('settles the failed wake, resumes the helper at the next due time and completes', async () => {
    const f = helperFixture('idle');
    const relay = await relayFor(f);
    // 1. The wake is minted, claimed and accepted; the native turn hits the usage limit.
    await tickOwnedSchedules(f.db, f.keyring);
    const [first] = runs(f);
    const firstWake = (await relayClaim(f, relay))!;
    expect(firstWake.message_id).toBe(first!.messageId);
    await ack(f, relay, firstWake, 'accepted');
    await childFails(f, firstWake.message_id);
    await ack(f, relay, firstWake, 'ambiguous', {
      errorCode: 'schedule_capacity',
      error: 'retry_not_before=2026-12-09T15:40:00Z',
    });
    expect(message(f, firstWake.message_id)).toMatchObject({ status: 'ambiguous', lastErrorCode: 'schedule_capacity' });
    await f.service.peerFinished(HOST, f.ids.daemon, firstWake.message_id);
    expect(daemonSession(f)).toMatchObject({ status: 'unknown', activeMessageId: null, standingName: null });

    // 2. The run settles; Tower mail arrives meanwhile; the next due time mints a new wake.
    await tickOwnedSchedules(f.db, f.keyring);
    expect(f.state.snapshot().table('agentScheduleRuns').get(first!.id)).toMatchObject({
      status: 'ambiguous',
      lastError: 'schedule_capacity',
    });
    const towerRequest = await mailFromTower(f, 'request');
    await makeDue(f);
    await tickOwnedSchedules(f.db, f.keyring);
    const second = runs(f).find((run) => run.id !== first!.id)!;
    expect(second).toMatchObject({ status: 'queued', persistent: 1 });

    // 3. The relay is offered the helper, claims the wake past Tower's mail and completes it.
    expect(ownedRelayTargets(f.owner, relay.id, relay.token)?.ids).toEqual([f.ids.helper]);
    const secondWake = (await relayClaim(f, relay))!;
    expect(secondWake.message_id).toBe(second.messageId);
    expect(daemonSession(f)).toMatchObject({ status: 'running', activeMessageId: second.messageId });
    await ack(f, relay, secondWake, 'accepted');
    await ack(f, relay, secondWake, 'completed', {
      taskResult: { status: 'succeeded', summary: 'Queue checked' },
      upstreamSessionId: f.ids.native,
    });
    expect(message(f, secondWake.message_id)).toMatchObject({ status: 'completed', taskResultStatus: 'succeeded' });
    await f.service.peerFinished(HOST, f.ids.daemon, secondWake.message_id);
    expect(daemonSession(f)).toMatchObject({ status: 'idle', activeMessageId: null });
    await tickOwnedSchedules(f.db, f.keyring);
    expect(f.state.snapshot().table('agentScheduleRuns').get(second.id)?.status).toBe('completed');
    expect(Date.parse(f.state.snapshot().table('agentSchedules').get(SCHEDULE)!.nextDueAt!)).toBeGreaterThan(Date.now());
    // Tower's request was neither offered to the unknown helper nor touched.
    expect(message(f, towerRequest)).toMatchObject({ status: 'queued', attempts: 0, lastErrorCode: null });
  });
});

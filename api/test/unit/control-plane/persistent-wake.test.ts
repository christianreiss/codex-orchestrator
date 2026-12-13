import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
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
import { mutateOwnedSchedule, sweepOwnedSchedules, tickOwnedSchedules } from '../../../src/services/schedules/owner.js';
import { REPLACED_BY_UPDATE } from '../../../src/services/schedules/pending-runs.js';
import { retryClientMessageId } from '../../../src/services/schedules/recovery.js';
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
  ACCOUNT = 1,
  LONG_AGO = '2026-11-01T10:00:00.000Z',
  MINUTE = 60_000,
  HOUR = 60 * MINUTE;
const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});
const at = (ms: number) => new Date(Date.now() + ms).toISOString();

interface HelperOptions {
  /** A `once` schedule fires one wake (an operator's quota-stop resume is one). */
  kind?: 'interval' | 'once';
  maxRecoveryAttempts?: number | null;
  /** A Claude account whose five-hour window is full until then; the quota gate reads it. */
  fullUntil?: string;
}

function helperFixture(status: string, options: HelperOptions = {}) {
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
        kind: options.kind ?? 'interval',
        atTime: options.kind === 'once' ? at(-MINUTE) : null,
        cronExpression: null,
        intervalMinutes: options.kind === 'once' ? null : 15,
        timezone: 'Europe/Berlin',
        enabled: 1,
        persistent: 1,
        progressTimeoutSeconds: 600,
        maxRecoveryAttempts: options.maxRecoveryAttempts ?? null,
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
    ...(options.fullUntil
      ? {
          providerAccounts: [
            {
              id: ACCOUNT,
              engine: 'claude',
              label: 'alpha@example.test',
              identityKey: 'identity-alpha',
              mergedIntoAccountId: null,
              state: 'enabled',
              payloadId: null,
              generation: 1,
              lastSelectedAt: null,
              createdAt: now,
              updatedAt: now,
            },
          ],
          claudeUsageSnapshots: [
            {
              id: 1,
              accountId: ACCOUNT,
              hostId: HOST,
              source: 'statusline',
              fiveHourUsedPercent: 100,
              fiveHourResetsAt: options.fullUntil,
              sevenDayUsedPercent: 20,
              sevenDayResetsAt: at(72 * HOUR),
              fetchedAt: now,
              createdAt: now,
            },
          ],
        }
      : {}),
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
const runRow = (f: Fixture, id: string) => f.state.snapshot().table('agentScheduleRuns').get(id)!;
const scheduleRow = (f: Fixture) => f.state.snapshot().table('agentSchedules').get(SCHEDULE)!;
const wakes = (f: Fixture) => f.state.snapshot().messages.by('targetAddressId', f.ids.helper).filter((m) => m.kind === 'schedule');
/** Fakes only `Date`, as quota-continue.test.ts does: the claim's quota gate reads the clock itself. */
function startClock(): number {
  const t0 = Date.now();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(t0);
  onTestFinished(() => {
    vi.useRealTimers();
  });
  return t0;
}
/** After a jump of the clock: the daemon's live connection kept its relay credential renewed meanwhile. */
async function renewRelay(f: Fixture, relay: Relay) {
  await mutateOwnerState(f.owner, {
    kind: 'fixture.relay_renewed',
    payload: {},
    prepare(c) {
      stageUpdate(c, 'agentBusRelays', relay.id, { tokenExpiresAt: at(15 * MINUTE) });
      return null;
    },
  });
}
/** The fake database returns whole rows to column-aliased selects: expose the stored error text as `encrypted`. */
function exposeErrorText(f: Fixture, messageId: string) {
  const row = f.fake.tables.get(schema.agentBusMessages)!.find((r) => r.id === messageId)!;
  row.encrypted = row.lastErrorEnc;
}
/**
 * The incident's wake: claimed and accepted, its native child fails at the
 * usage limit, and the relay ends the delivery ambiguous. With `hookReset` the
 * quota hook records the reset on the run first, as watchdogs.ts does when
 * the child's StopFailure reports the limit.
 */
async function refusedWake(f: Fixture, relay: Relay, end: Partial<OwnedAckInput>, hookReset?: string) {
  await tickOwnedSchedules(f.db, f.keyring);
  const run = runs(f).find((row) => row.status === 'queued')!;
  const delivery = (await relayClaim(f, relay))!;
  expect(delivery.message_id).toBe(run.messageId);
  await ack(f, relay, delivery, 'accepted');
  await childFails(f, delivery.message_id);
  if (hookReset)
    await mutateOwnerState(f.owner, {
      kind: 'fixture.quota_hook',
      payload: {},
      prepare(c) {
        stageUpdate(c, 'agentScheduleRuns', run.id, {
          quotaRecovery: {
            account_id: ACCOUNT,
            native_session_id: f.ids.native,
            window: 'short',
            reset_at: hookReset,
            attempts: 0,
            attempt_at: null,
            stop_id: null,
          },
        });
        return null;
      },
    });
  await ack(f, relay, delivery, 'ambiguous', end);
  await f.service.peerFinished(HOST, f.ids.daemon, delivery.message_id);
  expect(message(f, delivery.message_id)).toMatchObject({ status: 'ambiguous', taskResultStatus: null });
  expect(daemonSession(f)).toMatchObject({ status: 'unknown', activeMessageId: null });
  return { run, delivery, settled: message(f, delivery.message_id) };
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

  it('blocks a persistent wake for a helper the idle timeout closed instead of queuing it (feedback 146a7e8f)', async () => {
    const f = helperFixture('idle');
    // The idle sweep closes the helper: it rested longer than idle_minutes with no mail queued.
    await f.service.sweep(HOST);
    expect(daemonSession(f).status).toBe('closed');
    await tickOwnedSchedules(f.db, f.keyring);
    const [run] = runs(f);
    // Nothing would ever claim the wake: the run ends visibly and holds nothing.
    expect(run).toMatchObject({ status: 'blocked', lastError: 'daemon_session_closed', messageId: null });
    expect(wakes(f)).toHaveLength(0);
    expect(Date.parse(scheduleRow(f).nextDueAt!)).toBeGreaterThan(Date.now());
    const relay = await relayFor(f);
    expect(ownedRelayTargets(f.owner, relay.id, relay.token)).toBeNull();
    expect(daemonSession(f).status).toBe('closed');

    // An operator revives the helper; the next due time wakes it again.
    await mutateOwnerState(f.owner, {
      kind: 'fixture.revived',
      payload: {},
      prepare(c) {
        stageUpdate(c, 'hostDaemonSessions', f.ids.daemon, { status: 'idle', lastActivityAt: new Date().toISOString() });
        return null;
      },
    });
    await makeDue(f);
    await tickOwnedSchedules(f.db, f.keyring);
    const next = runs(f).find((row) => row.id !== run!.id)!;
    expect(next).toMatchObject({ status: 'queued', persistent: 1 });
    expect((await relayClaim(f, relay))?.message_id).toBe(next.messageId);
  });

  it('cancels a queued persistent wake once its helper was closed, and blocks the run (feedback 146a7e8f)', async () => {
    const f = helperFixture('running');
    await tickOwnedSchedules(f.db, f.keyring);
    const [run] = runs(f);
    expect(run).toMatchObject({ status: 'queued' });
    // An operator stop closes the helper while the wake waits for it.
    await mutateOwnerState(f.owner, {
      kind: 'fixture.stopped',
      payload: {},
      prepare(c) {
        stageUpdate(c, 'hostDaemonSessions', f.ids.daemon, { status: 'closed' });
        return null;
      },
    });
    await tickOwnedSchedules(f.db, f.keyring);
    expect(runRow(f, run!.id)).toMatchObject({ status: 'blocked', lastError: 'daemon_session_closed', messageId: run!.messageId });
    expect(message(f, run!.messageId!)).toMatchObject({ status: 'canceled' });
    // A standing agent is woken from closed, so its wake is queued as before.
    const standing = helperFixture('closed');
    await mutateOwnerState(standing.owner, {
      kind: 'fixture.standing',
      payload: {},
      prepare(c) {
        stageUpdate(c, 'hostDaemonSessions', standing.ids.daemon, { standingName: 'Daniele' });
        return null;
      },
    });
    await tickOwnedSchedules(standing.db, standing.keyring);
    expect(runs(standing)[0]).toMatchObject({ status: 'queued', lastError: null });
  });

  it('leaves a wake the relay already claimed alone when the helper is stopped', async () => {
    const f = helperFixture('idle');
    await tickOwnedSchedules(f.db, f.keyring);
    const relay = await relayFor(f);
    const delivery = (await relayClaim(f, relay))!;
    await mutateOwnerState(f.owner, {
      kind: 'fixture.stopped',
      payload: {},
      prepare(c) {
        stageUpdate(c, 'hostDaemonSessions', f.ids.daemon, { status: 'closed' });
        return null;
      },
    });
    await tickOwnedSchedules(f.db, f.keyring);
    expect(message(f, delivery.message_id).status).toBe('leased');
    expect(runs(f)[0]).toMatchObject({ status: 'leased' });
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

describe('persistent interval schedule after a failed run (feedback d693ac89)', () => {
  it('settles a wake that ended ambiguous without capacity evidence, resumes the helper at the next due time and completes', async () => {
    const f = helperFixture('idle');
    const relay = await relayFor(f);
    // 1. The wake is minted, claimed and accepted; the native turn fails, the relay cannot tell how.
    await tickOwnedSchedules(f.db, f.keyring);
    const [first] = runs(f);
    const firstWake = (await relayClaim(f, relay))!;
    expect(firstWake.message_id).toBe(first!.messageId);
    await ack(f, relay, firstWake, 'accepted');
    await childFails(f, firstWake.message_id);
    await ack(f, relay, firstWake, 'ambiguous', { errorCode: 'native_outcome_ambiguous' });
    expect(message(f, firstWake.message_id)).toMatchObject({ status: 'ambiguous', lastErrorCode: 'native_outcome_ambiguous' });
    await f.service.peerFinished(HOST, f.ids.daemon, firstWake.message_id);
    expect(daemonSession(f)).toMatchObject({ status: 'unknown', activeMessageId: null, standingName: null });

    // 2. The run settles and is not repeated; Tower mail arrives meanwhile; the next due time mints a new wake.
    await tickOwnedSchedules(f.db, f.keyring);
    expect(f.state.snapshot().table('agentScheduleRuns').get(first!.id)).toMatchObject({
      status: 'ambiguous',
      lastError: 'native_outcome_ambiguous',
      recoveryCount: 0,
    });
    expect(wakes(f)).toHaveLength(1);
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

  it('settles instead when the recorded reset had passed before the wake was accepted', async () => {
    const f = helperFixture('idle');
    const relay = await relayFor(f);
    // A run keeps its quota recovery across attempts, and a quota-stop resume
    // run starts with the stop's reset: an older reset says nothing about this turn.
    const { run, delivery, settled } = await refusedWake(f, relay, { errorCode: 'native_outcome_ambiguous' }, at(-HOUR));
    await tickOwnedSchedules(f.db, f.keyring);
    expect(runRow(f, run.id)).toMatchObject({
      status: 'ambiguous',
      lastError: 'native_outcome_ambiguous',
      recoveryCount: 0,
      messageId: delivery.message_id,
    });
    expect(wakes(f)).toHaveLength(1);
    expect(message(f, delivery.message_id)).toEqual(settled);
  });
});

describe('a persistent wake refused at a usage limit runs again after the reset (feedback d693ac89)', () => {
  it("waits for the relay's retry_not_before after schedule_capacity, then resumes the helper with a fresh wake", async () => {
    const t0 = startClock();
    const f = helperFixture('idle');
    const relay = await relayFor(f);
    const notBefore = new Date(t0 + 3 * HOUR).toISOString();
    const { run, delivery, settled } = await refusedWake(f, relay, {
      errorCode: 'schedule_capacity',
      error: `retry_not_before=${notBefore}`,
    });
    exposeErrorText(f, delivery.message_id);

    // 1. The run waits for the provider's time: nothing is queued, offered or claimable meanwhile.
    await tickOwnedSchedules(f.db, f.keyring);
    expect(runRow(f, run.id)).toMatchObject({
      status: 'capacity_wait',
      lastError: 'schedule_capacity',
      recoveryCount: 0,
      messageId: delivery.message_id,
    });
    expect(Date.parse(runRow(f, run.id).nextAttemptAt)).toBeGreaterThanOrEqual(Date.parse(notBefore));
    const towerRequest = await mailFromTower(f, 'request');
    expect(ownedRelayTargets(f.owner, relay.id, relay.token)).toBeNull();
    expect(await claimFor(f, relay, [f.ids.helper])).toBeNull();
    vi.setSystemTime(t0 + 2 * HOUR);
    await tickOwnedSchedules(f.db, f.keyring);
    expect(runRow(f, run.id)).toMatchObject({ status: 'capacity_wait', recoveryCount: 0 });
    expect(wakes(f)).toHaveLength(1);

    // 2. Then a fresh wake of the same run; the accepted one stays settled history.
    vi.setSystemTime(Date.parse(notBefore) + MINUTE);
    await renewRelay(f, relay);
    await tickOwnedSchedules(f.db, f.keyring);
    const retried = runRow(f, run.id);
    expect(retried).toMatchObject({ status: 'queued', recoveryCount: 1 });
    expect(retried.messageId).not.toBe(delivery.message_id);
    expect(message(f, retried.messageId!)).toMatchObject({
      kind: 'schedule',
      status: 'queued',
      acceptedAt: null,
      clientMessageId: retryClientMessageId(run.id, 1),
    });
    expect(message(f, retried.messageId!).conversationId).not.toBe(settled.conversationId);
    expect(message(f, delivery.message_id)).toEqual(settled);

    // 3. The helper the refused turn left `unknown` takes it past Tower's mail and completes it.
    expect(ownedRelayTargets(f.owner, relay.id, relay.token)?.ids).toEqual([f.ids.helper]);
    const retry = (await relayClaim(f, relay))!;
    expect(retry).toMatchObject({ message_id: retried.messageId, kind: 'schedule' });
    expect(retry.target).toMatchObject({ schedule_run_id: run.id, schedule_persistent: true });
    await ack(f, relay, retry, 'accepted');
    await ack(f, relay, retry, 'completed', {
      taskResult: { status: 'succeeded', summary: 'Queue checked' },
      upstreamSessionId: f.ids.native,
    });
    await f.service.peerFinished(HOST, f.ids.daemon, retry.message_id);
    expect(daemonSession(f)).toMatchObject({ status: 'idle', activeMessageId: null });
    await tickOwnedSchedules(f.db, f.keyring);
    expect(runRow(f, run.id)).toMatchObject({ status: 'completed', recoveryCount: 1, messageId: retry.message_id });
    expect(message(f, delivery.message_id)).toEqual(settled);
    expect(message(f, towerRequest)).toMatchObject({ status: 'queued', attempts: 0, lastErrorCode: null });
  });

  it('waits for the reset the quota hook recorded and passes the quota gate before the fresh wake', async () => {
    const t0 = startClock();
    const reset = new Date(t0 + 2 * HOUR).toISOString();
    const f = helperFixture('idle', { fullUntil: reset });
    const relay = await relayFor(f);
    // The relay's output check saw no capacity wording; only the hook knows.
    const { run, delivery, settled } = await refusedWake(f, relay, { errorCode: 'native_outcome_ambiguous' }, reset);

    await tickOwnedSchedules(f.db, f.keyring);
    expect(runRow(f, run.id)).toMatchObject({
      status: 'capacity_wait',
      lastError: 'native_outcome_ambiguous',
      recoveryCount: 0,
      messageId: delivery.message_id,
    });
    expect(Date.parse(runRow(f, run.id).nextAttemptAt)).toBeGreaterThanOrEqual(Date.parse(reset));
    expect(ownedRelayTargets(f.owner, relay.id, relay.token)).toBeNull();

    // At the reset the quota gate still keeps its margin.
    vi.setSystemTime(Date.parse(reset));
    await tickOwnedSchedules(f.db, f.keyring);
    expect(runRow(f, run.id)).toMatchObject({ status: 'capacity_wait', lastError: 'quota_wait', recoveryCount: 0 });
    expect(wakes(f)).toHaveLength(1);

    vi.setSystemTime(Date.parse(reset) + 2 * MINUTE);
    await renewRelay(f, relay);
    await tickOwnedSchedules(f.db, f.keyring);
    const retried = runRow(f, run.id);
    expect(retried).toMatchObject({ status: 'queued', recoveryCount: 1, quotaRecovery: { attempts: 1, reset_at: reset } });
    expect(message(f, retried.messageId!)).toMatchObject({
      kind: 'schedule',
      status: 'queued',
      clientMessageId: retryClientMessageId(run.id, 1),
    });
    expect(message(f, delivery.message_id)).toEqual(settled);
    const retry = (await relayClaim(f, relay))!;
    expect(retry).toMatchObject({ message_id: retried.messageId, kind: 'schedule' });
    await ack(f, relay, retry, 'accepted');
    await ack(f, relay, retry, 'completed', { taskResult: { status: 'succeeded', summary: 'Queue checked' } });
    await tickOwnedSchedules(f.db, f.keyring);
    expect(runRow(f, run.id)).toMatchObject({ status: 'completed', recoveryCount: 1 });
  });

  it('retries a once wake, keeps its next_due_at null and pauses the schedule when the recovery limit is spent', async () => {
    const t0 = startClock();
    const f = helperFixture('idle', { kind: 'once', maxRecoveryAttempts: 1 });
    const relay = await relayFor(f);
    const { run } = await refusedWake(f, relay, { errorCode: 'schedule_capacity' });
    await tickOwnedSchedules(f.db, f.keyring);
    expect(runRow(f, run.id)).toMatchObject({ status: 'capacity_wait', recoveryCount: 0 });
    expect(scheduleRow(f)).toMatchObject({ enabled: 1, nextDueAt: null });
    // A once schedule waits at least its five-minute base before the retry.
    expect(Date.parse(runRow(f, run.id).nextAttemptAt)).toBeGreaterThanOrEqual(t0 + 5 * MINUTE);
    vi.setSystemTime(t0 + 10 * MINUTE);
    await tickOwnedSchedules(f.db, f.keyring);
    const retried = runRow(f, run.id);
    expect(retried).toMatchObject({ status: 'queued', recoveryCount: 1 });
    expect(scheduleRow(f)).toMatchObject({ enabled: 1, nextDueAt: null });

    // The fresh wake meets the limit again: the budget of one recovery is spent.
    const retry = (await relayClaim(f, relay))!;
    expect(retry.message_id).toBe(retried.messageId);
    await ack(f, relay, retry, 'accepted');
    await childFails(f, retry.message_id);
    await ack(f, relay, retry, 'ambiguous', { errorCode: 'schedule_capacity' });
    await tickOwnedSchedules(f.db, f.keyring);
    expect(runRow(f, run.id)).toMatchObject({
      status: 'blocked',
      lastError: 'recovery_limit_reached',
      recoveryCount: 1,
      messageId: retry.message_id,
    });
    expect(scheduleRow(f)).toMatchObject({ enabled: 0, pauseReason: 'recovery_limit_reached', nextDueAt: null, version: 2 });
    vi.setSystemTime(t0 + 2 * HOUR);
    await tickOwnedSchedules(f.db, f.keyring);
    expect(wakes(f)).toHaveLength(2);
  });

  it('pausing cancels a run that waits for the reset, and nothing is woken', async () => {
    const t0 = startClock();
    const f = helperFixture('idle');
    const relay = await relayFor(f);
    const { run, delivery, settled } = await refusedWake(f, relay, { errorCode: 'schedule_capacity' });
    await tickOwnedSchedules(f.db, f.keyring);
    expect(runRow(f, run.id).status).toBe('capacity_wait');
    await mutateOwnedSchedule(f.db, f.keyring, 'update', SCHEDULE, 'agent:test', { enabled: false }, 1);
    expect(runRow(f, run.id).status).toBe('canceled');
    vi.setSystemTime(t0 + 2 * HOUR);
    await tickOwnedSchedules(f.db, f.keyring);
    expect(runRow(f, run.id).status).toBe('canceled');
    expect(wakes(f)).toHaveLength(1);
    expect(message(f, delivery.message_id)).toEqual(settled);
  });

  it('a policy update replaces a run that waits for the reset', async () => {
    startClock();
    const f = helperFixture('idle');
    const relay = await relayFor(f);
    const { run, delivery, settled } = await refusedWake(f, relay, { errorCode: 'schedule_capacity' });
    await tickOwnedSchedules(f.db, f.keyring);
    expect(runRow(f, run.id).status).toBe('capacity_wait');
    await mutateOwnedSchedule(f.db, f.keyring, 'update', SCHEDULE, 'agent:test', { max_recovery_attempts: 5 }, 1);
    expect(runRow(f, run.id)).toMatchObject({ status: 'canceled', lastError: REPLACED_BY_UPDATE });
    await tickOwnedSchedules(f.db, f.keyring);
    const replacement = runs(f).find((row) => row.id !== run.id)!;
    expect(replacement).toMatchObject({ status: 'queued', recoveryCount: 0, maxRecoveryAttempts: 5 });
    expect(message(f, replacement.messageId!).clientMessageId).toBe(replacement.id);
    expect(message(f, delivery.message_id)).toEqual(settled);
    // The helper the refused turn left `unknown` takes the replacement's wake.
    expect((await relayClaim(f, relay))?.message_id).toBe(replacement.messageId);
  });
});

describe('stale sweep and persistent one-shot wakes (d693ac89)', () => {
  async function dormantSince(f: Fixture, iso: string) {
    await mutateOwnerState(f.owner, {
      kind: 'fixture.dormant',
      payload: {},
      prepare(c) {
        stageUpdate(c, 'agentBusAddresses', f.ids.helper, { lastSeenAt: iso });
        return null;
      },
    });
  }
  async function persistence(f: Fixture, persistent: 0 | 1) {
    await mutateOwnerState(f.owner, {
      kind: 'fixture.persistence',
      payload: {},
      prepare(c) {
        stageUpdate(c, 'agentSchedules', SCHEDULE, { persistent });
        return null;
      },
    });
  }

  it('keeps a persistent one-shot whose wake waits for an agent dormant for days', async () => {
    const f = helperFixture('unknown', { kind: 'once' });
    await makeDue(f);
    await tickOwnedSchedules(f.db, f.keyring);
    const [run] = f.state.snapshot().table('agentScheduleRuns').by('scheduleId', SCHEDULE);
    expect(run).toMatchObject({ status: 'queued' });
    expect(scheduleRow(f)).toMatchObject({ nextDueAt: null, enabled: 1 });
    await dormantSince(f, at(-3 * 24 * HOUR));
    expect(await sweepOwnedSchedules(f.db)).toEqual([]);
    expect(scheduleRow(f)).toMatchObject({ enabled: 1, deletedAt: null });
    expect(runRow(f, run!.id).status).toBe('queued');
    // The helper the failed run left `unknown` still takes that wake.
    const relay = await relayFor(f);
    expect((await relayClaim(f, relay))?.message_id).toBe(run!.messageId);
  });

  it('still deletes an ordinary one-shot whose wake waits for an agent gone for a day', async () => {
    const f = helperFixture('idle', { kind: 'once' });
    await persistence(f, 0);
    await makeDue(f);
    await tickOwnedSchedules(f.db, f.keyring);
    await dormantSince(f, at(-25 * HOUR));
    expect(await sweepOwnedSchedules(f.db)).toEqual([{ id: SCHEDULE, action: 'expired' }]);
    // A deleted schedule leaves the owner's working set.
    const row = f.state.snapshot().table('agentSchedules').get(SCHEDULE);
    expect(row === undefined || row.deletedAt !== null).toBe(true);
  });
});

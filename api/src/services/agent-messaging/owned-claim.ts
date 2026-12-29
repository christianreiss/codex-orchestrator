import { isStanding, ownedDaemonTakes } from '../host-daemon/standing.js';
import { connectorMessageAllowed } from '../connectors/work.js';
import { ownedEmulation, assertEmulationAdmission } from '../quota-emulation.js';
import { isEngine } from '../../util/engine.js';
import { ownedClaudeTurnBusy } from '../../control-plane/state/receiver-turn-proof.js';
import { stageStopWatchdog } from '../../control-plane/state/session-lifecycle.js';
import { quotaContinueFence, quotaSwitchWatchdog } from '../watchdog-lifecycle.js';
import { quotaContinueSince } from '../quota-stops.js';
import { eq } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { agentBusMessages } from '../../db/schema.js';
import { ConflictError } from '../../http/errors.js';
import type { Keyring } from '../../security/keyring.js';
import { decrypt } from '../../security/secret-box.js';
import type { Json } from '../../control-plane/commands.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { mutateOwnerState, type OwnerRuntime } from '../../control-plane/state/runtime.js';
import { ownedAddress } from '../../control-plane/state/messaging.js';
import { stageUpdate } from '../../control-plane/state/rows.js';
import { noteImmediateInsertion } from '../../control-plane/state/immediate-slot.js';
import { receiverClaimsBetweenTurns, receiverState } from '../agent-receiver-state.js';
import { ownedReceiverReady } from '../../control-plane/streams/receiver.js';
import { daemonExecutionEnabled } from '../host-daemon/policy.js';
import { jsonRecord, normalizeUuid } from './normalize.js';
import { deliveryView, forwardedView } from './views.js';
import type { MessageDelivery } from './types.js';
import {
  assertOwnedDelivery,
  assertOwnedScheduleAcceptance,
  deliveryAttachment,
  ownedFreshStartAllowed,
  type OwnedMessage,
} from './owned-delivery.js';
import { BUSY_TURN_COORDINATION_HINT, BUSY_TURN_HINT, isImmediateInformation } from './smart-queue.js';
import { prepareOwnedPresentations } from './owned-presentations.js';
import { ownedConferenceAdmissionOpen, stageConferenceInviteOutcome } from './conference-protocol.js';
import { isInFlightMessage, isWorkMessage } from './held-work.js';

export interface OwnedClaimOptions {
  targetAddressIds: string[];
  leaseOwner: string;
  claimId: string;
  relayGeneration: number | null;
  skipReceiveCapable: boolean;
  receiverGeneration?: string;
  informationalOnly: boolean;
  immediateOnly?: boolean;
  /**
   * With `immediateOnly`: the busy turn has spent its ordinary insertion, so only
   * coordination may follow. The receiver spaces these claims (feedback 0cf753ef).
   */
  coordinationOnly?: boolean;
  deliveryTimingEnabled?: boolean;
  smartQueue: boolean;
  peerBatch: boolean;
  explicitMessageId?: string;
  /**
   * The claimer is an external REST poll (`/external/v1/inbox`), not a native
   * receiver. It has no turn, so every delivery is immediate and a message's
   * `immediate` timing never needs `delivery_timing_v1` proof (feedback bc801c25).
   */
  pollReceiver?: boolean;
}
const isWork = isWorkMessage;
const inFlight = isInFlightMessage;
const claimingReceiver = (snapshot: OwnerStateSnapshot, options: OwnedClaimOptions) =>
  options.relayGeneration === null ? receiverState(snapshot.sessions.get(options.leaseOwner.slice(8))?.receiver) : null;
/**
 * A relay has no running turn to insert into: each delivery starts a headless turn
 * of its own. `immediate` mail is an ordinary FIFO delivery there and needs no
 * receiver capability; without this it expired unread (feedback 8acc34eb). The same
 * holds for Kimi, whose hooks rang for it while `agent_listen` found nothing.
 */
const takesImmediate = (snapshot: OwnerStateSnapshot, options: OwnedClaimOptions) =>
  options.deliveryTimingEnabled === true || options.relayGeneration !== null ||
  receiverClaimsBetweenTurns(claimingReceiver(snapshot, options));
/**
 * Compared as times: a stored second (`…41Z`) sorts after the same second with
 * milliseconds (`…41.300Z`), so as text a message just sent was not due yet.
 * The relay claims once per work signal and then waits for the next one.
 */
const retryLater = (row: OwnedMessage, now: string) => Date.parse(row.nextAttemptAt) > Date.parse(now);
function presentationOrder(snapshot: OwnerStateSnapshot, row: OwnedMessage): number {
  if (row.kind !== 'digest') return row.dispatchOrder;
  const members = snapshot.messages
    .by('digestId', row.id)
    .filter((member) => row.deliveryClass !== 'coordination' || member.deliveryClass === 'coordination');
  return members.length ? Math.min(...members.map((member) => member.dispatchOrder)) : row.dispatchOrder;
}
/** The rows a claim decision sees, and the subset that occupies or precedes in the peer gate. */
function gateRows(snapshot: OwnerStateSnapshot, options: OwnedClaimOptions, now: string) {
  // A relay never sees queued mail the address's daemon session cannot take: it is
  // neither offered nor ahead of a persistent wake for a helper whose last run
  // failed (standing.ts). Rows in flight still occupy the address.
  const relevant = options.targetAddressIds.flatMap((id) => snapshot.messages.by('targetAddressId', id)).filter(row=>row.status!=='queued' || (connectorMessageAllowed(snapshot,row.id,row.connectorGrantId) &&
    (!options.skipReceiveCapable || ownedDaemonTakes(snapshot, row))));
  const immediate = takesImmediate(snapshot, options);
  const live = relevant.filter((row) => (row.status !== 'queued' || row.deliveryTiming !== 'immediate' || immediate) && (
    ['accepted', 'reboot_hold'].includes(row.status) ||
    (['queued', 'leased'].includes(row.status) && row.expiresAt > now && ownedConferenceAdmissionOpen(snapshot, row, now))));
  return { relevant, live };
}
/** Shared pure decision for claims and advisory mailbox/relay projections. */
export function ownedClaimCandidates(
  snapshot: OwnerStateSnapshot,
  options: OwnedClaimOptions,
  now = new Date().toISOString(),
): OwnedMessage[] {
  const sessionId = options.relayGeneration === null ? options.leaseOwner.slice(8) : null;
  const receiver = claimingReceiver(snapshot, options),
    immediateTaken = takesImmediate(snapshot, options);
  const immediate = (row: OwnedMessage) =>
    isImmediateInformation(row, receiver?.immediate_claim_notice_v1 === true && row.targetSessionId === sessionId,
      receiver?.immediate_coordination_v1 === true);
  const { relevant, live } = gateRows(snapshot, options, now);
  return relevant
    .filter((row) => {
      if (
        row.status !== 'queued' ||
        row.expiresAt <= now ||
        !ownedConferenceAdmissionOpen(snapshot, row, now) ||
        (retryLater(row, now) && (!sessionId || row.deliverySessionId === sessionId))
      )
        return false;
      if (options.explicitMessageId && (row.id !== options.explicitMessageId ||
          !['request', 'task'].includes(row.kind) || row.cancelRequestedAt)) return false;
      if ((row.deliveryTiming === 'immediate' && !immediateTaken) ||
          (options.immediateOnly && !immediate(row)) ||
          (options.coordinationOnly && row.deliveryClass !== 'coordination')) return false;
      if ((!options.smartQueue && row.kind === 'digest') || (options.informationalOnly && isWork(row)))
        return false;
      if (
        snapshot
          .table('agentRebootHandoffs')
          .by('addressId', row.targetAddressId)
          .some((h) => h.status === 'armed')
      )
        return false;
      const peers = live.filter(
        (other) => other.targetAddressId === row.targetAddressId && other.id !== row.id,
      );
      if (options.immediateOnly && row.relatedWorkId &&
          !snapshot.messages.get(row.relatedWorkId)?.acceptedAt) return false;
      if (options.immediateOnly) return !peers.some(other => {
        if (!immediate(other)) return false;
        if (inFlight(other)) return true;
        const earlier = presentationOrder(snapshot, other) < presentationOrder(snapshot, row);
        if (!options.smartQueue && !options.coordinationOnly) return earlier;
        return row.deliveryClass === 'coordination'
          ? other.deliveryClass === 'coordination' && earlier
          : other.deliveryClass === 'coordination' || earlier;
      });
      if (!options.smartQueue)
        return !peers.some((other) => inFlight(other) || other.dispatchOrder < row.dispatchOrder);
      const order = presentationOrder(snapshot, row);
      return !peers.some((other) => {
        if (isWork(row)) return inFlight(other) || (isWork(other) && other.dispatchOrder < row.dispatchOrder);
        if (isWork(other)) return false;
        if (inFlight(other)) return true;
        const earlier = presentationOrder(snapshot, other);
        if (row.deliveryClass === 'coordination')
          return other.deliveryClass === 'coordination' && earlier < order;
        if (other.deliveryClass === 'coordination') return true;
        return row.kind === 'digest'
          ? other.kind === 'digest' && earlier < order
          : other.kind === 'digest' || earlier < order;
      });
    })
    .sort((a, b) => {
      const rank = (row: OwnedMessage) =>
        row.deliveryClass === 'coordination' ? 0 : isWork(row) ? 1 : row.kind === 'digest' ? 2 : 3;
      return options.smartQueue
        ? rank(a) - rank(b) || presentationOrder(snapshot, a) - presentationOrder(snapshot, b)
        : a.dispatchOrder - b.dispatchOrder;
    });
}
export type ExplicitClaimBlockCode =
  | 'already_accepted'
  | 'not_found'
  | 'not_queued'
  | 'expired'
  | 'canceled'
  | 'connector_authority_revoked'
  | 'ineligible_kind'
  | 'quota_wait'
  | 'retry_backoff'
  | 'delivery_timing_unsupported'
  | 'reboot_handoff_armed'
  | 'held_delivery'
  | 'earlier_work'
  | 'earlier_delivery'
  | 'fresh_start_waiting_idle'
  | 'adapter_upgrade_required';
/** Another delivery addressed to the caller's own address; never another recipient's mail. */
export interface ExplicitClaimBlocking {
  message_id: string;
  kind: string;
  work: boolean;
  status: string;
  delivery_class: string;
  held_by_this_session: boolean;
}
export interface ExplicitClaimBlocker {
  code: ExplicitClaimBlockCode;
  /** When the target becomes eligible again (`retry_backoff`, `quota_wait`). */
  until?: string;
  /** The target's own status (`not_queued`) or kind (`ineligible_kind`). */
  status?: string;
  kind?: string;
  held_by_this_session?: boolean;
  blocking?: ExplicitClaimBlocking;
}
/**
 * Why an explicit `agent_accept` claim found nothing (feedback c7efe03e). Pure
 * and advisory: it mirrors `ownedClaimCandidates` and the prepare loop of
 * `claimOwnedDelivery` in their order, changes no claim policy, and returns
 * null when it cannot name a blocker (the caller then reports no reason).
 */
export function explicitClaimBlocker(
  snapshot: OwnerStateSnapshot,
  options: OwnedClaimOptions,
  now = new Date().toISOString(),
): ExplicitClaimBlocker | null {
  if (!options.explicitMessageId) return null;
  const messageId = options.explicitMessageId.toLowerCase(),
    claimId = options.claimId.toLowerCase(),
    sessionId = options.relayGeneration === null ? options.leaseOwner.slice(8) : null;
  const addressed = (row: OwnedMessage) => options.targetAddressIds.includes(row.targetAddressId);
  const blocking = (row: OwnedMessage): ExplicitClaimBlocking => ({
    message_id: row.id,
    kind: row.kind,
    work: isWork(row),
    status: row.status,
    delivery_class: row.deliveryClass,
    held_by_this_session: row.leaseOwner === options.leaseOwner,
  });
  const accepted = snapshot.messages
    .by('claimId', claimId)
    .find((row) => addressed(row) && row.leaseOwner === options.leaseOwner && row.status === 'accepted');
  if (accepted) return { code: 'already_accepted', blocking: blocking(accepted) };
  const row = snapshot.messages.get(messageId);
  // Mail addressed elsewhere is indistinguishable from mail that does not exist.
  if (!row || !addressed(row)) return { code: 'not_found' };
  if (row.status !== 'queued')
    return { code: 'not_queued', status: row.status, held_by_this_session: row.leaseOwner === options.leaseOwner };
  if (row.cancelRequestedAt) return { code: 'canceled' };
  if (row.expiresAt <= now || !ownedConferenceAdmissionOpen(snapshot, row, now)) return { code: 'expired' };
  if (!connectorMessageAllowed(snapshot, row.id, row.connectorGrantId)) return { code: 'connector_authority_revoked' };
  if (!['request', 'task'].includes(row.kind)) return { code: 'ineligible_kind', kind: row.kind };
  const quota = row.quotaEmulationWait;
  if (quota && Date.parse(quota.reset_at) > Date.parse(now)) return { code: 'quota_wait', until: quota.reset_at };
  if (retryLater(row, now) && (!sessionId || row.deliverySessionId === sessionId))
    return { code: 'retry_backoff', until: row.nextAttemptAt };
  if (row.deliveryTiming === 'immediate' && !takesImmediate(snapshot, options))
    return { code: 'delivery_timing_unsupported' };
  if (snapshot.table('agentRebootHandoffs').by('addressId', row.targetAddressId).some((h) => h.status === 'armed'))
    return { code: 'reboot_handoff_armed' };
  const peers = gateRows(snapshot, options, now).live.filter(
    (other) => other.targetAddressId === row.targetAddressId && other.id !== row.id,
  );
  // Held work outranks held information: agent_listen alone does not free it.
  const held = peers
    .filter(inFlight)
    .sort((a, b) =>
      Number(isWork(b)) - Number(isWork(a)) ||
      Number(b.leaseOwner === options.leaseOwner) - Number(a.leaseOwner === options.leaseOwner) ||
      a.dispatchOrder - b.dispatchOrder)[0];
  if (held) return { code: 'held_delivery', blocking: blocking(held) };
  const earlier = peers
    .filter((other) => other.dispatchOrder < row.dispatchOrder && (!options.smartQueue || isWork(other)))
    .sort((a, b) => Number(isWork(b)) - Number(isWork(a)) || a.dispatchOrder - b.dispatchOrder)[0];
  if (earlier) return { code: isWork(earlier) ? 'earlier_work' : 'earlier_delivery', blocking: blocking(earlier) };
  if (!options.skipReceiveCapable && ownedFreshStartAllowed(snapshot, row)) return { code: 'fresh_start_waiting_idle' };
  const capabilities = jsonRecord(snapshot.addresses.get(row.targetAddressId)?.adapterCapabilities) ?? {};
  if (row.executionContractVersion >= 2 && capabilities.execution_contract_version !== 2)
    return { code: 'adapter_upgrade_required' };
  return null;
}
function afterTurnReady(runtime: OwnerRuntime, snapshot: OwnerStateSnapshot, options: OwnedClaimOptions): boolean {
  // Explicit acceptance originates in the current native turn, not a background
  // delivery. All ordinary candidate, ownership and admission checks still apply.
  if (options.explicitMessageId) return true;
  if (options.immediateOnly || options.relayGeneration !== null) return true;
  const session = snapshot.sessions.get(options.leaseOwner.slice(8));
  return !session || session.engine !== 'claude' || receiverState(session.receiver)?.delivery_timing_v1 !== true ||
    !ownedClaudeTurnBusy(runtime, snapshot, session);
}
function authorizeClaim(
  runtime: OwnerRuntime,
  snapshot: OwnerStateSnapshot,
  options: OwnedClaimOptions,
): string {
  // An authenticated protocol-1 stream proves the capability directly. Old
  // signed configs omitted its declaration; never substitute that stale claim
  // for the exact live attachment/native/generation proof checked here.
  const instance = deliveryAttachment(runtime, snapshot, options.leaseOwner);
  if (options.relayGeneration === null) {
    const session = snapshot.sessions.get(options.leaseOwner.slice(8))!;
    if (!session.agentBusAddressId || !options.targetAddressIds.includes(session.agentBusAddressId))
      throw new ConflictError('Agent address binding changed', 'agent_messaging_binding_stale');
    const receiver = receiverState(session.receiver);
    if (options.explicitMessageId && !receiver)
      throw new ConflictError('Explicit work acceptance requires the current native receiver', 'agent_accept_receiver_required');
    if (options.immediateOnly && receiver?.delivery_timing_v1 !== true)
      throw new ConflictError('Receiver does not support immediate delivery', 'delivery_timing_unsupported');
    if (
      receiver &&
      (receiver.generation !== options.receiverGeneration || !ownedReceiverReady(runtime, session, 'peer'))
    )
      throw new ConflictError('Receiver generation is unavailable', 'receiver_generation_changed');
  } else {
    const relay = snapshot.table('agentBusRelays').get(options.leaseOwner.split(':')[1]!)!;
    if (relay.generation !== options.relayGeneration)
      throw new ConflictError('Relay generation changed', 'agent_messaging_lease_lost');
  }
  return instance;
}
function decorate(
  snapshot: OwnerStateSnapshot,
  delivery: MessageDelivery,
  message: OwnedMessage,
): MessageDelivery {
  const remote = snapshot.table('hostDaemonSessions').by('addressId', message.targetAddressId)[0];
  if (remote) delivery.target.daemon_session_id = remote.id;
  if (remote?.model) delivery.target.daemon_model = remote.model;
  if (remote?.effort) delivery.target.daemon_effort = remote.effort;
  // A plan-mode session stays in plan mode for peer-delivered turns too.
  if (remote?.permissionMode === 'plan') delivery.target.daemon_permission_mode = 'plan';
  if (ownedFreshStartAllowed(snapshot, message)) delivery.target.fresh_start_approved = true;
  if (message.kind === 'schedule') {
    const run = snapshot.table('agentScheduleRuns').by('messageId', message.id)[0];
    if (run) {
      Object.assign(delivery.target, {
        schedule_id: run.scheduleId,
        schedule_run_id: run.id,
        schedule_persistent: run.persistent === 1,
        progress_timeout_seconds: run.progressTimeoutSeconds,
      });
      const watchdog = snapshot.table('agentWatchdogs').by('scheduleId', run.scheduleId)[0];
      if (watchdog?.createdBy === 'supervisor') {
        const work=snapshot.table('agentWorkStates').get(message.targetAddressId);
        if(work?.model)delivery.target.daemon_model=work.model;
      }
      if (watchdog)
        Object.assign(delivery.target, {
          watchdog_id: watchdog.id,
          watchdog_deadline_at: watchdog.deadlineAt,
          watchdog_native_session_id: watchdog.nativeSessionId,
        });
    }
  }
  return delivery;
}
export async function claimOwnedDelivery(
  db: Database,
  runtime: OwnerRuntime,
  keyring: Keyring,
  rawOptions: OwnedClaimOptions,
): Promise<MessageDelivery | null> {
  const options = { ...rawOptions, claimId: normalizeUuid(rawOptions.claimId, 'claim_id') };
  if (options.explicitMessageId) {
    options.explicitMessageId = normalizeUuid(options.explicitMessageId, 'message_id');
    if (options.relayGeneration !== null || !options.receiverGeneration || options.informationalOnly || options.immediateOnly)
      throw new ConflictError('Explicit work acceptance requires the current native receiver', 'agent_accept_receiver_required');
  }
  runtime.assertOwner();
  authorizeClaim(runtime, runtime.state.snapshot(), options);
  // A Claude turn the owner still sees as running defers default-timed mail but
  // never immediate information: downgrade instead of refusing, so a receiver
  // whose local gate is already open does not strand `immediate` messages.
  if (!afterTurnReady(runtime, runtime.state.snapshot(), options)) {
    options.immediateOnly = true;
    options.informationalOnly = true;
    options.deliveryTimingEnabled = true;
  }
  const initial = runtime.state.snapshot();
  const replay = initial.messages
    .by('claimId', options.claimId)
    .find(
      (row) =>
        options.targetAddressIds.includes(row.targetAddressId) &&
        row.leaseOwner === options.leaseOwner &&
        ['leased', 'accepted'].includes(row.status),
    );
  if (replay && replay.status === 'accepted') return null; // The executor already owns this work; never present it again.
  if (!options.immediateOnly && !options.explicitMessageId) await prepareOwnedPresentations(db, runtime, keyring, options.targetAddressIds, {
    smart: options.smartQueue,
    peer: options.peerBatch,
    relay: options.skipReceiveCapable,
    includeStaleImmediate: options.peerBatch && options.deliveryTimingEnabled === true,
  });
  else if (options.coordinationOnly && options.peerBatch && !replay &&
      claimingReceiver(initial, options)?.immediate_coordination_v1)
    await prepareOwnedPresentations(db, runtime, keyring, options.targetAddressIds, {
      smart: true, peer: true, relay: false, immediateCoordination: true });
  if (!replay && !ownedClaimCandidates(runtime.state.snapshot(), options).length) return null;
  let selected: OwnedMessage | undefined;
  const { targetAddressIds: _targets, ...request } = options;
  const result = await mutateOwnerState(runtime, {
    kind: 'messaging.claim',
    principal: options.leaseOwner,
    id: options.claimId,
    // Only a lease is the claim's final answer. A refusal (a skipped candidate:
    // quota wait, fresh start, adapter upgrade, ...) keeps its bookkeeping but
    // must not replay `null` to every retry of this claim_id.
    refusalNotReplayed: true,
    payload: JSON.parse(JSON.stringify(request)) as Json,
    authorize(snapshot) {
      authorizeClaim(runtime, snapshot, options);
      if (!afterTurnReady(runtime, snapshot, options)) throw new ConflictError('Receiver activity changed', 'receiver_activity_changed');
      if (selected) {
        if (!connectorMessageAllowed(snapshot,selected.id,selected.connectorGrantId)) throw new ConflictError('Connector authority changed before delivery', 'connector_authority_revoked');
        ownedAddress(snapshot, selected.targetAddressId);
        const receiver = claimingReceiver(snapshot, options);
        if (selected.deliveryTiming === 'immediate' && options.pollReceiver !== true && options.relayGeneration === null &&
            receiver?.delivery_timing_v1 !== true && !receiverClaimsBetweenTurns(receiver))
          throw new ConflictError('Receiver does not support immediate delivery', 'delivery_timing_unsupported');
        if (selected.expiresAt <= new Date().toISOString())
          throw new ConflictError('Message expired before delivery', 'agent_messaging_message_expired');
        if (!ownedConferenceAdmissionOpen(snapshot, selected, new Date().toISOString()))
          throw new ConflictError('Conference deadline has passed', 'agent_messaging_conference_expired');
        if (selected.kind === 'schedule') {
          const run = snapshot.table('agentScheduleRuns').by('messageId', selected.id)[0],
            watchdog = run && snapshot.table('agentWatchdogs').by('scheduleId', run.scheduleId)[0];
          if (watchdog && watchdog.deadlineAt <= new Date().toISOString())
            throw new ConflictError('Watchdog recovery expired', 'watchdog_recovery_unavailable');
        }
      }
    },
    async prepare(ctx) {
      const snapshot = ctx.snapshot,
        now = new Date().toISOString(),
        instance = authorizeClaim(runtime, snapshot, options);
      const existing = snapshot.messages
        .by('claimId', options.claimId)
        .find(
          (row) =>
            options.targetAddressIds.includes(row.targetAddressId) &&
            row.leaseOwner === options.leaseOwner &&
            row.status === 'leased',
        );
      if (existing) {
        if (options.explicitMessageId && (existing.id !== options.explicitMessageId ||
            !['request', 'task'].includes(existing.kind) || existing.cancelRequestedAt))
          throw new ConflictError('Claim belongs to another message', 'agent_messaging_lease_lost');
        const receiver = claimingReceiver(snapshot, options);
        if (options.immediateOnly && !isImmediateInformation(existing,
          existing.targetSessionId === options.leaseOwner.slice(8) && receiver?.immediate_claim_notice_v1 === true,
          receiver?.immediate_coordination_v1 === true))
          return null;
        if (options.informationalOnly && isWork(existing)) return null;
        assertOwnedDelivery(snapshot, existing, options.claimId, options.leaseOwner, options.relayGeneration);
        deliveryAttachment(runtime, snapshot, options.leaseOwner, existing.ownerInstanceId);
        selected = existing;
      } else
        for (const candidate of ownedClaimCandidates(snapshot, options).slice(0, 64)) {
          const target = ownedAddress(snapshot, candidate.targetAddressId);
          if (isWork(candidate) && isEngine(target.engine)) {
            const waiting = candidate.quotaEmulationWait;
            const bound = waiting && candidate.deliverySessionId
              ? snapshot.sessions.get(candidate.deliverySessionId)
              : target.currentSessionId ? snapshot.sessions.get(target.currentSessionId)
                : [...snapshot.sessions.by('agentBusAddressId', target.id)].sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
            if (waiting && Date.parse(waiting.reset_at) > Date.now()) continue;
            if (waiting && (!target.lastUpstreamSessionId || target.continuity !== 'native' ||
                target.lastUpstreamSessionId !== waiting.native_session_id || target.archivedAt)) {
              stageUpdate(ctx, 'agentBusMessages', candidate.id, { status: 'dead', deadAt: now,
                lastErrorCode: 'quota_native_session_changed', updatedAt: now });
              continue;
            }
            if (bound?.providerAccountId || waiting?.account_id) {
              const accountId = waiting?.account_id ?? bound!.providerAccountId!;
              const e = ownedEmulation(snapshot, target.engine, accountId);
              let blocked = false;
              try { assertEmulationAdmission(snapshot, target.engine, accountId); }
              catch (error) { if ((error as { code?: string }).code !== 'quota_emulation_limit') throw error; blocked = true; }
              if (blocked) {
                stageUpdate(ctx, 'agentBusMessages', candidate.id, {
                  lastErrorCode: 'quota_emulation_wait', nextAttemptAt: e.window!.resets_at!,
                  deliverySessionId: bound?.id ?? candidate.deliverySessionId, deliveryUpstreamSessionId: target.lastUpstreamSessionId,
                  quotaEmulationWait: { account_id: accountId, native_session_id: target.lastUpstreamSessionId, reset_at: e.window!.resets_at! },
                  updatedAt: now,
                });
                continue;
              }
              if (waiting && snapshot.accounts.get(accountId)?.state !== 'enabled') continue;
              // Holding work does not grant a new native transcript or a generic retry.
              if (waiting && !waiting.manual_resume && (e.unlimited || !e.settings.enabled || e.settings.action !== 'hard_stop' || !e.settings.auto_resume)) continue;
            } else if (waiting) continue;
          }
          if (
            candidate.kind === 'presence_notice' &&
            (options.skipReceiveCapable || candidate.targetSessionId !== options.leaseOwner.slice(8))
          )
            continue;
          if (options.skipReceiveCapable && target.currentSessionId) continue;
          if (
            options.skipReceiveCapable &&
            !candidate.workKind &&
            (!target.lastUpstreamSessionId || target.continuity !== 'native')
          ) {
            const dead = stageUpdate(ctx, 'agentBusMessages', candidate.id, {
              status: 'dead',
              deadAt: now,
              lastErrorCode: 'native_transcript_missing',
              updatedAt: now,
            });
            stageConferenceInviteOutcome(ctx, dead, now, false);
            continue;
          }
          if (!options.skipReceiveCapable && ownedFreshStartAllowed(snapshot, candidate)) {
            if (candidate.lastErrorCode !== 'fresh_start_waiting_idle')
              stageUpdate(ctx, 'agentBusMessages', candidate.id, {
                lastErrorCode: 'fresh_start_waiting_idle',
                updatedAt: now,
              });
            continue;
          }
          const relay =
            options.relayGeneration === null
              ? undefined
              : snapshot.table('agentBusRelays').get(options.leaseOwner.split(':')[1]!);
          const capabilities = jsonRecord(relay?.capabilities ?? target.adapterCapabilities) ?? {};
          if (candidate.executionContractVersion >= 2 && capabilities.execution_contract_version !== 2) {
            if (candidate.lastErrorCode !== 'adapter_upgrade_required')
              stageUpdate(ctx, 'agentBusMessages', candidate.id, {
                lastErrorCode: 'adapter_upgrade_required',
                updatedAt: now,
              });
            continue;
          }
          if (candidate.kind === 'schedule') {
            const run = snapshot.table('agentScheduleRuns').by('messageId', candidate.id)[0],
              schedule = run && snapshot.table('agentSchedules').get(run.scheduleId);
            if (
              !run ||
              !schedule?.enabled ||
              schedule.deletedAt ||
              (options.skipReceiveCapable && !run.persistent)
            )
              continue;
            const watchdog = snapshot.table('agentWatchdogs').by('scheduleId', run.scheduleId)[0];
            if (watchdog && capabilities.watchdog_protocol_version !== 1) {
              if (candidate.lastErrorCode !== 'adapter_upgrade_required')
                stageUpdate(ctx, 'agentBusMessages', candidate.id, {
                  lastErrorCode: 'adapter_upgrade_required',
                  updatedAt: now,
                });
              continue;
            }
            try {
              await assertOwnedScheduleAcceptance(db, snapshot, candidate, null);
            } catch (error) {
              if (error instanceof ConflictError) continue;
              throw error;
            }
            if (watchdog && quotaSwitchWatchdog(watchdog) && !options.skipReceiveCapable) {
              // The continuation was queued while the failed turn was the
              // newest activity. A turn that began since ends it unsent.
              const fence = quotaContinueFence(snapshot.sessions.get(options.leaseOwner.slice(8)), quotaContinueSince(snapshot, watchdog));
              if (fence === 'superseded') {
                stageStopWatchdog(ctx, watchdog, 'disabled', 'quota_continue_superseded', now);
                continue;
              }
              if (fence === 'busy') continue;
            }
          }
          const remote = snapshot.table('hostDaemonSessions').by('addressId', target.id)[0];
          if (remote && options.skipReceiveCapable) {
            const daemon = snapshot.daemons.get(remote.hostId),
              working = snapshot
                .table('hostDaemonSessions')
                .by('hostId', remote.hostId)
                .filter((row) => ['running', 'stopping'].includes(row.status));
            if (
              !daemon ||
              !daemonExecutionEnabled(daemon.settings) ||
              !ownedDaemonTakes(snapshot, candidate) ||
              working.length >= daemon.settings.max_parallel
            )
              continue;
            // A standing agent's mail waits for its own expiry: a long turn must not drop what arrived meanwhile.
            // A schedule wake is governed by its run (pause, delete, replacement), never by its age.
            if (
              !candidate.quotaEmulationWait &&
              !isStanding(remote) &&
              candidate.kind !== 'schedule' &&
              Date.now() - Date.parse(candidate.createdAt) >= 600_000
            ) {
              stageUpdate(ctx, 'agentBusMessages', candidate.id, {
                status: 'expired',
                expiredAt: now,
                updatedAt: now,
              });
              continue;
            }
            stageUpdate(ctx, 'hostDaemonSessions', remote.id, {
              status: 'running',
              activeMessageId: candidate.id,
              lastActivityAt: now,
            });
          }
          selected = stageUpdate(ctx, 'agentBusMessages', candidate.id, {
            status: 'leased',
            lastErrorCode: candidate.quotaEmulationWait ? null : candidate.lastErrorCode,
            quotaEmulationWait: null,
            attempts: candidate.attempts + 1,
            leaseOwner: options.leaseOwner,
            leaseUntil: null,
            ownershipMode: 'connection',
            ownerInstanceId: instance,
            claimId: options.claimId,
            relayGeneration: options.relayGeneration,
            targetBindingGeneration: target.bindingGeneration,
            deliverySessionId: target.currentSessionId,
            deliveryUpstreamSessionId: target.lastUpstreamSessionId,
            updatedAt: now,
          });
          break;
        }
      if (!selected) return null;
      const [body] = await db
        .select({ contentEnc: agentBusMessages.contentEnc, forwardedEnc: agentBusMessages.forwardedEnc })
        .from(agentBusMessages)
        .where(eq(agentBusMessages.id, selected.id))
        .limit(1);
      if (!body) throw new Error('Claimed message body missing');
      const sender = snapshot.addresses.get(selected.senderAddressId),
        target = snapshot.addresses.get(selected.targetAddressId);
      if (!sender || !target) throw new Error('Claimed message participant missing');
      const receiver = claimingReceiver(snapshot, options);
      return JSON.parse(
        JSON.stringify(
          decorate(
            snapshot,
            {
              ...deliveryView(selected, decrypt(body.contentEnc, keyring), sender, target),
              ...forwardedView(body, keyring),
              ...(options.pollReceiver !== true && options.relayGeneration === null && !receiverClaimsBetweenTurns(receiver) &&
                isImmediateInformation(selected, true, true)
                ? { busy_turn_hint: receiver?.immediate_coordination_v1 ? BUSY_TURN_COORDINATION_HINT : BUSY_TURN_HINT } : {}),
            },
            selected,
          ),
        ),
      ) as Json;
    },
  });
  if (!result) return null;
  const delivery = result as unknown as MessageDelivery,
    current = runtime.state.snapshot().messages.get(delivery.message_id);
  if (!current || current.status !== 'leased') return null;
  assertOwnedDelivery(
    runtime.state.snapshot(),
    current,
    options.claimId,
    options.leaseOwner,
    options.relayGeneration,
  );
  deliveryAttachment(runtime, runtime.state.snapshot(), options.leaseOwner, current.ownerInstanceId);
  ownedAddress(runtime.state.snapshot(), current.targetAddressId);
  if (current.expiresAt <= new Date().toISOString())
    throw new ConflictError('Message expired before delivery', 'agent_messaging_message_expired');
  await assertOwnedScheduleAcceptance(db, runtime.state.snapshot(), current, null);
  if (options.relayGeneration === null && options.pollReceiver !== true && isImmediateInformation(current, true, true))
    noteImmediateInsertion(runtime, runtime.state.snapshot().sessions.get(options.leaseOwner.slice(8)));
  return delivery;
}

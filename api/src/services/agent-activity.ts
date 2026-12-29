import { receiverTurnProofSchema } from '../control-plane/state/receiver-turn-proof.js';
import { z } from 'zod';
import { ConflictError } from '../http/errors.js';
import { receiverState, RECEIVER_FRESH_MS } from './agent-receiver-state.js';

export const ACTIVITY_FRESH_MS = 45_000;
/**
 * How long a turn that went silent still reads as working to people. Hooks fire
 * only between steps, so a long tool, long thinking or a foreground subagent
 * says nothing for minutes. The wrapper then reports `unknown`, which is right
 * for the supervisor (it must not time a process on old evidence) and wrong for
 * a list, where the agent seemed to stop. Bounded, because a lost end of a turn
 * must not read as working for good.
 */
export const QUIET_TURN_MS = 15 * 60_000;
export const activityInputSchema = z
  .object({
    generation: z.guid(),
    binding_generation: z.number().int().nonnegative(),
    native_session_id: z.string().min(1).max(255),
    sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    state: z.enum(['working', 'idle', 'waiting', 'unknown']),
    wait_reason: z.enum(['approval', 'input']).nullable(),
    source: z.enum(['codex-thread', 'grok-session', 'claude-hooks', 'kimi-hooks']),
    evidence_age_ms: z.number().int().nonnegative().max(86_400_000),
    // The observer reports changes only, so the observation stays current for
    // as long as the same receiver remains current. Without it (older
    // wrappers), an observation expires on its own and must be resent.
    receiver_bound: z.boolean().optional(),
    approval_id: z.guid().optional(),
    turn_proof: receiverTurnProofSchema.optional(),
  })
  .strict()
  .refine(
    (v) => (v.state === 'waiting' ? v.wait_reason !== null : v.wait_reason === null),
    'Only waiting activity has a wait reason',
  )
  .refine(v => !v.approval_id || (v.source === 'claude-hooks' && v.wait_reason === 'approval'), 'Only Claude approval waits have an approval ID');
export type ActivityInput = z.infer<typeof activityInputSchema>;
export type ActivityRecord = ActivityInput & {
  received_at: string;
  expires_at: string;
  changed_at: string;
  /**
   * When the newest turn of the session began (server clock, the report's
   * receipt minus its evidence age): the first report that shows the session
   * busy (`working`/`waiting`, or an `active` native turn proof) after one that
   * did not, or a proof whose sequence skipped an intervening turn. Carried
   * forward across reports and receiver generations. The quota continuation
   * fences on it (`quotaContinueFence`): a turn that BEGAN after the failure is
   * a different turn, however quickly it finished.
   */
  turn_started_at?: string;
  /** Set on an `unknown` that is only a working observation grown old (`quietTurn`). */
  quiet_turn?: { until: string; changed_at: string };
  /** Watchdog failure observations already applied to the session (`appliedObservations`). */
  watchdog_observations?: AppliedObservation[];
};

/**
 * Watchdog failure observations (cxx 0.9.222, `watchdog_observation_v1`): the
 * wrapper's broker names every failed native turn with a 32-hex id and
 * replays an unacknowledged report, or carries it on Finish. The ids already
 * applied are kept in the session's `activity` record, newest last, at most
 * WATCHDOG_OBSERVATION_MAX and none older than WATCHDOG_OBSERVATION_MAX_AGE_MS
 * (the broker's own spool bounds), so a replay has no second effect. They live
 * as long as the session row, which is the dedupe key's other half.
 */
export const WATCHDOG_OBSERVATION_MAX = 32;
export const WATCHDOG_OBSERVATION_MAX_AGE_MS = 24 * 3_600_000;
export const WATCHDOG_OBSERVATION_ID = /^[a-f0-9]{32}$/;
export interface AppliedObservation {
  id: string;
  at: string;
}
export function appliedObservations(activity: unknown, now = Date.now()): AppliedObservation[] {
  const list = activity && typeof activity === 'object' ? (activity as { watchdog_observations?: unknown }).watchdog_observations : undefined;
  if (!Array.isArray(list)) return [];
  return list
    .filter((o): o is AppliedObservation => !!o && typeof o === 'object' && typeof (o as AppliedObservation).id === 'string' && typeof (o as AppliedObservation).at === 'string')
    .filter((o) => now - Date.parse(o.at) < WATCHDOG_OBSERVATION_MAX_AGE_MS)
    .slice(-WATCHDOG_OBSERVATION_MAX);
}
export function observationApplied(activity: unknown, id: string, now = Date.now()): boolean {
  return appliedObservations(activity, now).some((o) => o.id === id);
}
/** The session's activity record with `id` noted as applied (the record itself unchanged otherwise). */
export function withAppliedObservation(activity: unknown, id: string, now = Date.now()): Record<string, unknown> {
  const base = activity && typeof activity === 'object' ? (activity as Record<string, unknown>) : {};
  const kept = appliedObservations(activity, now).filter((o) => o.id !== id);
  return { ...base, watchdog_observations: [...kept, { id, at: new Date(now).toISOString() }].slice(-WATCHDOG_OBSERVATION_MAX) };
}

const busyState = (state: unknown, proof: unknown) =>
  state === 'working' || state === 'waiting' || (!!proof && typeof proof === 'object' && (proof as { state?: unknown }).state === 'active');

/** The turn start a new report implies, or the previous one carried forward. */
function turnStart(previous: ActivityRecord | null, input: ActivityInput, now: number): string | undefined {
  const evidence = new Date(now - input.evidence_age_ms).toISOString();
  const was = previous ? busyState(previous.state, previous.turn_proof) : false;
  if (busyState(input.state, input.turn_proof) && !was) return evidence;
  // Two lifecycle events between idle proofs: a whole turn ran between the reports.
  const before = previous?.turn_proof, after = input.turn_proof;
  if (before && after && before.epoch === after.epoch && before.state === 'idle' && after.state === 'idle' && after.sequence > before.sequence + 1)
    return evidence;
  return previous?.turn_started_at;
}

/**
 * An `unknown` after `working` whose evidence is past its freshness means that no
 * hook has fired since: the turn was running and nothing ended it. An event that
 * itself leads to `unknown` (session end, reset) or a failed read has a young
 * age, and a new receiver generation may have missed the end: neither counts.
 */
function quietTurn(previous: ActivityRecord | null, input: ActivityInput, now: number): ActivityRecord['quiet_turn'] {
  if (
    input.state !== 'unknown' ||
    input.evidence_age_ms < ACTIVITY_FRESH_MS ||
    previous?.generation !== input.generation ||
    previous.binding_generation !== input.binding_generation ||
    previous.native_session_id !== input.native_session_id
  )
    return undefined;
  const changed = previous.state === 'working' ? previous.changed_at : previous.quiet_turn?.changed_at;
  return changed ? { until: new Date(now - input.evidence_age_ms + QUIET_TURN_MS).toISOString(), changed_at: changed } : undefined;
}
type Session = {
  activity?: unknown;
  receiver?: unknown;
  engine: string;
  upstreamSessionId: string | null;
  bindingGeneration: number;
  endedAt: string | null;
};

function record(raw: unknown): ActivityRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as ActivityRecord;
  return typeof value.sequence === 'number' && typeof value.expires_at === 'string' ? value : null;
}

/** When the turn that the newest report shows running began; null without a running turn. */
export function runningTurnSince(activity: unknown): string | null {
  const value = record(activity);
  return value && busyState(value.state, value.turn_proof) ? (value.turn_started_at ?? null) : null;
}

/** Pure reducer. The owner supplies exact connection authority; legacy callers
 * retain heartbeat freshness. Duplicate receipts never extend expiry. */
export function acceptActivity(
  session: Session,
  input: ActivityInput,
  now = Date.now(),
  receiverConnected?: boolean,
): ActivityRecord | null {
  const receiver = receiverState(session.receiver);
  const source = { codex: 'codex-thread', claude: 'claude-hooks', grok: 'grok-session', kimi: 'kimi-hooks' }[session.engine];
  if (
    session.endedAt ||
    input.source !== source ||
    input.native_session_id !== session.upstreamSessionId ||
    input.binding_generation !== session.bindingGeneration ||
    receiver?.generation !== input.generation ||
    receiver.native_session_id !== input.native_session_id ||
    receiver.failure ||
    !(receiverConnected ?? (
      Date.parse(receiver.heartbeat_at) <= now && Date.parse(receiver.heartbeat_at) > now - RECEIVER_FRESH_MS
    ))
  ) {
    throw new ConflictError(
      'Activity observer no longer owns this session',
      'agent_activity_binding_changed',
    );
  }
  const previous = record(session.activity);
  if (previous?.generation === input.generation && previous.sequence >= input.sequence) return null;
  const received = new Date(now).toISOString();
  const same =
    previous?.generation === input.generation &&
    previous.binding_generation === input.binding_generation &&
    previous.native_session_id === input.native_session_id &&
    previous.state === input.state &&
    previous.wait_reason === input.wait_reason &&
    previous.approval_id === input.approval_id &&
    (previous.receiver_bound === true || Date.parse(previous.expires_at) > now);
  const started = turnStart(previous, input, now);
  const quiet = quietTurn(previous, input, now);
  // Applied watchdog observations outlive the activity report they sat beside.
  const observations = appliedObservations(session.activity, now);
  return {
    ...input,
    received_at: received,
    expires_at: new Date(now + ACTIVITY_FRESH_MS - input.evidence_age_ms).toISOString(),
    changed_at: same ? previous.changed_at : received,
    ...(started ? { turn_started_at: started } : {}),
    ...(quiet ? { quiet_turn: quiet } : {}),
    ...(observations.length ? { watchdog_observations: observations } : {}),
  };
}

export function activityView(
  session: Session,
  now = Date.now(),
  question = false,
  receiverConnected?: boolean,
) {
  const value = record(session.activity);
  const receiver = receiverState(session.receiver);
  const valid =
    value &&
    !session.endedAt &&
    value.generation === receiver?.generation &&
    !receiver.failure &&
    value.native_session_id === session.upstreamSessionId &&
    value.binding_generation === session.bindingGeneration &&
    (receiverConnected ?? (
      Date.parse(receiver.heartbeat_at) <= now && Date.parse(receiver.heartbeat_at) > now - RECEIVER_FRESH_MS
    )) &&
    Date.parse(value.received_at) <= now &&
    (value.receiver_bound === true || Date.parse(value.expires_at) > now);
  const state = valid ? value.state : 'unknown';
  const portalWait = !session.endedAt && question && (state === 'idle' || state === 'unknown');
  return {
    state: portalWait ? 'waiting' : state,
    wait_reason: portalWait ? 'input' : valid ? value.wait_reason : null,
    source: portalWait ? 'portal-question' : (value?.source ?? null),
    changed_at: value?.changed_at ?? null,
    // Connection-owned observations end on disconnect; legacy ones retain a deadline.
    expires_at: portalWait
      ? null
      : value?.receiver_bound === true && receiverConnected !== undefined
        ? null
        : value?.receiver_bound === true && receiver
          ? new Date(Date.parse(receiver.heartbeat_at) + RECEIVER_FRESH_MS).toISOString()
          : (value?.expires_at ?? null),
    reason:
      portalWait || (valid && state !== 'unknown') ? null : value ? 'expired_or_unavailable' : 'unsupported',
  };
}

/**
 * The activity people see (lists, apps, rooms): `activityView`, except that a
 * running turn which went silent stays `working` (`QUIET_TURN_MS`). Supervision
 * reads `activityView`, never this.
 */
export function displayActivityView(
  session: Session,
  now = Date.now(),
  question = false,
  receiverConnected?: boolean,
): ReturnType<typeof activityView> {
  const view = activityView(session, now, question, receiverConnected);
  const value = record(session.activity);
  const quiet = value?.quiet_turn;
  if (!value || !quiet || view.state !== 'unknown' || Date.parse(quiet.until) <= now) return view;
  // Same ownership checks as the observation itself: identity, receiver, connection.
  const held = activityView({ ...session, activity: { ...value, state: 'working' } }, now, false, receiverConnected);
  if (held.state !== 'working') return view;
  return { ...held, changed_at: quiet.changed_at, expires_at: quiet.until };
}

type AttentionCursors = { portalAttentionCursor: number; portalAttentionClearedCursor: number; portalAttentionClosedCursor: number };

/**
 * Whether the session's newest attention event is still open. An operator
 * message answers an ordinary attention, but not a terminal-approval wait
 * (Claude's `wait_reason: "approval"`): the approval is decided in the
 * terminal on the host, so that attention stays until the wait ends
 * (`attentionApplies`), it is resolved or the session is closed. Without a
 * payload this answers whether the event may still be open, for loading it.
 */
export function attentionOpen(session: AttentionCursors, payload?: Record<string, unknown> | null): boolean {
  if (session.portalAttentionCursor <= session.portalAttentionClosedCursor) return false;
  if (payload === undefined) return true;
  return payload?.wait_reason === 'approval' || session.portalAttentionCursor > session.portalAttentionClearedCursor;
}

/**
 * How long a terminal-approval alert stays current. A wrapper can lose the end
 * of a wait and report it for the rest of its process life; past this age the
 * alert is no longer shown, even if the approval really is still open.
 */
export const APPROVAL_ATTENTION_MAX_MS = 24 * 60 * 60 * 1000;

/** A delayed terminal-approval alert only needs action during the same wait, and for one day at most. */
export function attentionApplies(
  payload: Record<string, unknown>,
  rawActivity: unknown,
  view: ReturnType<typeof activityView>,
  since?: string,
  now = Date.now(),
) {
  if (payload.severity) return false;
  if (payload.wait_reason !== 'approval') return true;
  if (since !== undefined && now - Date.parse(since) >= APPROVAL_ATTENTION_MAX_MS) return false;
  return view.state === 'waiting' && view.wait_reason === 'approval' &&
    typeof payload.approval_id === 'string' && payload.approval_id === record(rawActivity)?.approval_id;
}

/**
 * Whether an accepted report is positive evidence that the terminal-approval
 * wait `approvalId` is over: the session works, is idle, waits for input or
 * for another approval. With `approvalId` null: whether the report can be
 * such evidence for any wait. `unknown` (expired, disconnected, unsupported)
 * and an approval wait without an ID prove nothing.
 */
export function approvalWaitEnded(input: Pick<ActivityInput, 'state' | 'wait_reason' | 'approval_id'>, approvalId: string | null): boolean {
  if (input.state === 'unknown') return false;
  if (input.state === 'waiting' && input.wait_reason === 'approval')
    return !!input.approval_id && (approvalId === null || input.approval_id !== approvalId);
  return true;
}

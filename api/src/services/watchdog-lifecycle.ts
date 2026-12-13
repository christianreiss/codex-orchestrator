import type { Database } from '../db/client.js';
import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
export const WATCHDOG_LIVE = ['watching', 'recovering', 'capacity_wait'];
/**
 * `auth`: the provider rejected the session's login ("Login expired", 401).
 * Never recovered by terminating or restarting (that would only meet the same
 * login again): at most one continuation on another proven account follows
 * (watchdogs.ts), otherwise the recovery stops with `auth_rejected`.
 */
export const WATCHDOG_FAILURES = ['capacity', 'crash', 'hang', 'user_stop', 'blocked', 'auth'] as const;
export type WatchdogFailure = (typeof WATCHDOG_FAILURES)[number];

/**
 * A quota recovery that continues the failed turn on another account of the
 * pool. It differs from every other watchdog in what it must not do: the
 * session is alive and idle, so it is neither terminated nor timed for
 * progress, and its one continuation goes into the running session once the
 * live switch is committed. One per failed turn (the task key carries the
 * time of the failure).
 */
export const QUOTA_SWITCH_TASK = 'quota-switch:';
export const quotaSwitchWatchdog = (row: { taskKey?: string | null; createdBy?: string | null }): boolean =>
  !!row.taskKey?.startsWith(QUOTA_SWITCH_TASK) && !!row.createdBy?.startsWith('quota:');
/** How soon after the failure the recovery first looks whether the session has moved. */
export const QUOTA_SWITCH_FIRST_CHECK_MS = 10_000;
/** The failed turn's own idle report may arrive this long after the failure report (records without `turn_started_at`). */
export const QUOTA_CONTINUE_GRACE_MS = 15_000;
/** A turn start evidenced this little after the failure report still counts as the failed turn's (report timing). */
export const QUOTA_CONTINUE_START_MARGIN_MS = 2_000;
const QUOTA_SWITCH_ACCOUNT = '{{account}}';
export const QUOTA_SWITCH_CONTINUATION =
  'The previous turn failed on a provider quota limit and now continues on ' +
  QUOTA_SWITCH_ACCOUNT +
  '. Continue where you left off; check quota_get before heavy work; do not invent new work. Quota figures now refer to that account (account_status shows the pool). If that task is already finished or was canceled, say so and stop.';
/** The task-key prefix of a continuation after a rejected login (`quota-switch:auth:<native>:<ms>`). */
export const AUTH_SWITCH_TASK = QUOTA_SWITCH_TASK + 'auth:';
export const authSwitchWatchdog = (row: { taskKey?: string | null; createdBy?: string | null }): boolean =>
  quotaSwitchWatchdog(row) && !!row.taskKey?.startsWith(AUTH_SWITCH_TASK);
/** `agent_watchdogs.quota_window` of a continuation after a rejected login: no quota window, the switch is what it waits for. */
export const AUTH_SWITCH_WINDOW = 'auth';
export const AUTH_SWITCH_CONTINUATION =
  'The previous turn failed because the provider rejected the login of the account it ran on; the session now continues on ' +
  QUOTA_SWITCH_ACCOUNT +
  '. Continue where you left off; do not invent new work. Quota figures now refer to that account (account_status shows the pool). If that task is already finished or was canceled, say so and stop.';
/** The continuation as delivered: it names the account the session runs on now. */
export function quotaSwitchContinuation(content: string, account: { id: number | null; label: string | null }): string {
  const name =
    account.id === null
      ? 'another account of the pool'
      : account.label
        ? 'account ' + account.label + ' (#' + account.id + ')'
        : 'account #' + account.id;
  return content.replace(QUOTA_SWITCH_ACCOUNT, name);
}
/** As `CLAUDE_ACTIVE_STALE_MS`: an `active` proof this old no longer says a turn runs. */
const QUOTA_CONTINUE_ACTIVE_STALE_MS = 10 * 60_000;
/**
 * Whether the failed turn is still the newest thing that happened in the
 * session. A turn that began after the failure (a typed prompt, a delivered
 * message) makes the continuation an interruption of work it knows nothing
 * about, so it is dropped; a turn that is still running defers it.
 *
 * The native turn proof decides where the session reports one: it advances only
 * with lifecycle events of the native CLI, so `active` or a finished `idle`
 * observed after the failure is a new turn. `unknown` is what the failed turn
 * itself leaves behind, and what a reconnect or an owner restart resets the
 * proof to; neither is a turn. Without a proof the activity state stands in,
 * and there too `unknown` (hook evidence older than 45 seconds) is no turn.
 */
export function quotaContinueFence(
  session: { activity?: unknown; endedAt?: string | null } | null | undefined,
  armedAt: string,
  now = Date.now(),
): 'clear' | 'busy' | 'superseded' {
  const record =
    session && !session.endedAt
      ? (session.activity as {
          state?: unknown;
          changed_at?: unknown;
          turn_started_at?: unknown;
          turn_proof?: { state?: unknown; observed_at_ms?: unknown } | null;
        } | null)
      : null;
  if (!record || typeof record !== 'object') return 'clear';
  const proof = record.turn_proof;
  // The failed turn's identity: the turn that began last before the failure.
  // A record that knows when its newest turn began (agent-activity.ts) needs
  // no time window: a turn that began after the failure is another turn,
  // however quickly it finished, and any later idle evidence without a new
  // beginning is the failed turn's own (a delayed Stop, a reconnect).
  const started = typeof record.turn_started_at === 'string' ? Date.parse(record.turn_started_at) : NaN;
  if (Number.isFinite(started)) {
    if (started > Date.parse(armedAt) + QUOTA_CONTINUE_START_MARGIN_MS) return 'superseded';
    const proofBusy =
      !!proof && typeof proof === 'object' && proof.state === 'active' &&
      now - (typeof proof.observed_at_ms === 'number' ? proof.observed_at_ms : 0) < QUOTA_CONTINUE_ACTIVE_STALE_MS;
    if (proof && typeof proof === 'object' && typeof proof.state === 'string') return proofBusy ? 'busy' : 'clear';
    return record.state === 'working' || record.state === 'waiting' ? 'busy' : 'clear';
  }
  // Records written before turn starts were kept: the grace window below.
  const limit = Date.parse(armedAt) + QUOTA_CONTINUE_GRACE_MS;
  if (proof && typeof proof === 'object' && typeof proof.state === 'string') {
    const observed = typeof proof.observed_at_ms === 'number' ? proof.observed_at_ms : 0;
    if (proof.state === 'active')
      return observed > limit ? 'superseded' : now - observed < QUOTA_CONTINUE_ACTIVE_STALE_MS ? 'busy' : 'clear';
    return proof.state === 'idle' && observed > limit ? 'superseded' : 'clear';
  }
  const changed = typeof record.changed_at === 'string' ? Date.parse(record.changed_at) : NaN;
  const later = Number.isFinite(changed) && changed > limit;
  if (record.state === 'working' || record.state === 'waiting') return later ? 'superseded' : 'busy';
  return record.state === 'idle' && later ? 'superseded' : 'clear';
}

/**
 * Addresses whose session waits for its continuation on another account. That
 * continuation names the new account itself, so the separate switch notice is
 * left out for them: delivered first, it would start a turn of its own and the
 * failed turn would no longer be the newest activity.
 */
export async function quotaContinuationPending(db: Database, addressIds: string[]): Promise<Set<string>> {
  if (!addressIds.length) return new Set();
  const owner = ownerRuntimeFor(db);
  owner.assertOwner();
  const rows = addressIds.flatMap((id) => owner.state.snapshot().table('agentWatchdogs').by('targetAddressId', id));
  return new Set(rows.filter((row) => WATCHDOG_LIVE.includes(row.status) && quotaSwitchWatchdog(row)).map((row) => row.targetAddressId));
}

export function watchdogRetryTime(now: Date, providerHint?: string) {
  const hint = providerHint ? Date.parse(providerHint) : NaN;
  return new Date(
    Math.max(now.getTime() + 300000 * (1 + Math.random() * 0.2), Number.isFinite(hint) ? hint : 0),
  ).toISOString();
}

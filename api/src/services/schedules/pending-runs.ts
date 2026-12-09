import type { ScheduleInput } from './timing.js';

/**
 * Shown when a persistent schedule targets an address without a recorded native
 * session. A freshly spawned daemon agent only reports its transcript id when its
 * first turn ends, so say when retrying can succeed.
 */
export const NATIVE_SESSION_UNKNOWN_MESSAGE =
  'Persistent recovery requires a known native session. This agent has not reported one yet: ' +
  'an agent started with agent_spawn records it when its first turn ends (agent_spawn_status then ' +
  "shows the operation result's upstream_session_id). Create the schedule, or switch it to persistent, after that.";

/** `last_error` of a pending run an update replaced with one carrying the new policy. */
export const REPLACED_BY_UPDATE = 'replaced_by_update';

type Policy = Pick<ScheduleInput, 'persistent' | 'progress_timeout_seconds' | 'max_recovery_attempts' | 'prompt'>;

/** Whether an update changes what a run snapshots when it is created. */
export function runPolicyChanged(before: Policy, after: Policy): boolean {
  return (
    before.persistent !== after.persistent ||
    (before.progress_timeout_seconds ?? null) !== (after.progress_timeout_seconds ?? null) ||
    (before.max_recovery_attempts ?? null) !== (after.max_recovery_attempts ?? null) ||
    before.prompt !== after.prompt
  );
}

/**
 * A pending run an update may replace: nothing of it is executing. A leased
 * delivery is being handed over and accepted work runs on; both keep their
 * snapshot, as disabling leaves accepted work running.
 */
export function runReplaceable(
  run: { status: string },
  message: { status: string } | null | undefined,
): boolean {
  if (!['waiting', 'queued', 'recovering', 'capacity_wait'].includes(run.status)) return false;
  return !message || !['leased', 'accepted', 'reboot_hold'].includes(message.status);
}

/**
 * The replaced runs were owed: make the replacement due now, so the next tick
 * mints it at once instead of skipping a wake (a fired `once` schedule has no
 * next time of its own). Never the replaced run's own due time: (schedule,
 * due time) is unique per run.
 */
export function nextDueAfterReplacement(nextDueAt: string | null, now: string): string {
  return nextDueAt && nextDueAt <= now ? nextDueAt : now;
}

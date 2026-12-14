/**
 * A wake-up that is stuck until an operator acts: it stopped after repeated failed recoveries
 * (enable it again), or it is switched on and its newest run was blocked by its own configuration,
 * which repeats at every due time until the host or the wake-up changes. Everything else waits or
 * recovers by itself (operator rule C1).
 *
 * One rule for the list's `needs_operator` count, its per-row flag and the Overview's "wake-ups
 * are stuck" row (operator decision D-12, 2026-12-14). The Wake-ups page words each case with the
 * console's `scheduleAttention` (frontend/src/lib/components/schedules/schedule-state.ts), which
 * keeps the same reasons.
 */
export const SCHEDULE_CONFIG_BLOCKS: readonly string[] = ['schedule_host_not_persistent', 'native_session_missing', 'schedule_transcript_missing'];

export function scheduleNeedsOperator(
  row: { enabled: boolean | number; pauseReason: string | null },
  lastRun: { status: string; reason: string | null } | null,
): boolean {
  if (row.pauseReason === 'recovery_limit_reached') return true;
  return !!row.enabled && lastRun?.status === 'blocked' && !!lastRun.reason && SCHEDULE_CONFIG_BLOCKS.includes(lastRun.reason);
}

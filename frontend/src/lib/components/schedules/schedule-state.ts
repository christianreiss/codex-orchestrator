/** What the Wake-ups list says about a schedule: only what needs the operator gets a call to action. */
export interface RunSummary { status: string; reason: string | null; at: string }
export interface ScheduleLike {
  enabled: boolean;
  persistent: boolean;
  pause_reason?: string | null;
  updated_at?: string;
  last_run?: RunSummary | null;
}

export type ScheduleAttention =
  | { kind: "enable_again"; text: string }
  | { kind: "host"; text: string }
  | { kind: "edit"; text: string };

/** Block reasons that repeat at every due time until the configuration changes. */
const CONFIG_BLOCKS: Record<string, ScheduleAttention> = {
  schedule_host_not_persistent: { kind: "host", text: "Host has no resident daemon for this user" },
  native_session_missing: { kind: "edit", text: "Agent has no native session" },
  schedule_transcript_missing: { kind: "edit", text: "Transcript gone" },
};

export function scheduleAttention(row: ScheduleLike): ScheduleAttention | null {
  if (row.pause_reason === "recovery_limit_reached") {
    return { kind: "enable_again", text: "Stopped after repeated failed recoveries. Enabling it again restarts recovery." };
  }
  const run = row.last_run;
  if (row.enabled && run?.status === "blocked" && run.reason) return CONFIG_BLOCKS[run.reason] ?? null;
  return null;
}

/** Pause reasons that need nothing from the operator read as plain muted text. */
export function pauseNote(reason: string, agentBack: boolean): string {
  if (reason === "agent_gone") return agentBack ? "Agent is back" : "Agent gone for 24 h or more";
  if (reason === "quota_stop_dismissed") return "Paused when the quota stop was dismissed";
  if (reason === "recovery_limit_reached") return "Recovery limit reached";
  return reason;
}

/** Rows that need the operator first; the rest keep their order. */
export function actionFirst<T extends ScheduleLike>(rows: readonly T[]): T[] {
  const needs = (row: T) => (scheduleAttention(row) ? 0 : 1);
  return rows.map((row, index) => ({ row, index })).sort((a, b) => needs(a.row) - needs(b.row) || a.index - b.index).map((x) => x.row);
}

const RUN_STATUS: Record<string, string> = {
  waiting: "Waiting for its time",
  queued: "Queued for delivery",
  leased: "Being delivered",
  accepted: "Running",
  recovering: "Recovering",
  capacity_wait: "Waiting for capacity",
  completed: "Completed",
  canceled: "Canceled",
  dead: "Failed",
  expired: "Expired",
  ambiguous: "Outcome unknown",
  blocked: "Blocked",
};
const RUN_REASON: Record<string, string> = {
  schedule_host_not_persistent: "host has no resident daemon for this user",
  native_session_missing: "agent has no native session",
  schedule_transcript_missing: "transcript gone",
  recovery_limit_reached: "recovery limit reached",
  recovery_limit: "recovery limit reached",
  daemon_session_closed: "daemon session closed",
  delivery_missing: "delivery missing",
};
export function runStatusWord(status: string): string {
  return RUN_STATUS[status] ?? status;
}
export function runReasonWord(reason: string | null | undefined): string | null {
  return reason ? (RUN_REASON[reason] ?? reason) : null;
}

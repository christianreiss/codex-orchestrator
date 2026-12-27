/** What the Wake-ups page says about a wake-up and its past runs. Only what needs the operator gets a call to action. */
import type { ScheduleRun } from "#lib/api/schedules.ts";
import { plural, type Verdict } from "#lib/verdict/verdict.ts";

export interface RunSummary { status: string; reason: string | null; at: string }
export interface ScheduleLike {
  enabled: boolean;
  persistent: boolean;
  kind?: string;
  next_due_at?: string | null;
  pause_reason?: string | null;
  updated_at?: string;
  last_run?: RunSummary | null;
}

export type ScheduleAttention = { kind: "enable_again" | "host" | "edit"; text: string };

/** Block reasons that repeat at every due time until the configuration changes. */
const CONFIG_BLOCKS: Record<string, ScheduleAttention> = {
  schedule_host_not_persistent: { kind: "host", text: "Host keeps no agent running" },
  native_session_missing: { kind: "edit", text: "Agent has no session to wake" },
  schedule_transcript_missing: { kind: "edit", text: "The agent's transcript is gone" },
};

export function scheduleAttention(row: ScheduleLike): ScheduleAttention | null {
  if (row.pause_reason === "recovery_limit_reached") return { kind: "enable_again", text: "Crashed too often" };
  const run = row.last_run;
  if (row.enabled && run?.status === "blocked" && run.reason) return CONFIG_BLOCKS[run.reason] ?? null;
  return null;
}

/** Pause reasons that need nothing from the operator read as plain text; paused by hand needs no reason. */
export function pauseNote(reason: string, agentBack: boolean): string {
  if (reason === "agent_gone") return agentBack ? "Its agent is back" : "Its agent has been gone for a day";
  if (reason === "quota_stop_dismissed") return "Paused with the dismissed quota stop";
  if (reason === "recovery_limit_reached") return "Crashed too often";
  return reason;
}

/* ---------- the list ---------- */

export type WakeGroup = "needs" | "on" | "paused" | "done" | "gone";
export const WAKE_GROUPS: Record<WakeGroup, string> = { needs: "Needs you", on: "On", paused: "Paused", done: "Done", gone: "Agent gone" };
const ORDER = Object.keys(WAKE_GROUPS) as WakeGroup[];
const RUNNING = ["leased", "accepted", "recovering"];
const PENDING = [...RUNNING, "waiting", "queued", "capacity_wait"];

export const isRunning = (row: ScheduleLike) => !!row.last_run && RUNNING.includes(row.last_run.status);
export function wakeGroup(row: ScheduleLike, agentBack = false): WakeGroup {
  if (scheduleAttention(row)) return "needs";
  if (!row.enabled) return row.pause_reason === "agent_gone" && !agentBack ? "gone" : "paused";
  // A single wake-up that has fired stays for a day, then the server removes it.
  return row.kind === "once" && !row.next_due_at && !(row.last_run && PENDING.includes(row.last_run.status)) ? "done" : "on";
}
/** What needs the operator first, then what wakes next; the rest keeps its order. */
export function sortWakes<T extends ScheduleLike>(rows: readonly T[], agentBack: (row: T) => boolean = () => false): T[] {
  const rank = new Map(rows.map((row) => [row, ORDER.indexOf(wakeGroup(row, agentBack(row)))]));
  const next = (row: T) => (rank.get(row) === ORDER.indexOf("on") && row.next_due_at ? row.next_due_at : "9");
  return [...rows].sort((a, b) => rank.get(a)! - rank.get(b)! || (next(a) < next(b) ? -1 : next(a) > next(b) ? 1 : 0));
}

/** The line under the title: only what needs somebody, how many are on or paused stands at the groups. `stuck` is the server's count over every page of the list. */
export function wakeVerdict(groups: readonly WakeGroup[], stuck: number): Verdict | null {
  const waiting = Math.max(stuck, groups.filter((group) => group === "needs").length);
  return waiting ? { lead: { text: plural(waiting, "wake-up needs you", "wake-ups need you"), tone: "warning" }, parts: [] } : null;
}

/* ---------- past runs ---------- */

type Dot = "working" | "waiting" | "failed" | null;
const RUN: Record<string, { words: string; dot: Dot }> = {
  waiting: { words: "Waits for its time", dot: "waiting" },
  queued: { words: "Waits for the agent", dot: "waiting" },
  leased: { words: "Being delivered", dot: "working" },
  accepted: { words: "Running", dot: "working" },
  recovering: { words: "Starts again", dot: "working" },
  capacity_wait: { words: "Waits for the provider", dot: "waiting" },
  completed: { words: "Finished", dot: null },
  canceled: { words: "Canceled", dot: null },
  dead: { words: "Failed", dot: "failed" },
  expired: { words: "Expired", dot: "failed" },
  ambiguous: { words: "Outcome unknown", dot: "failed" },
  blocked: { words: "Did not start", dot: "failed" },
};
/** What the agent said about its work. A finished run says nothing about that by itself. */
const RESULT: Record<string, { words: string; dot: Dot }> = {
  succeeded: { words: "Succeeded", dot: null },
  failed: { words: "Agent reports a failure", dot: "failed" },
  blocked: { words: "Agent reports it is stuck", dot: "failed" },
};
const REASON: Record<string, string> = {
  schedule_host_not_persistent: "host keeps no agent running",
  native_session_missing: "agent has no session to wake",
  schedule_transcript_missing: "the agent's transcript is gone",
  recovery_limit_reached: "too many crashes",
  recovery_limit: "too many crashes",
  daemon_session_closed: "the agent was stopped",
  delivery_missing: "the delivery was lost",
  replaced_by_update: "the wake-up was changed",
};
export function runReasonWord(reason: string | null | undefined): string | null {
  // The server repeats the state as the reason when nothing more is known.
  return !reason || reason in RUN ? null : (REASON[reason] ?? reason);
}
export interface RunLine { words: string; dot: Dot; notes: string[]; /** When it is tried again. */ next: string | null }
export function runLine(run: Pick<ScheduleRun, "status" | "task_result_status" | "recovery_count" | "last_error" | "delivery_reason" | "next_attempt_at">): RunLine {
  const state = (run.status === "completed" && RESULT[run.task_result_status ?? ""]) || (RUN[run.status] ?? { words: run.status, dot: null });
  const retried = run.status === "capacity_wait" || run.status === "recovering";
  const notes = [
    ...(run.status === "completed" && !RESULT[run.task_result_status ?? ""] ? ["no result reported"] : []),
    // While it is only waiting the code is no failure; the words already say what it waits for.
    ...(run.status === "completed" || retried ? [] : [...new Set([runReasonWord(run.last_error), runReasonWord(run.delivery_reason)])].filter((word) => word !== null)),
    ...(run.recovery_count > 0 ? [`restarted ${run.recovery_count === 1 ? "once" : `${run.recovery_count} times`}`] : []),
  ];
  return { ...state, notes, next: retried ? run.next_attempt_at : null };
}

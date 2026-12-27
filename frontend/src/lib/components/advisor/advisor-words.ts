/** What the Advisor page says about the service, a session and its answers. Pure, so `node --test` can load it. */
import type { AdvisorHealth, AdvisorSessionRow } from "#lib/api/advisor.ts";
import { plural, type Verdict, type VerdictPart } from "#lib/verdict/verdict.ts";

/** Words for why the advisor is, or is not, available. */
const REASON: Record<string, string> = {
  ok: "Agents can ask",
  advisor_host_missing: "The advisor container is not set up",
  agent_messaging_disabled: "Messaging is off",
  advisor_daemon_disabled: "The advisor is off",
  advisor_daemon_unhealthy: "The advisor is not working properly",
  advisor_daemon_offline: "The advisor has been offline for more than 6 hours",
  advisor_engine_unavailable: "No engine is active on the advisor",
  advisor_model_unavailable: "No allowed model is left for the advisor",
};
export const advisorReason = (reason: string) => REASON[reason] ?? reason;
/** Switched off or never set up is somebody's choice, not a fault. */
const BY_CHOICE = new Set(["advisor_host_missing", "agent_messaging_disabled", "advisor_daemon_disabled"]);

const KIND: Record<string, string> = { verify: "Check a change", classify: "Diagnose a failure", tier_check: "Rate a task", general: "General question" };
export const kindWords = (kind: string) => KIND[kind] ?? kind;

const ANSWER: Record<string, string> = { agree: "Agrees", disagree: "Disagrees", needs_info: "Needs to know more", "n/a": "No verdict" };
export const answerWords = (verdict: string | null) => (verdict === null ? null : (ANSWER[verdict] ?? verdict));

const ENDED: Record<string, string> = {
  done: "the agent was done", idle: "nobody asked further", stopped: "stopped by an operator", timeout: "no answer in time", error: "ended with an error", offer_expired: "did not start in time", daemon_disabled: "the advisor was switched off",
};

export const endedWords = (reason: string) => ENDED[reason] ?? reason;

/** Why one question got no answer, from the code the server kept with it; null for a code that has no words. */
const UNANSWERED: Record<string, string> = {
  timeout: "No answer in time.", offer_expired: "The advisor did not start in time.", advisor_startup_timeout: "The advisor did not start in time.", stopped: "An operator stopped the advisor first.", daemon_disabled: "The advisor was switched off first.", native_exit: "The advisor's CLI stopped with an error.", closed: "The agent closed the advisor first.",
};
export const unansweredWords = (code: unknown): string | null => (typeof code === "string" ? (UNANSWERED[code] ?? null) : null);

export interface SessionState { dot: "working" | "on" | "waiting" | "failed" | null; words: string; note: string | null }
export function sessionState(row: Pick<AdvisorSessionRow, "status" | "busy" | "close_reason">): SessionState {
  if (row.status === "starting") return { dot: "waiting", words: "Starting", note: null };
  if (row.status === "open") return row.busy ? { dot: "working", words: "Answering", note: null } : { dot: "on", words: "Open", note: "can be asked again" };
  // Done or no longer needed is how a session is meant to end; only another reason is worth a word.
  const note = row.close_reason && !["done", "idle"].includes(row.close_reason) ? endedWords(row.close_reason) : null;
  return row.status === "failed" ? { dot: "failed", words: "Failed", note } : { dot: null, words: "Closed", note };
}

/**
 * "Agents can ask · 1 session answering · 2 of 8 sessions failed in 24 hours". How many can answer at once
 * is said only when that many do: the next question is refused then. Failures are over and the caller was
 * told, so they stay quiet and link to their list.
 */
export function advisorVerdict(health: AdvisorHealth): Verdict {
  const { availability, daemon, last_24h: day } = health;
  const parts: VerdictPart[] = [];
  if (daemon?.enabled && daemon.busy > 0) parts.push({ text: `${plural(daemon.busy, "session", "sessions")} answering${daemon.busy >= daemon.max_parallel ? ", no room for more" : ""}`, tone: "muted" });
  if (day.failed > 0) parts.push({ text: `${day.failed} of ${plural(day.opened, "session", "sessions")} failed in 24 hours`, tone: "muted", href: "/advisor?status=failed" });
  else parts.push({ text: `${plural(day.opened, "session", "sessions")} in 24 hours`, tone: "muted" });
  if (!availability.enabled) return { lead: { text: advisorReason(availability.reason), tone: BY_CHOICE.has(availability.reason) ? "muted" : "warning" }, parts };
  if (daemon?.enabled && !daemon.connected) return { lead: { text: "Not connected right now", tone: "warning" }, parts };
  return { lead: { text: advisorReason("ok"), tone: "ok" }, parts };
}

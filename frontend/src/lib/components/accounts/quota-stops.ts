/**
 * Sessions stopped at a usage limit, in words (`GET /admin/quota-stops`).
 *
 * Pure and import-free at runtime (type imports are erased) so `node --test`
 * can load it.
 */
import type { QuotaStop } from "../../api/quota-stops";

/** Why the last resume ended, where the reason code alone reads poorly. */
const LAST_ERROR: Record<string, string> = {
  quota_continue_superseded: "a new turn started first, so the continuation was not sent",
  quota_switch_late: "the switch to another account did not happen in time",
  auth_switch_late: "the switch away from the rejected sign-in did not happen in time",
  auth_session_ended: "the session ended before it could continue",
  auth_rejected: "the provider rejected the sign-in again",
};

/** The stop's state as the operator reads it. */
export function quotaStopStateText(stop: Pick<QuotaStop, "state" | "resume_mode" | "last_error">): string {
  switch (stop.state) {
    case "open":
      return stop.last_error ? `Stopped; the last resume ended (${LAST_ERROR[stop.last_error] ?? stop.last_error.replaceAll("_", " ")})` : "Stopped";
    case "recovering":
      return stop.resume_mode === "continue" ? "Continuing after the switch or reset" : stop.resume_mode === "resume" ? "Resuming after the reset" : "Recovery running";
    case "resumed":
      return "Resumed";
    case "dismissed":
      return "Marked handled";
    case "superseded":
      return "Went on without a resume";
    case "expired":
      return "Expired";
  }
}

/** Which usage window stopped it. */
export function quotaStopWindowText(stop: Pick<QuotaStop, "window" | "proof">): string {
  const window = stop.window === "short" ? "5-hour limit" : stop.window === "long" ? "Weekly limit" : "Usage limit";
  return stop.proof === "quota_limit" ? `${window}, refused by the provider` : `${window}, reading at 100%`;
}

const MANUAL_REASON: Record<string, string> = {
  target_unavailable: "The agent is archived or disabled.",
  native_session_changed: "Another session runs at this agent now.",
  live_session_engine: "Only a running Claude, Codex or Grok session can be continued from here; resume a Kimi session on its host.",
  receiver_unavailable: "The session's channel receiver is not attached.",
  host_not_persistent: "This host has no resident daemon to resume the session.",
};

/** What the Resume dialog says will happen, and whether it can happen from here. */
export function quotaStopResumePlan(stop: Pick<QuotaStop, "resume" | "engine">): { remote: boolean; text: string } {
  const resume = stop.resume;
  if (!resume) return { remote: false, text: "This stop is closed." };
  if (resume.mode === "continue")
    return {
      remote: true,
      text: "The running session gets one message to continue its task, once its scope has switched to an account with room or its limit has reset. Under the manual policy the switch is requested as well.",
    };
  if (resume.mode === "resume")
    return {
      remote: true,
      text: "The host's resident daemon resumes the session from its own transcript once an account has room or the limit has reset, with up to 3 attempts. A missing transcript stops it; no fresh session is started.",
    };
  return { remote: false, text: `${(resume.reason && MANUAL_REASON[resume.reason]) || "This session cannot be resumed from here."} Run the command on the host as its user, in its directory.` };
}

/** Whether the stopped session still runs or ended, and who continues it: the row's second line. */
export function quotaStopSessionText(stop: Pick<QuotaStop, "state" | "resume">): string {
  if (stop.state !== "open" || !stop.resume) return "";
  if (stop.resume.mode === "continue") return "Session still open. Resume continues it on an account with room.";
  if (stop.resume.mode === "resume") return "Session ended. Resume restarts it on its host, on an account with room.";
  return "";
}

export const isOpenStop = (stop: Pick<QuotaStop, "state">): boolean => stop.state === "open";

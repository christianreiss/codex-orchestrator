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

/** Why the resume before this one did not carry the session on. */
export function quotaStopLastError(stop: Pick<QuotaStop, "last_error">): string {
  return stop.last_error ? `The last resume ended: ${LAST_ERROR[stop.last_error] ?? stop.last_error.replaceAll("_", " ")}.` : "";
}

const windowName = (stop: Pick<QuotaStop, "window">): string => (stop.window === "short" ? "5-hour limit" : stop.window === "long" ? "weekly limit" : "usage limit");

/** Where it stopped, for "… stopped at": "the 5-hour limit of Private". */
export const quotaStopLimit = (stop: Pick<QuotaStop, "window" | "account">): string => `the ${windowName(stop)}${stop.account?.label ? ` of ${stop.account.label}` : ""}`;

/** The last name of the folder it worked in: what tells two sessions of one host apart. */
export const quotaStopFolder = (stop: Pick<QuotaStop, "cwd">): string => stop.cwd?.split("/").filter(Boolean).at(-1) ?? "";

/** The proof behind a stop, for its dialog: "5-hour limit: the provider refused a turn". */
export const quotaStopWindowText = (stop: Pick<QuotaStop, "window" | "proof">): string =>
  `${windowName(stop)}: ${stop.proof === "quota_limit" ? "the provider refused a turn" : "the reading was at 100%"}`;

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

export const isOpenStop = (stop: Pick<QuotaStop, "state">): boolean => stop.state === "open";

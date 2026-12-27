/**
 * One plan write as a component reads it: the acknowledgement, or the refusal
 * (or unconfirmed outcome) to show beside the control. Never throws. The caller
 * creates the request id once per intent and keeps it while the same intent is
 * retried after an unconfirmed outcome, so "Try again" cannot act twice (INT-3).
 */
import { ApiError } from "../../api/client";

export type PlanWriteResult<T> = { ok: true; value: T } | { ok: false; message: string; uncertain: boolean; code?: string };

export async function planWrite<T>(run: () => Promise<T>): Promise<PlanWriteResult<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    if (error instanceof ApiError) {
      // A stale revision names the fix; every other answer is the server's own words.
      if (error.code === "plan_revision_conflict") return { ok: false, message: "Someone changed this since you opened it. The page now shows the current state; check it and try again.", uncertain: false, code: error.code };
      return { ok: false, message: error.message, uncertain: error.status >= 500, code: error.code };
    }
    return { ok: false, message: "No answer from the server; the change may or may not have been made.", uncertain: true };
  }
}

/** What to say beside the control after a refused or unconfirmed write. */
export const refusal = (result: Extract<PlanWriteResult<unknown>, { ok: false }>): string => (result.uncertain ? `${result.message} Try again: the same request is sent, so it cannot apply twice.` : result.message);

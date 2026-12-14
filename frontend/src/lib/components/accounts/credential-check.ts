/**
 * One engine's credential check as Accounts shows it in the engine tab's summary (operator decision
 * D-9, 2026-12-14): the verdict of the server's check of the engine's serving credential, and for
 * Claude the sign-in's expiry. The Overview shows only whether the check service runs.
 *
 * Pure (type imports and pure relative modules only) so `node --test` can load it.
 */
import type { LoginExpiry, RunnerStatus } from "../../api/runner";
import type { ProviderAccount } from "../../api/accounts";
import type { Engine } from "../../constants/engines";
import { runnerCheckedAt, runnerEngineStatus } from "../dashboard/runner-state";

export interface EngineCheck {
  /** "OK", "Failed", "Checking", "Not checked yet", "Not configured", "Check service unavailable". */
  word: string;
  /** Only a failed check is a problem; everything else is plain or muted words. */
  tone: "default" | "danger" | "muted";
  /** The time the verdict stands on (a failure's own time, else the newest check). */
  at: string | null;
  /** The server's reason for a failure ("<account> failed its check: …"). */
  error: string | null;
  /** The check can run now (the service is ready). */
  runnable: boolean;
}

/**
 * The engine's verdict. A failure is the engine's own `fail` state only: a check service that is down
 * or not configured is the Overview's matter and reads here as muted words, never as a failed engine.
 */
export function engineCheck(runner: RunnerStatus | null, engine: Engine, running = false): EngineCheck {
  const ready = !!runner?.configured && !!runner.ready;
  const status = runnerEngineStatus(runner, engine);
  const state = (status?.state ?? "").toLowerCase();
  const base = { error: null, runnable: ready };
  if (running || state === "running") return { ...base, word: "Checking", tone: "muted", at: null };
  if (state === "fail") return { ...base, word: "Failed", tone: "danger", at: status?.last_fail ?? runnerCheckedAt(status), error: status?.last_error ?? null };
  const checked = runnerCheckedAt(status);
  if (state === "ok" && checked) return { ...base, word: "OK", tone: "default", at: status?.last_check ?? checked };
  if (runner && !runner.configured) return { ...base, word: "Not configured", tone: "muted", at: null };
  if (runner && !runner.ready) return { ...base, word: "Check service unavailable", tone: "muted", at: null };
  return { ...base, word: "Not checked yet", tone: "muted", at: null };
}

export interface SignInExpiry {
  tone: "danger" | "warning";
  /** "Sign-in expired", "Sign-in expires in 2 days". */
  text: string;
  at: string | null;
  /** The account whose refresh token it is, when one matches the expiry (to offer its Sign in…). */
  account: ProviderAccount | null;
}

/**
 * Claude's sign-in expiry (the refresh token of the credential the check judged), only when it needs
 * the operator: expired (danger) or expiring within the server's warning window (warning). The remedy
 * is a new sign-in on that account, from the console; the account is the enabled one whose refresh
 * token ends at the same minute.
 */
export function signInExpiry(expiry: LoginExpiry | null | undefined, accounts: readonly ProviderAccount[]): SignInExpiry | null {
  if (!expiry || (expiry.state !== "expired" && expiry.state !== "expiring")) return null;
  const at = expiry.expires_at;
  const end = at ? Date.parse(at) : NaN;
  const account = Number.isFinite(end)
    ? (accounts.find((a) => a.state !== "removing" && a.refresh_expires_at && Math.abs(Date.parse(a.refresh_expires_at) - end) < 60_000) ?? null)
    : null;
  if (expiry.state === "expired") return { tone: "danger", text: "Sign-in expired", at, account };
  const days = expiry.days_remaining;
  return { tone: "warning", text: days === null ? "Sign-in expires soon" : `Sign-in expires in ${days} ${days === 1 ? "day" : "days"}`, at, account };
}

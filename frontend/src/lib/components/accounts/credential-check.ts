/**
 * One engine's credential check as Accounts shows it (operator decision D-9, 2026-12-14): the verdict of
 * the server's check of the engine's serving credential, the account it blames, and for Claude the
 * sign-in's expiry. The Overview shows only whether the check service runs.
 *
 * Pure (type imports and pure relative modules only) so `node --test` can load it.
 */
import type { LoginExpiry, RunnerStatus } from "../../api/runner";
import type { ProviderAccount } from "../../api/accounts";
import type { Engine } from "../../constants/engines";
import { runnerCheckedAt, runnerEngineStatus } from "../dashboard/runner-state";
import { displayName } from "./account-state";

export interface EngineCheck {
  /** "OK", "Failed", "Checking", "Not checked yet", "Not configured", "Check service unavailable". */
  word: string;
  /** Only a failed check is a problem; everything else is plain or muted words. */
  tone: "default" | "danger" | "muted";
  /** The time the verdict stands on (a failure's own time, else the newest check). */
  at: string | null;
  /** The server's reason for a failure ("Claude credential of <account> failed its check: …"). */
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

/**
 * The account a failed check names, so that its own row can say it. Null when the failure names none, or
 * one that is not listed: nobody's row stands for it then.
 */
export function blamedAccount(error: string | null, accounts: readonly ProviderAccount[]): ProviderAccount | null {
  const subject = error?.match(/^(?:\w+ credential of )?(.+?) failed its check/)?.[1];
  return (subject && accounts.find((a) => [a.label, displayName(a), a.email, a.provider_email].includes(subject))) || null;
}

export interface SignInExpiry {
  tone: "danger" | "warning";
  /** What the row says: "Sign-in has expired", "Sign-in ends in 2 days". */
  text: string;
  at: string | null;
  /** The account whose sign-in it is; null when several could be meant. */
  account: ProviderAccount | null;
}

/**
 * Claude's sign-in expiry (the refresh token of the credential the check judged), only when it needs
 * the operator: expired (danger) or expiring within the server's warning window (warning). The remedy
 * is a new sign-in on that account, from the console: the one whose refresh token ends at the same
 * minute, or the engine's only account.
 */
export function signInExpiry(expiry: LoginExpiry | null | undefined, accounts: readonly ProviderAccount[]): SignInExpiry | null {
  if (!expiry || (expiry.state !== "expired" && expiry.state !== "expiring")) return null;
  const at = expiry.expires_at;
  const end = at ? Date.parse(at) : NaN;
  const listed = accounts.filter((a) => a.state !== "removing");
  const account = listed.find((a) => a.refresh_expires_at && Math.abs(Date.parse(a.refresh_expires_at) - end) < 60_000) ?? (listed.length === 1 ? listed[0]! : null);
  if (expiry.state === "expired") return { tone: "danger", text: "Sign-in has expired", at, account };
  const days = expiry.days_remaining;
  return { tone: "warning", text: `Sign-in ends ${days === null ? "soon" : `in ${days} ${days === 1 ? "day" : "days"}`}`, at, account };
}

/** The server's own window for a sign-in that ends soon (`login-expiry.ts`). */
const ENDING_MS = 3 * 86_400_000;

/**
 * The same for any one account, by its own refresh token: the server's check judges only the engine's
 * serving credential, so a resting account's end went unsaid (2026-12-29, DLS). Null while it is far off,
 * unknown, or past (then the sign-in itself is refused and the row says so).
 */
export function accountExpiry(account: ProviderAccount, now = Date.now()): SignInExpiry | null {
  const at = account.refresh_expires_at;
  const left = at ? Date.parse(at) - now : NaN;
  if (account.state === "removing" || !(left > 0 && left <= ENDING_MS)) return null;
  const days = Math.ceil(left / 86_400_000);
  return { tone: "warning", text: `Sign-in ends in ${days} ${days === 1 ? "day" : "days"}`, at: at!, account };
}

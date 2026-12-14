/**
 * Console provider sign-in, as words and next steps (docs/interface-api.md,
 * "Console provider sign-in"). The component renders what these return; every
 * named state of the flow (INT-7) is decided here so it can be tested.
 *
 * Pure and import-free at runtime (type imports are erased) so `node --test`
 * can load it. Engine names come in from the caller (`engineLabel`, NAV-1).
 */
import type { AuthEngine } from "../../api/auth";
import type { LoginAttempt, LoginAttemptSummary, LoginEngineCapability, LoginFailure, LoginOverview, LoginState } from "../../api/logins";

export const TERMINAL_LOGIN_STATES: ReadonlySet<LoginState> = new Set(["stored", "failed", "expired", "cancelled", "interrupted"]);

export const isTerminalLogin = (state: LoginState): boolean => TERMINAL_LOGIN_STATES.has(state);


/** Who the operator signs in with: the provider's own account, not the engine. */
export function providerName(engine: AuthEngine, engineName: string): string {
  return engine === "codex" ? "ChatGPT" : engineName;
}

/** What the sign-in is for: renewing one stored account or adding one to an engine's pool. */
export type LoginTarget = { mode: "renew"; accountId: number } | { mode: "add"; engine: AuthEngine };

/** The engine's sign-in capability, or null while the overview is unknown or malformed. */
export function loginCapability(overview: LoginOverview | undefined | null, engine: AuthEngine): LoginEngineCapability | null {
  const capability = overview?.engines?.[engine];
  return capability && typeof capability.available === "boolean" ? capability : null;
}

/**
 * Whether the engine has a console sign-in at all, so "Sign in here" leads the method tabs.
 * Unknown (no overview yet, or an older API) counts as no: Upload stays first and nothing moves later.
 */
export function signInSupported(overview: LoginOverview | undefined | null, engine: AuthEngine): boolean {
  const capability = loginCapability(overview, engine);
  if (!capability) return false;
  return capability.available || capability.reason === "service_unavailable" || capability.reason === "engine_disabled";
}

/** An attempt that is still running: not final. A failed one that may be retried is reached through a start's 409. */
export const isOpenSummary = (attempt: Pick<LoginAttemptSummary, "state">): boolean => !isTerminalLogin(attempt.state);

/** The running attempt for this target, whoever started it. */
export function openAttemptFor(overview: LoginOverview | undefined | null, target: LoginTarget): LoginAttemptSummary | null {
  const attempts = Array.isArray(overview?.attempts) ? overview.attempts : [];
  return (
    attempts.find((attempt) =>
      isOpenSummary(attempt) &&
      (target.mode === "renew" ? attempt.mode === "renew" && attempt.account_id === target.accountId : attempt.mode === "add" && attempt.engine === target.engine),
    ) ?? null
  );
}

/** Running renewals by account id, for the Accounts rows. */
export function openRenewals(overview: LoginOverview | undefined | null): Map<number, LoginAttemptSummary> {
  const out = new Map<number, LoginAttemptSummary>();
  for (const attempt of Array.isArray(overview?.attempts) ? overview.attempts : []) {
    if (attempt.mode === "renew" && attempt.account_id !== null && isOpenSummary(attempt)) out.set(attempt.account_id, attempt);
  }
  return out;
}

/** Running "add account" sign-ins, which have no row yet. */
export function openAdds(overview: LoginOverview | undefined | null): LoginAttemptSummary[] {
  return (Array.isArray(overview?.attempts) ? overview.attempts : []).filter((attempt) => attempt.mode === "add" && isOpenSummary(attempt));
}

export interface LoginNotice {
  tone: "default" | "warning" | "destructive" | "info";
  title: string;
  body: string;
}

/** Why the engine cannot sign in from the console right now, or null when it can. */
export function unavailableNotice(capability: LoginEngineCapability | null, engineName: string): LoginNotice | null {
  if (!capability) {
    return { tone: "warning", title: "Sign-in status unknown", body: "The console could not read whether sign-in is available. Use Upload or the one-time command instead." };
  }
  if (capability.available) return null;
  switch (capability.reason) {
    case "not_available_yet":
      return { tone: "info", title: `${engineName} sign-in is not available yet`, body: `Signing in to ${engineName} from the console is not available yet. Use Upload or the one-time command.` };
    case "cli_missing":
      return { tone: "warning", title: `${engineName} sign-in is not installed`, body: `The sign-in service on this installation does not include the ${engineName} CLI. Use Upload or the one-time command.` };
    case "engine_disabled":
      return { tone: "warning", title: `${engineName} is disabled fleet-wide`, body: "Turn it back on under Engines to sign in. Stored credentials are kept in the meantime." };
    case "service_unavailable":
    default:
      return { tone: "warning", title: "The sign-in service is not available", body: "This installation's sign-in service is not configured or not answering. Upload and the one-time command still work." };
  }
}

/** The account a renewal is for, as the operator knows it. */
export interface LoginContext {
  engineName: string;
  provider: string;
  /** Renew: the account's display name. */
  accountName?: string | null;
}

export interface FailureView extends LoginNotice {
  /** `POST …/retry` may store the held credential again. */
  retry: boolean;
  /** Start over with a fresh link (every final failure). */
  restart: boolean;
  /** Show the sanitized CLI output. */
  transcript: boolean;
}

/** One failed attempt in words; the server's message is kept where it says more than the code. */
export function failureView(failure: LoginFailure | null, context: LoginContext): FailureView {
  const retry = failure?.retryable === true;
  const base = { tone: "destructive" as const, retry, restart: !retry, transcript: false };
  const message = failure?.message ?? "The sign-in ended without storing a credential.";
  switch (failure?.code) {
    case "account_identity_mismatch": {
      const who = failure.signed_in_as ? `You signed in as ${failure.signed_in_as}` : "You signed in to a different account";
      const target = context.accountName ? `; this account is ${context.accountName}` : "";
      return { ...base, title: "Wrong account", body: `${who}${target}. Nothing was changed. Sign in again with the account this renewal is for.` };
    }
    case "account_identity_unavailable":
      return { ...base, tone: "warning", title: `${context.provider} could not confirm the account`, body: `${message} Nothing was changed yet; the signed-in credential is held, so you can try storing it again.` };
    case "runner_unreachable":
      return { ...base, tone: "warning", title: failure.runner_reachable ? "Verification was inconclusive" : "Verification is unavailable", body: `${message} Nothing was changed yet; the signed-in credential is held, so you can try storing it again.` };
    case "login_service_unreachable":
      return { ...base, title: "The sign-in service stopped answering", body: retry ? `${message} The signed-in credential is held; try storing it again.` : `${message} Nothing was changed. Upload and the one-time command still work.` };
    case "code_rejected":
      return { ...base, title: `${context.provider} refused the code`, body: `${message} Nothing was changed. Start a new sign-in for a new link.` };
    case "save_failed":
      return { ...base, title: "The sign-in could not be saved", body: `${message} Nothing was changed. Start a new sign-in for a new link.`, transcript: true };
    case "provider_error":
      return { ...base, title: `${context.provider} ended the sign-in`, body: `${message} Nothing was changed. Upload stays available.`, transcript: true };
    case "prompt_unrecognized":
      return { ...base, title: "The sign-in could not be completed", body: `${message} Nothing was changed. The sign-in output below shows what the CLI printed.`, transcript: true };
    case "verification_failed":
      return { ...base, title: "Verification failed", body: retry ? `${message} The signed-in credential is held; try again.` : message };
    case "engine_disabled":
      return { ...base, tone: "warning", title: `${context.engineName} is disabled fleet-wide`, body: `${message} Nothing was changed.` };
    case "superseded":
      return { ...base, tone: "warning", title: "The account changed meanwhile", body: retry ? `${message} Try storing the signed-in credential again.` : message };
    case "interrupted":
      return { ...base, tone: "warning", title: "Interrupted by a restart", body: "The sign-in service or the server restarted during this sign-in. Nothing was changed; start a new sign-in." };
    default:
      return { ...base, title: "Sign-in failed", body: message };
  }
}

/** A final state that is not a failure record: expired, cancelled, interrupted. */
export function endedNotice(attempt: Pick<LoginAttempt, "state" | "failure">): LoginNotice | null {
  if (attempt.state === "expired") return { tone: "warning", title: "The sign-in expired", body: "Nothing was changed. Start a new sign-in for a new link." };
  if (attempt.state === "cancelled") return { tone: "default", title: "Sign-in cancelled", body: "Nothing was changed." };
  if (attempt.state === "interrupted") return { tone: "warning", title: "Interrupted by a restart", body: "The sign-in service or the server restarted during this sign-in. Nothing was changed; start a new sign-in." };
  return null;
}

/** What a refused start means for the dialog. */
export type StartRefusal =
  | { kind: "resume"; attemptId: string }
  | { kind: "other_admin"; attemptId: string | null }
  | { kind: "notice"; notice: LoginNotice };

/** Reads an `ApiError`-shaped refusal of `POST /admin/accounts/logins`. */
export function startRefusal(error: { status?: number; code?: string; message?: string; body?: unknown }, engineName: string): StartRefusal {
  const body = (error.body && typeof error.body === "object" ? error.body : {}) as Record<string, unknown>;
  const message = error.message ?? "The sign-in could not be started.";
  switch (error.code) {
    case "login_in_progress": {
      const attemptId = typeof body.attempt_id === "string" ? body.attempt_id : null;
      if (attemptId && body.mine === true) return { kind: "resume", attemptId };
      return { kind: "other_admin", attemptId };
    }
    case "login_capacity":
      return { kind: "notice", notice: { tone: "warning", title: "Too many sign-ins at once", body: `${message} Finish or cancel another sign-in, then try again.` } };
    case "login_engine_unavailable":
      return {
        kind: "notice",
        notice: unavailableNotice({ available: false, reason: body.reason === "cli_missing" ? "cli_missing" : "not_available_yet", cli_version: null }, engineName)!,
      };
    case "login_service_unreachable":
      return { kind: "notice", notice: unavailableNotice({ available: false, reason: "service_unavailable", cli_version: null }, engineName)! };
    case "engine_disabled":
      return { kind: "notice", notice: unavailableNotice({ available: false, reason: "engine_disabled", cli_version: null }, engineName)! };
    case "not_found":
      return { kind: "notice", notice: { tone: "destructive", title: "Account not found", body: "This account was removed. Nothing was started." } };
    default:
      return { kind: "notice", notice: { tone: "destructive", title: "The sign-in could not be started", body: message } };
  }
}

/** A Claude renewal's sign-in hint: the account's known e-mail address, so the operator lands on the right account. */
export function loginHintFor(engine: AuthEngine, email: string | null | undefined): string | undefined {
  if (engine !== "claude" || !email) return undefined;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : undefined;
}

/** The Accounts route's `?login=` deep link: `new`, or the id of the account to renew. */
export type LoginParam = { kind: "new" } | { kind: "renew"; accountId: number } | null;

export function parseLoginParam(value: string | null | undefined): LoginParam {
  const text = (value ?? "").trim();
  if (!text) return null;
  if (text === "new") return { kind: "new" };
  return /^[1-9]\d{0,9}$/.test(text) ? { kind: "renew", accountId: Number(text) } : null;
}

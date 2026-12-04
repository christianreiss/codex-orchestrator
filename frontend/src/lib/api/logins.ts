/**
 * Console provider sign-in (docs/interface-api.md, "Console provider sign-in").
 *
 * The server runs the vendor's own CLI login in the `auth-login` sidecar; the
 * console only ever sees the allowlisted sign-in link, the one-time code and a
 * sanitized transcript, and only for the admin who started the attempt. Paths
 * stay literal so the API's frontend path coverage test can resolve them.
 */
import { api } from "./client";
import type { AuthEngine } from "./auth";

export type LoginMode = "renew" | "add";
export type LoginState = "starting" | "awaiting_user" | "verifying" | "stored" | "failed" | "expired" | "cancelled" | "interrupted";
export type LoginFailureCode =
  | "login_service_unreachable"
  | "prompt_unrecognized"
  | "provider_error"
  | "code_rejected"
  | "save_failed"
  | "account_identity_mismatch"
  | "account_identity_unavailable"
  | "runner_unreachable"
  | "verification_failed"
  | "engine_disabled"
  | "superseded"
  | "interrupted";
export type LoginUnavailableReason = "not_available_yet" | "service_unavailable" | "cli_missing" | "engine_disabled";

export interface LoginEngineCapability {
  available: boolean;
  reason: LoginUnavailableReason | null;
  cli_version: string | null;
}

/** One attempt as the overview lists it: no link, no code. */
export interface LoginAttemptSummary {
  attempt_id: string;
  mode: LoginMode;
  engine: AuthEngine;
  account_id: number | null;
  state: LoginState;
  created_at: string;
  updated_at: string;
  /** Started by the signed-in admin. */
  mine: boolean;
  failure_code: LoginFailureCode | null;
}

export interface LoginOverview {
  service: { configured: boolean; reachable: boolean };
  engines: Record<AuthEngine, LoginEngineCapability>;
  limits: { max_open_attempts: number };
  attempts: LoginAttemptSummary[];
}

export interface LoginFailure {
  code: LoginFailureCode;
  message: string;
  /** `POST …/retry` re-runs the store from the credential the sidecar still holds. */
  retryable: boolean;
  /** The address the provider reported for the signed-in account, when known. */
  signed_in_as?: string | null;
  /** `runner_unreachable` only: the runner answered, but its check was inconclusive. */
  runner_reachable?: boolean;
}

export interface LoginAttempt {
  attempt_id: string;
  mode: LoginMode;
  engine: AuthEngine;
  account_id: number | null;
  account_label: string | null;
  state: LoginState;
  created_at: string;
  updated_at: string;
  deadline_at: string | null;
  retry_until: string | null;
  sign_in: {
    url: string;
    user_code: string | null;
    needs_code: boolean;
    code_expires_at: string | null;
    login_hint: string | null;
  } | null;
  input_error: { code: "code_rejected"; message: string } | null;
  failure: LoginFailure | null;
  result: {
    account_id: number;
    account_label: string | null;
    account_created: boolean;
    canonical_generation: number | null;
    verification_state: "verified";
  } | null;
  transcript: string[];
}

export type LoginStart =
  | { mode: "renew"; account_id: number; login_hint?: string }
  | { mode: "add"; engine: AuthEngine; label?: string; login_hint?: string };

// Under the "accounts" root: every accounts.login.updated (and accounts.updated) reaches them.
export const loginKeys = {
  overview: () => ["accounts", "logins"] as const,
  attempt: (id: string) => ["accounts", "logins", id] as const,
};

export const loginsApi = {
  overview: () => api.get<LoginOverview>("/admin/accounts/logins"),
  start: (input: LoginStart) => api.post<LoginAttempt>("/admin/accounts/logins", input),
  get: (id: string) => api.get<LoginAttempt>(`/admin/accounts/logins/${encodeURIComponent(id)}`),
  code: (id: string, code: string) => api.post<LoginAttempt>(`/admin/accounts/logins/${encodeURIComponent(id)}/code`, { code }),
  retry: (id: string) => api.post<LoginAttempt>(`/admin/accounts/logins/${encodeURIComponent(id)}/retry`, {}),
  cancel: (id: string) => api.delete<LoginAttempt>(`/admin/accounts/logins/${encodeURIComponent(id)}`),
};

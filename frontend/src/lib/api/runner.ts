/**
 * Runner verification API surface.
 *
 * Backs the dashboard "Runner state" card. Wraps:
 *   - GET  /admin/runner               → current proxy status
 *   - POST /admin/runner/run           → trigger Codex verification
 *   - POST /admin/runner/run-claude    → trigger Claude verification
 *
 * The /admin/runner response shape comes from `RunnerProxyService.status()`
 * (api/src/services/runner-proxy.ts). It exposes shared runner configuration
 * plus engine-scoped persisted telemetry under `runner.engines`.
 *
 * No WebSocket events exist for runner state changes today, so the card
 * refreshes through the shared live-update stream.
 */
import type { Engine } from "../constants/engines";
import { api, ApiError } from "./client";
import { createQuery, createMutation, useQueryClient } from "@tanstack/svelte-query";

/* Response shapes ------------------------------------------------------- */

/**
 * Mirrors the {@link RunnerStatus} interface in
 * `api/src/services/runner-proxy.ts`.
 *
 * Combined fields (`state`, `last_run`, `last_error`, `last_result`) are kept
 * for compatibility, but dashboard rendering should prefer `engines`.
 */
export interface RunnerStatus {
  configured: boolean;
  url: string | null;
  ready: boolean;
  detail: string;
  /** Optional: one of `idle` | `running` | `ok` | `fail`. */
  state?: string | null;
  /** Optional ISO timestamp of the most recent verification attempt. */
  last_run?: string | null;
  /** Optional last error message (when state === "fail"). */
  last_error?: string | null;
  /** Optional last successful result blob (string or structured payload). */
  last_result?: string | Record<string, unknown> | null;
  engines?: {
    codex?: RunnerEngineStatus | null;
    claude?: RunnerEngineStatus | null;
    grok?: RunnerEngineStatus | null;
    kimi?: RunnerEngineStatus | null;
  } | null;
}

export interface LoginExpiry {
  state: "unknown" | "ok" | "expiring" | "expired" | "not_applicable";
  expires_at: string | null;
  days_remaining: number | null;
}

export interface RunnerEngineStatus {
  login_expiry?: LoginExpiry;
  state?: string | null;
  last_check?: string | null;
  last_ok?: string | null;
  last_fail?: string | null;
  last_run?: string | null;
  last_error?: string | null;
}

export interface RunnerStateResponse {
  runner: RunnerStatus;
}

/**
 * Mirrors {@link RunnerRunResult} in `api/src/services/runner-proxy.ts`.
 *
 * The trigger runs the canonical auth store's verification pipeline, so the
 * result is a verdict about the stored credential, never credential bytes: no
 * `auth`, no `updated_auth`. This type must not declare a field the server
 * interface does not, which
 * `api/test/unit/contract/frontend-runner-result-fields.test.ts` enforces —
 * `output` used to sit here for a value the service never produced.
 *
 * `reachable` and `latency_ms` are present only when a live probe actually ran
 * (`probed === true`); absent is "not probed", not "unreachable".
 */
export interface RunnerRunResult {
  status: "ok" | "fail" | "unconfigured";
  engine?: Engine;
  verdict?: "verified" | "failed" | "unknown";
  applied?: boolean;
  probed?: boolean;
  detail?: string;
  reason?: string;
  reachable?: boolean;
  latency_ms?: number;
  canonical_digest_before?: string;
  canonical_digest?: string;
  canonical_last_refresh?: string;
  payload_id?: number;
  [key: string]: unknown;
}

/* Query keys ------------------------------------------------------------ */

export const runnerKeys = {
  state: () => ["runner", "state"] as const,
};

/* Query / mutation builders -------------------------------------------- */

/** Runner observations refresh through owner events and explicit checks. */
export function createRunnerStateQuery() {
  return createQuery<RunnerStateResponse>(() => ({
    queryKey: runnerKeys.state(),
    queryFn: () => api.get<RunnerStateResponse>("/admin/runner"),

  }));
}

export function createRunCodexRunnerMutation() {
  const qc = useQueryClient();
  return createMutation<RunnerRunResult, ApiError, void>(() => ({
    mutationFn: () => api.post<RunnerRunResult>("/admin/runner/run", {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: runnerKeys.state() });
    },
  }));
}

export function createRunClaudeRunnerMutation() {
  const qc = useQueryClient();
  return createMutation<RunnerRunResult, ApiError, void>(() => ({
    mutationFn: () => api.post<RunnerRunResult>("/admin/runner/run-claude", {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: runnerKeys.state() });
    },
  }));
}
export function createRunGrokRunnerMutation() {
  const qc = useQueryClient();
  return createMutation<RunnerRunResult, ApiError, void>(() => ({
    mutationFn: () => api.post<RunnerRunResult>("/admin/runner/run-grok", {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: runnerKeys.state() });
    },
  }));
}
export function createRunKimiRunnerMutation() {
  const qc = useQueryClient();
  return createMutation<RunnerRunResult, ApiError, void>(() => ({
    mutationFn: () => api.post<RunnerRunResult>("/admin/runner/run-kimi", {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: runnerKeys.state() });
    },
  }));
}

/**
 * Auth seeding + canonical upload for the operator-facing admin UI.
 *
 * Two operator workflows live behind `/admin/auth/*`:
 *  - `seed-command` mints a short-lived bash one-liner the operator runs on the
 *    host to capture credentials, returned as `{ command, expires_at, engine }`.
 *    Only a backend running without a database cannot mint a token; it falls
 *    back to a bare `{ status, queued }` acknowledgement, so the SeedAuthDialog
 *    accepts either shape.
 *  - `upload` accepts the canonical auth payload (Codex auth JSON, Claude
 *    native credentials JSON, or a genuine Anthropic API key) so the fleet can
 *    repair drifted hosts directly.
 */
import type { Engine } from "../constants/engines";
import {
  createMutation,
  type QueryClient,
} from "@tanstack/svelte-query";
import { api, ApiError } from "./client";
import { hostsKeys } from "./hosts";

export type AuthEngine = Engine;

export interface SeedCommandResponse {
  status?: string;
  queued?: boolean;
  command?: string;
  expires_at?: string;
}

/**
 * The subset this UI reads of the upload route's `StoreAuthCandidateResult` +
 * `{ received, size }`.
 *
 * `verification_state` is the field that matters and was previously missing
 * here: the route answers 200 even when the live runner probe leaves the
 * candidate `pending` or `failed`, and the setup checklist counts only
 * `verified`. Reading `status` alone reports success for credentials that will
 * never be served.
 */
export interface UploadAuthResponse {
  status?: string;
  received?: boolean;
  size?: number;
  verification_state?: "pending" | "verified" | "failed" | "unknown";
  runner_applied?: boolean;
  runner_skipped_reason?: string;
  engine?: AuthEngine;
}

export interface SeedCommandVars {
  accountId?: number;
  engine: AuthEngine;
}

export interface UploadAuthVars {
  accountId?: number;
  accountLabel?: string;
  accountManagement?: boolean;
  engine: AuthEngine;
  payload: string;
}

export function createSeedCommandMutation() {
  return createMutation<SeedCommandResponse, ApiError, SeedCommandVars>(() => ({
    mutationFn: ({ engine, accountId }) =>
      api.post<SeedCommandResponse>("/admin/auth/seed-command", { engine, ...(accountId === undefined ? {} : { account_id: accountId }) }),
  }));
}

export function createUploadAuthMutation(qc: QueryClient) {
  return createMutation<UploadAuthResponse, ApiError, UploadAuthVars>(() => ({
    mutationFn: ({ engine, payload, accountId, accountLabel, accountManagement }) =>
      accountManagement
        ? accountId !== undefined
          ? api.post<UploadAuthResponse>(`/admin/accounts/${accountId}/credentials`, { payload })
          : api.post<UploadAuthResponse>("/admin/accounts", { engine, payload, label: accountLabel })
        : api.post<UploadAuthResponse>("/admin/auth/upload", { engine, payload, ...(accountId === undefined ? {} : { account_id: accountId }) }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: hostsKeys.all() });
      void qc.invalidateQueries({ queryKey: ["accounts"] });
    },
  }));
}

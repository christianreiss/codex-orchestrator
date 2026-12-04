/**
 * Provider billing orgs: an OpenAI or Anthropic organisation whose spend is
 * read hourly through the provider's Admin API and compared with a monthly
 * credit budget the operator enters (the API credits of ChatGPT Pro / Business
 * or Claude Max / Team). The provider reports no remaining credit, so
 * `remaining_usd` is budget minus the spend of the current cycle: an estimate
 * over the whole organisation.
 *
 * The admin key is write-only: sent on create or rotate, never returned;
 * records show `admin_key_hint`. Reads need `auth.read_metadata`, writes
 * `keys.manage`. A stored or changed key is read at once, so the answer
 * already carries the verdict.
 */
import { createQuery } from "@tanstack/svelte-query";
import { api } from "./client";

export type BillingProvider = "openai" | "anthropic";
export type BillingVerification = "unverified" | "valid" | "invalid" | "error";

export interface BillingOrg {
  id: number;
  provider: BillingProvider;
  label: string;
  key_configured: boolean;
  admin_key_hint: string | null;
  verification_state: BillingVerification;
  verification_reason: string | null;
  verification_checked_at: string | null;
  budget_usd: number | null;
  cycle_day: number;
  /** The current cycle, ISO; start inclusive, end exclusive. */
  period_start: string;
  period_end: string;
  /** Null until a reading of the current cycle exists. */
  spent_usd: number | null;
  remaining_usd: number | null;
  used_percent: number | null;
  daily: Array<{ date: string; usd: number }>;
  checked_at: string | null;
  next_due_at: string | null;
  error_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface BillingOrgPayload {
  provider?: BillingProvider;
  label?: string;
  /** A new key; null removes the stored one (PATCH only). */
  admin_key?: string | null;
  budget_usd?: number | null;
  cycle_day?: number;
}

/** Stable query key; mirrors the WS invalidation entry in `lib/ws/events.ts`. */
export const providerBillingQueryKey = ["provider-billing"] as const;

export function providerBillingQuery() {
  return createQuery<{ orgs: BillingOrg[] }>({
    queryKey: providerBillingQueryKey,
    queryFn: () => providerBillingApi.list(),
  });
}

export const providerBillingApi = {
  list: () => api.get<{ orgs: BillingOrg[] }>("/admin/provider-billing"),
  create: (payload: BillingOrgPayload) => api.post<BillingOrg>("/admin/provider-billing", payload),
  update: (id: number, payload: BillingOrgPayload) => api.patch<BillingOrg>(`/admin/provider-billing/${id}`, payload),
  /** 429 `rate_limited` within 30 s of the last reading; 409 without a key. */
  refresh: (id: number) => api.post<BillingOrg>(`/admin/provider-billing/${id}/refresh`, {}),
  remove: (id: number) => api.delete<{ id: number; message?: string }>(`/admin/provider-billing/${id}`),
};

export const BILLING_PROVIDER_LABEL: Record<BillingProvider, string> = { openai: "OpenAI", anthropic: "Anthropic" };
export const ADMIN_KEY_PREFIX: Record<BillingProvider, string> = { openai: "sk-admin-", anthropic: "sk-ant-admin" };

const USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
export function formatUsd(value: number | null): string {
  return value === null ? "—" : USD.format(value);
}

/** How far "now" is through the cycle, 0–100. */
export function cycleElapsedPercent(org: Pick<BillingOrg, "period_start" | "period_end">, now = Date.now()): number {
  const start = Date.parse(org.period_start);
  const end = Date.parse(org.period_end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 0;
  return Math.max(0, Math.min(100, ((now - start) / (end - start)) * 100));
}

const REASONS: Record<string, string> = {
  unauthorized: "the provider refused the admin key",
  forbidden: "the key may not read costs",
  rate_limited: "the provider asked to slow down",
  upstream_error: "the provider had an error",
  bad_request: "the provider refused the request",
  timeout: "the provider did not answer in time",
  unreachable: "the provider could not be reached",
  bad_response: "the answer could not be read",
};
export function billingErrorText(reason: string | null): string | null {
  return reason ? (REASONS[reason] ?? reason) : null;
}

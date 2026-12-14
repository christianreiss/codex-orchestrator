/**
 * Admin overview endpoint — primary stats for the dashboard.
 *
 * Wraps `/admin/overview` plus the pending-insecure-approvals probe. All
 * feature-specific types live here so the shared `lib/api/types.ts` stays
 * minimal.
 */
import { api } from "./client";
import { createQuery } from "@tanstack/svelte-query";

export interface OverviewVersions {
  client_version?: string | null;
  wrapper_version?: string | null;
  cdx_version?: string | null;
  cdx_version_available?: string | null;
  cdx_version_checked_at?: string | null;
  /** Upstream release lookup has stopped refreshing; the served target is old. */
  cdx_version_stale?: boolean;
  client_version_checked_at?: string | null;
  grok_version?: string | null;
  kimi_version?: string | null;
  grok_version_available?: string | null;
  kimi_version_available?: string | null;
  grok_version_checked_at?: string | null;
  kimi_version_checked_at?: string | null;
  grok_version_stale?: boolean;
  kimi_version_stale?: boolean;
  claude_version?: string | null;
  claude_version_available?: string | null;
  claude_version_checked_at?: string | null;
  claude_version_stale?: boolean;
  claude_wrapper_version?: string | null;
  claude_client_version_minimum?: string | null;
  [key: string]: unknown;
}

export interface VersionCount {
  version: string;
  count: number;
}

export interface VersionDistribution {
  codex: VersionCount[];
  claude: VersionCount[];
  grok?: VersionCount[];
  kimi?: VersionCount[];
  engine_counts?: EngineInstallCounts;
  install_combinations?: Array<{ engines: string[]; count: number }>;
  install: { both: number; codex_only: number; claude_only: number; neither: number };
}

export interface EngineInstallCounts {
  codex: number;
  claude: number;
  grok?: number;
  kimi?: number;
}

/**
 * Per-engine reported-install counts. Current servers send `engine_counts`;
 * the legacy `install` buckets predate Grok and only cover Codex and Claude,
 * where a dual-engine host intentionally contributes to both.
 */
export function engineInstallCounts(
  distribution: VersionDistribution | null | undefined,
): EngineInstallCounts | null {
  if (distribution?.engine_counts) return distribution.engine_counts;
  const install = distribution?.install;
  if (!install) return null;

  return {
    codex: install.both + install.codex_only,
    claude: install.both + install.claude_only,
  };
}

export interface OverviewResponse {
  totals: { hosts: number };
  latest_log_at?: string | null;
  last_refresh?: string | null;
  avg_refresh_age_days?: number | null;
  version_distribution?: VersionDistribution | null;
  versions: OverviewVersions;
  chatgpt_usage?: unknown;
  chatgpt_usage_summary?: unknown;
  chatgpt_cached?: boolean;
  insecure_approval_enabled?: boolean;
  auto_update_enabled?: boolean;
  inactivity_window_days?: number;
  [key: string]: unknown;
}

export interface InsecureApprovalRequest {
  id: number;
  host_id: number;
  fqdn: string;
  request_ip?: string | null;
  requested_at?: string | null;
  updated_at?: string | null;
  status: string;
  /** When the server auto-denies it if nobody answers. */
  expires_at?: string | null;
  /** True while the host polls for the answer: someone is waiting. */
  live?: boolean;
}

export interface InsecureApprovalsPending {
  requests: InsecureApprovalRequest[];
  /** How many requests wait on the operator (the server's `isActionableRequest`; hosts/access-requests.ts). */
  needs_operator?: number;
}

export const overviewKeys = {
  root: ["overview"] as const,
  insecure: ["overview", "insecure-approvals"] as const,
};

export function overviewQuery() {
  return createQuery<OverviewResponse>(() => ({
    queryKey: overviewKeys.root,
    queryFn: () => api.get<OverviewResponse>("/admin/overview"),
  }));
}

export function insecureApprovalsPendingQuery() {
  return createQuery<InsecureApprovalsPending>(() => ({
    queryKey: overviewKeys.insecure,
    queryFn: () => api.get<InsecureApprovalsPending>("/admin/insecure-approvals/pending"),
    retry: 0,
  }));
}

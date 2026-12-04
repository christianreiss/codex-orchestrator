import { createQuery } from "@tanstack/svelte-query";
import { api } from "./client";
import { reactiveOptions } from "$lib/components/projects/reactive-options.svelte";

/** How an open stop can be resumed now (`GET /admin/quota-stops`). */
export interface QuotaStopResume {
  /** continue: one continuation into the live session; resume: the resident daemon resumes it; manual: run `command` on the host. */
  mode: "continue" | "resume" | "manual";
  reason: "target_unavailable" | "native_session_changed" | "live_session_engine" | "receiver_unavailable" | "host_not_persistent" | string | null;
  command: string;
}

/** A session stopped at a provider usage limit. */
export interface QuotaStop {
  id: string;
  state: "open" | "recovering" | "resumed" | "dismissed" | "superseded" | "expired";
  version: number;
  engine: string;
  host: { id: number; fqdn: string | null };
  agent: { address: string; launch_name: string | null };
  session_id: string;
  native_session_id: string;
  username: string | null;
  cwd: string | null;
  account: { id: number; label: string | null } | null;
  window: "short" | "long" | null;
  reset_at: string | null;
  proof: "quota_limit" | "reading";
  stopped_at: string;
  watchdog_id: string | null;
  schedule_id: string | null;
  resume_mode: "continue" | "resume" | null;
  resolved_at: string | null;
  resolved_by: string | null;
  last_error: string | null;
  resume: QuotaStopResume | null;
}

export interface QuotaStopsResponse {
  stops: QuotaStop[];
  open_count: number;
  /** Open stops a resume from here can continue (Needs you); older servers send none. */
  actionable_count?: number;
  recovering_count: number;
  server_time: string;
}

export const quotaStopsKeys = { all: () => ["quota-stops"] as const };
export const quotaStopsApi = {
  list: () => api.get<QuotaStopsResponse>("/admin/quota-stops"),
  resume: (id: string, input: { expected_version: number; client_request_id: string }) =>
    api.post<{ stop: QuotaStop; switch_requested: boolean }>(`/admin/quota-stops/${id}/resume`, input),
  dismiss: (id: string, input: { expected_version?: number }) => api.post<{ stop: QuotaStop }>(`/admin/quota-stops/${id}/dismiss`, input),
};
/** Call inside a component: `enabled` is re-read as the operator's capabilities load. */
export function quotaStopsQuery(enabled: () => boolean = () => true) {
  return createQuery(reactiveOptions(() => ({ queryKey: quotaStopsKeys.all(), queryFn: quotaStopsApi.list, enabled: enabled() })));
}

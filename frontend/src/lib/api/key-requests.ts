/** App keys agents ask for: `GET /admin/api-key-requests` and its two answers. */
import { createQuery } from "@tanstack/svelte-query";
import { api } from "./client";
import type { ApiSurfaceId, CreateApiKeyPayload } from "./types";

export interface ApiKeyRequest {
  id: string;
  api: ApiSurfaceId;
  name: string;
  /** The agent's own words. */
  purpose: string;
  secret_slug: string;
  expires_at: string | null;
  /** The key this request exchanges; null asks for a further key. A null prefix: revoked since. */
  replaces: { key_prefix: string | null; last_used_at: string | null } | null;
  agent_name: string | null;
  host_id: number;
  fqdn: string | null;
  created_at: string;
  /** Unanswered until then, the request expires. */
  answer_by: string;
}
export interface ApiKeyRequestAnswer {
  id: string;
  status: "approved" | "denied";
  key_id: number | null;
  secret_slug: string;
}

/** Mirrors the WS invalidation entry in `lib/ws/events.ts`. */
export const keyRequestsQueryKey = ["key-requests"] as const;

export const keyRequestsApi = {
  list: () => api.get<{ requests: ApiKeyRequest[] }>("/admin/api-key-requests"),
  /** An exchange takes `expires_at` only. */
  approve: (id: string, payload: CreateApiKeyPayload | Pick<CreateApiKeyPayload, "expires_at">) => api.post<ApiKeyRequestAnswer>(`/admin/api-key-requests/${id}/approve`, payload),
  deny: (id: string, reason: string | null) => api.post<ApiKeyRequestAnswer>(`/admin/api-key-requests/${id}/deny`, { reason }),
};

export const keyRequestsQuery = (enabled: () => boolean = () => true) =>
  createQuery<{ requests: ApiKeyRequest[] }>(() => ({ queryKey: keyRequestsQueryKey, queryFn: keyRequestsApi.list, enabled: enabled() }));

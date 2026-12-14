/**
 * svelte-query builders for the Logs feature.
 */
import type { CreateQueryOptions } from "@tanstack/svelte-query";
import { api } from "./client";
import type {
  AdminAuditLogRow,
  HostFqdnSummary,
} from "./types";

function buildQuery(params: Record<string, string | number | null | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, raw] of Object.entries(params)) {
    if (raw === null || raw === undefined) continue;
    const value = String(raw).trim();
    if (value === "") continue;
    search.set(key, value);
  }
  const s = search.toString();
  return s ? `?${s}` : "";
}

/** One page of the audit trail, as the server matched it against the whole log. */
export interface ChangesPage {
  rows: AdminAuditLogRow[];
  /** Rows matching the filters, across the whole log. */
  total: number;
  /** Action groups under every filter except the action itself. */
  actionGroups: Array<{ value: string; count: number }>;
  /** Timestamp of the oldest entry the log still holds. */
  oldestAt: string | null;
}

export interface ChangesFilter {
  q: string;
  host: string;
  window: string;
  prefix: string;
  page: number;
  pageSize: number;
}

/**
 * Query builder for the admin audit-trail log feed. The server filters and
 * pages, so a window or a search covers the whole log.
 * Endpoint: `GET /admin/logs?limit=&offset=&q=&host=&window=&prefix=`
 */
export function changesQuery(filter: ChangesFilter): CreateQueryOptions<ChangesPage, Error> {
  const qs = buildQuery({
    limit: filter.pageSize,
    offset: Math.max(0, filter.page - 1) * filter.pageSize,
    q: filter.q,
    host: filter.host === "all" ? "" : filter.host,
    window: filter.window === "all" ? "" : filter.window,
    prefix: filter.prefix,
  });
  return {
    queryKey: ["logs", "events", qs],
    queryFn: async () => {
      const data = await api.get<{
        logs?: AdminAuditLogRow[];
        total?: number;
        action_groups?: Array<{ value: string; count: number }>;
        oldest_at?: string | null;
      }>(`/admin/logs${qs}`);
      const rows = Array.isArray(data?.logs) ? data.logs : [];
      return {
        rows,
        total: typeof data?.total === "number" ? data.total : rows.length,
        actionGroups: Array.isArray(data?.action_groups) ? data.action_groups : [],
        oldestAt: data?.oldest_at ?? null,
      };
    },
  };
}

/**
 * Query builder for the host → FQDN map used by the events view filter.
 * Endpoint: `GET /admin/hosts`
 *
 * The full hosts payload is heavy; we only need id + fqdn here.
 */
export function hostsForLogsQuery(): CreateQueryOptions<HostFqdnSummary[], Error> {
  return {
    queryKey: ["logs", "hosts-map"],
    queryFn: async () => {
      const data = await api.get<unknown>("/admin/hosts");
      const rows = extractHostsArray(data);
      return rows.map((row) => ({
        id: (row.id as number | string) ?? 0,
        fqdn: (row.fqdn as string | null) ?? (row.hostname as string | null) ?? null,
        hostname: (row.hostname as string | null) ?? null,
        display_name: (row.display_name as string | null) ?? null,
      }));
    },
    staleTime: 60_000,
  };
}

/** Tolerates either a bare array or `{ hosts: [...] }` envelope. */
function extractHostsArray(data: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(data)) return data as Array<Record<string, unknown>>;
  if (data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    if (Array.isArray(obj.hosts)) return obj.hosts as Array<Record<string, unknown>>;
    if (Array.isArray(obj.items)) return obj.items as Array<Record<string, unknown>>;
  }
  return [];
}

/** Map of host id → display string (FQDN > hostname > "Host #id"). */
export function buildHostLabelMap(rows: HostFqdnSummary[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const row of rows) {
    if (row.id === undefined || row.id === null) continue;
    const id = String(row.id);
    const label = row.fqdn || row.hostname || row.display_name || `Host #${id}`;
    map.set(id, label);
  }
  return map;
}

/**
 * Pure helpers behind the Activity feed: time windows, payload shaping and paging. Filtering runs on the server.
 * No Svelte, no network, so they are unit-testable.
 */
import type { AdminAuditLogRow } from "#lib/api/types.ts";

export const PAGE_SIZE = 50;

export const TIME_WINDOWS = [
  { value: "all", label: "All time", ms: 0 },
  { value: "5m", label: "Last 5 minutes", ms: 5 * 60_000 },
  { value: "1h", label: "Last hour", ms: 60 * 60_000 },
  { value: "24h", label: "Last 24 hours", ms: 24 * 60 * 60_000 },
  { value: "7d", label: "Last 7 days", ms: 7 * 24 * 60 * 60_000 },
] as const;

export type TimeWindow = (typeof TIME_WINDOWS)[number]["value"];
export function parseWindow(value: string | null): TimeWindow {
  return TIME_WINDOWS.find((w) => w.value === value)?.value ?? "all";
}

/** `all`, `system`, or a numeric host id; anything else falls back to `all`. */
export function parseHost(value: string | null): string {
  if (value === "all" || value === "system") return value;
  return value !== null && /^\d+$/.test(value) ? value : "all";
}

export function parseMaybe(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** Compact one-line JSON for a details column. */
export function detailsToString(details: unknown): string {
  if (details === null || details === undefined) return "";
  const parsed = parseMaybe(details);
  if (typeof parsed === "string") return parsed;
  try {
    return JSON.stringify(parsed);
  } catch {
    return String(parsed);
  }
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Full payload of a change row, for the copy button and the expanded view. */
export function changePayload(row: AdminAuditLogRow): Record<string, unknown> {
  return {
    id: row.id,
    host_id: row.host_id,
    action: row.action,
    details: parseMaybe(row.details),
    created_at: row.created_at ?? null,
  };
}

export function pageCountFor(total: number, size = PAGE_SIZE): number {
  return Math.max(1, Math.ceil(total / size));
}

export function paginate<T>(items: T[], page: number, size = PAGE_SIZE): T[] {
  const current = Math.min(Math.max(1, page), pageCountFor(items.length, size));
  return items.slice((current - 1) * size, current * size);
}

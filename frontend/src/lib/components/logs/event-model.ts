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

/** Full payload of a change row, for the copy button and the raw view. */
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

export interface Day<T> { id: string; label: string; rows: T[] }

/** Rows, newest first, under the local calendar day they happened on: Today, Yesterday, then the date (with its year once it is another one). */
export function byDay<T extends { created_at?: string | null }>(rows: readonly T[], now = new Date(), locale?: string): Day<T>[] {
  const id = (date: Date) => `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
  const today = id(now);
  const yesterday = id(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
  const days: Day<T>[] = [];
  for (const row of rows) {
    const date = row.created_at ? new Date(row.created_at) : null;
    const key = date && !Number.isNaN(date.getTime()) ? id(date) : "unknown";
    if (days.at(-1)?.id !== key) {
      const label = key === "unknown" ? "Unknown time" : key === today ? "Today" : key === yesterday ? "Yesterday"
        : date!.toLocaleDateString(locale, { weekday: "long", day: "numeric", month: "long", ...(date!.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
      days.push({ id: key, label, rows: [] });
    }
    days.at(-1)!.rows.push(row);
  }
  return days;
}

/** How many entries arrived since `shown` was read, under the same filters. */
export function arrivals(shown: { rows: readonly AdminAuditLogRow[]; total: number }, fresh: { rows: readonly AdminAuditLogRow[]; total: number }, page: number): number {
  const known = new Set(shown.rows.map((row) => String(row.id)));
  const first = fresh.rows.findIndex((row) => known.has(String(row.id)));
  // On the first page the unknown rows on top are the new ones; further back only the total tells.
  return Math.max(0, fresh.total - shown.total, page === 1 ? (first === -1 ? fresh.rows.length : first) : 0);
}

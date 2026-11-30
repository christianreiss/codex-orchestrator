/**
 * Local unread for direct conversations (PLAN §6 decision 6): per browser and
 * operator, the newest agent reply seen per session, kept in localStorage.
 * The server has no per-operator unread for direct chats yet; the agent's
 * newest message time (`preview.created_at`) is the only signal, so a row
 * shows "new" (a dot), not a count. A session seen for the first time counts
 * as read, so opening the console never floods the list.
 */
import type { AgentSessionRow } from "../api/agentSessions";

export type SeenMap = Record<string, number>;
type Storage = Pick<globalThis.Storage, "getItem" | "setItem">;

const KEY = "agents-unread-v1";
/** Entries kept at most; the oldest are dropped first. */
const LIMIT = 500;

export const seenKey = (actor: string | number | null | undefined) => `${KEY}:${actor ?? "anonymous"}`;

/** The newest agent reply of a row, in ms; null when the server reports none. */
export function replyAt(row: Pick<AgentSessionRow, "preview">): number | null {
  const at = row.preview?.created_at ? Date.parse(row.preview.created_at) : NaN;
  return Number.isFinite(at) ? at : null;
}

export function readSeen(storage: Storage | null | undefined, key: string): SeenMap {
  try {
    const value = JSON.parse(storage?.getItem(key) ?? "null");
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1])));
  } catch { return {}; }
}

export function writeSeen(storage: Storage | null | undefined, key: string, seen: SeenMap): void {
  const entries = Object.entries(seen).sort((a, b) => b[1] - a[1]).slice(0, LIMIT);
  try { storage?.setItem(key, JSON.stringify(Object.fromEntries(entries))); } catch { /* Storage is optional. */ }
}

/** Rows not seen before become read at their current reply; null when nothing changed. */
export function baseline(seen: SeenMap, rows: readonly Pick<AgentSessionRow, "id" | "preview">[]): SeenMap | null {
  const added = rows.filter((row) => !(row.id in seen)).map((row) => [row.id, replyAt(row) ?? 0] as const);
  return added.length ? { ...seen, ...Object.fromEntries(added) } : null;
}

/** 1 for every row with a reply newer than the one last seen. */
export function unreadAgents(seen: SeenMap, rows: readonly Pick<AgentSessionRow, "id" | "preview">[]): Record<string, number> {
  const unread: Record<string, number> = {};
  for (const row of rows) {
    const at = replyAt(row);
    if (at !== null && row.id in seen && at > seen[row.id]) unread[row.id] = 1;
  }
  return unread;
}

/** Mark the row's newest reply as seen; null when it already was. */
export function markSeen(seen: SeenMap, row: Pick<AgentSessionRow, "id" | "preview">): SeenMap | null {
  const at = replyAt(row);
  if (at === null || (seen[row.id] ?? -Infinity) >= at) return null;
  return { ...seen, [row.id]: at };
}

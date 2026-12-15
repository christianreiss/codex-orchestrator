/**
 * The Agents list's kind filter (AGT-1): All · Agents · Groups · Projects · Server, kept in the URL
 * as `kind=` (absent means All). One list, filtered; never tabs. Pure rules, so the list, the
 * workspace and the tests say the same thing.
 */
import type { RoomListFilter } from "#lib/api/roomChats.ts";

export type KindFilter = "all" | "agents" | "groups" | "projects" | "server";

export const KIND_OPTIONS: readonly { value: KindFilter; label: string; hint: string }[] = [
  { value: "all", label: "All", hint: "Agents, groups and projects" },
  { value: "agents", label: "Agents", hint: "Direct conversations with single agents" },
  { value: "groups", label: "Groups", hint: "Agent groups, including the announcement group All" },
  { value: "projects", label: "Projects", hint: "Project and host rooms, conferences and shared rooms" },
  { value: "server", label: "Server", hint: "Messages the server sent to agents, read only" },
];

/** The URL value; anything unknown reads as All. */
export function parseKind(value: string | null | undefined): KindFilter {
  return KIND_OPTIONS.some((option) => option.value === value) ? (value as KindFilter) : "all";
}

/** The server's room filter for a kind; undefined for All and for kinds that list no rooms. */
export function roomFilterOf(kind: KindFilter): RoomListFilter | undefined {
  return kind === "groups" || kind === "projects" ? kind : undefined;
}

/** Whether a kind lists agent conversations. */
export const showsAgents = (kind: KindFilter): boolean => kind === "all" || kind === "agents";
/** Whether a kind lists rooms. */
export const showsRooms = (kind: KindFilter): boolean => kind === "all" || kind === "groups" || kind === "projects";

/**
 * Text helpers of the Agents list rows. Display only: what a row says is
 * decided by the inbox model (agents/inbox.ts) and the shared vocabulary.
 */
import type { AgentSessionRow } from "#lib/api/agentSessions.ts";
import type { ChatRoom } from "#lib/api/roomChats.ts";
import { isLiveRoomStatus, roomCountsText } from "#lib/agents/room-delivery.ts";

/** The list filter: Current (online now) or Recent (URL `list=recent`). */
export type ListFilter = "current" | "recent";
/** The Agents list tabs (AGT-1): Needs you, Agents, Rooms; `tab=` in the URL. */
export type AgentTab = "needs" | "agents" | "rooms";
export const AGENT_TABS: readonly AgentTab[] = ["needs", "agents", "rooms"];

/** "45s", "2m 10s", "1h 5m": the running time of a turn. */
export function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** The first label of a host name: `build-02` for `build-02.example.org`. */
export function hostShort(host: string | null | undefined): string {
  if (!host) return "";
  return /^[\d.]+$/.test(host) || host.includes(":") ? host : host.split(".")[0];
}

/** What the agent said or works on last; never the open question (the row says that itself). */
export function lastMessage(row: AgentSessionRow): string {
  return row.preview?.summary || row.task_title || row.work.task?.split("\n")[0] || "";
}

/** The last room event as "Author: snippet", or only the author when the snippet is withheld. */
export function roomLastEvent(room: ChatRoom): string {
  const event = room.last_event;
  if (!event) return "";
  return event.snippet ? `${event.author_name}: ${event.snippet}` : event.author_name;
}

/** "3 of 4 online · 1 working" for an open room; its lifecycle word otherwise. */
export function roomSummary(room: ChatRoom, online: number, members: number, working: number): string {
  if (!isLiveRoomStatus(room.status)) return { adjourned: "Ended", closed: "Closed" }[room.status] ?? room.status;
  return roomCountsText({ online, total: members, working });
}

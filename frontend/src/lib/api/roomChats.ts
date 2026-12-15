import { api } from "./client";
import type { UploadItem } from "#lib/portal/chat-files.ts";
import type { ReactionSummary } from "#lib/portal/room-annotations.ts";
export interface RoomMember {
  id: string;
  name: string;
  engine: string;
  session_id: string | null;
  reachable: boolean;
  chat_capable?: boolean;
  role: string;
}
export interface ChatRoom {
  id: string;
  kind: "group" | "conference" | "host" | "project";
  /** The built-in announcement group `group:all`: every agent is a member, only the operator posts. */
  builtin?: "all";
  title: string;
  description: string;
  status: string;
  created_at: string;
  members: RoomMember[];
  workflow_run_id?: string;
  workflow_report_url?: string;
  workflow_managed?: boolean;
  owner_admin_id?: number | null;
  deadline_at?: string;
  unread?: number;
  last_activity_at?: string;
  /** `view=live|history`: non-operator members, how many are online, how many work right now. */
  member_count?: number;
  online_count?: number;
  working_count?: number;
  /** `view=live|history`: the newest canonical room event; `snippet` only with `agent_messaging.reveal_content`. */
  last_event?: { id: string; at: string; author_name: string; kind: string; snippet?: string } | null;
}
export interface RoomEvent {
  id: string;
  created_at: string;
  actor: string;
  name: string;
  content: string;
  kind: string;
  attachments: string[];
  reply_to?: string;
  /** `raw_status` and its times on operator reads only: the bus message status unchanged (null without a message). */
  deliveries?: { address_id: string; status: string; raw_status?: string | null; accepted_at?: string | null; updated_at?: string | null }[];
  /** Canonical room events only; absent on older servers. */
  reactions?: ReactionSummary[];
}
export interface RoomHistory {
  room: ChatRoom;
  events: RoomEvent[];
  next_before: string | null;
  /** Pinned event ids, newest pin first; absent on older servers. */
  pinned?: string[];
}
export interface RoomSend {
  room_id: string;
  client_request_id: string;
  content: string;
  attachments: string[];
  reply_to?: string;
  recipients: string[];
  ask_all: boolean;
  /** Only ever `immediate`; omitted means after the current turn (the server default). */
  delivery_timing?: "immediate";
}
export interface RoomDraft {
  text: string;
  uploads: UploadItem[];
  recipients: string[];
  audience?: "everyone" | "selected" | "note";
  /** "Deliver during the current turn"; kept for the room across sends. */
  immediate?: boolean;
  replyTo?: string;
  pending?: RoomSend;
  scrollTop?: number;
  manageRequest?: Record<string, unknown> | null;
}
/** Whether a draft's send asks someone during the current turn; a post without requested replies asks nobody. */
export const roomSendImmediate = (draft: Pick<RoomDraft, "immediate" | "audience">): boolean =>
  !!draft.immediate && draft.audience !== "note";
export const emptyRoomDraft = (): RoomDraft => ({
  text: "",
  uploads: [],
  recipients: [],
  audience: "everyone",
});
export const roomKeys = ["agent-messaging", "chats"] as const;
export const roomRoot = "/admin/agent-messaging/chats";
export interface RoomPage {
  enabled: boolean;
  rooms: ChatRoom[];
  has_more: boolean;
  next_offset: number | null;
}
/**
 * Room list views. The Agents list reads `live` (Current: rooms with an online
 * member, decided by the server) and `history` (Recent); both carry the room
 * counters. `active` is the default other surfaces and agent bridges use.
 */
export type RoomListView = 'live' | 'history' | 'active' | 'all';
/** The console's kind filter, applied by the server before paging (`kind-filter.ts`). */
export type RoomListFilter = 'groups' | 'projects';
export const roomOptions = (enabled = true, view: RoomListView = 'active', filter?: RoomListFilter) => ({
  queryKey: filter ? [...roomKeys, view, filter] : [...roomKeys, view],
  initialPageParam: 0,
  queryFn: ({
    signal,
    pageParam,
  }: {
    signal: AbortSignal;
    pageParam: number;
  }) => api.get<RoomPage>(`${roomRoot}?offset=${pageParam}&view=${view}${filter ? `&filter=${filter}` : ''}`, { signal }),
  getNextPageParam: (last: RoomPage) => last.next_offset ?? undefined,
  enabled,

});
export const roomHistoryOptions = (id: string, enabled: boolean) => ({
  queryKey: [...roomKeys, id, "history"],
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api.post<RoomHistory>(`${roomRoot}/read`, { room_id: id }, { signal }),
  enabled,

});
export function matchingRooms(
  rooms: ChatRoom[],
  search: string,
  engine: string,
) {
  const q = search.trim().toLowerCase();
  return rooms.filter(
    (r) =>
      (!q ||
        `${r.title} ${r.description} ${r.members.map((m) => m.name).join(" ")}`
          .toLowerCase()
          .includes(q)) &&
      (engine === "all" || r.members.some((m) => m.engine === engine)),
  );
}

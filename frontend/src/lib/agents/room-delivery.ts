/**
 * Pure room rules for the agents console, ported from the Android domain
 * (`domain/RoomDelivery.kt` on main and the room part of `ConversationRules.kt`
 * on AN2): who is online, who is working, how far an ask got, and whether
 * anybody the composer addresses is online.
 *
 * Self-contained on purpose (local types, English labels): WA1a owns the shared
 * vocabulary and types in this folder, and WA8 dedupes. No `$lib` or Svelte
 * imports, so `node --test` can load it directly.
 */

/** The parts of a room roster member these rules read (`/admin/agent-messaging/chats/read`). */
export interface RoomMemberLike {
  id: string;
  name?: string | null;
  engine: string;
  session_id: string | null;
  reachable: boolean;
  chat_capable?: boolean;
}

/** One recipient row of a room event; `raw_status` and its times come from the operator read. */
export interface RoomReceipt {
  address_id: string;
  status: string;
  raw_status?: string | null;
  accepted_at?: string | null;
  updated_at?: string | null;
}

export interface RoomEventLike {
  id: string;
  actor: string;
  reply_to?: string;
  deliveries?: RoomReceipt[];
}

/** The parts of an `/admin/agent-sessions` row these rules read. */
export interface RoomAgentLike {
  id: string;
  presence?: string;
  liveness?: string | null;
  read_only?: boolean;
  activity?: { state?: string | null } | null;
}

/** Server room counters (`view=live|history` directory rows); absent means unknown. */
export interface RoomCountFields {
  status?: string;
  members: RoomMemberLike[];
  member_count?: number;
  online_count?: number;
  working_count?: number;
}

/** The operator's own server address is never a room participant. */
export const isRoomParticipant = (member: { engine: string }) => member.engine !== "server";

/** A member's display name; null (the UI says "Unnamed agent") when the server sent none, never "null". */
export function roomPersonName(member: { name?: string | null }): string | null {
  const name = member.name?.trim();
  return name && name !== "null" ? name : null;
}

/**
 * Whether a room event is this operator's own message. With the signed-in
 * [selfActor] (`admin:<id>`) only that exact actor is; without it every
 * `admin:` actor counts.
 */
export function isOwnRoomActor(actor: string | null | undefined, selfActor: string | null | undefined): boolean {
  if (!actor) return false;
  return selfActor ? actor === selfActor : actor.startsWith("admin:");
}

/** The member id a room actor (`agent:<address id>`) speaks for. */
export function roomActorMember(actor: string | null | undefined): string | null {
  return actor?.startsWith("agent:") ? actor.slice("agent:".length) : null;
}

// ---- Working members ----

/** The server's working rule (`room_activity`, `working_count`): the session's activity is `working`. */
export const isWorkingAgent = (agent: RoomAgentLike) => agent.activity?.state === "working";

/**
 * Member ids whose agent is working, from the agent snapshot. Null when the
 * snapshot is unknown (not loaded, failed, or no permission): callers then say
 * nothing about working instead of claiming zero.
 */
export function roomWorkingMembers(
  members: readonly RoomMemberLike[],
  agents: readonly RoomAgentLike[] | null | undefined,
): Set<string> | null {
  if (!agents) return null;
  const working = new Set(agents.filter(isWorkingAgent).map((a) => a.id));
  return new Set(
    members.filter((m) => isRoomParticipant(m) && m.session_id && working.has(m.session_id)).map((m) => m.id),
  );
}

// ---- Header counts ----

/** Rooms in these states take messages; any other status shows its word instead of live counts. */
const LIVE_ROOM_STATUSES = new Set(["open", "adjourning"]);
export const isLiveRoomStatus = (status: string | undefined) => !status || LIVE_ROOM_STATUSES.has(status);

export interface RoomCounts {
  online: number;
  total: number;
  /** Null when unknown. */
  working: number | null;
}

/**
 * "3 of 4 online · 1 working". Server counters where the room carries them,
 * else the roster by the server's own rule (non-operator members, `reachable`).
 * Working: the live set from the agent snapshot, else the server's
 * `working_count`, else unknown.
 */
export function roomCounts(room: RoomCountFields, liveWorking: ReadonlySet<string> | null): RoomCounts {
  const participants = room.members.filter(isRoomParticipant);
  return {
    online: room.online_count ?? participants.filter((m) => m.reachable).length,
    total: room.member_count ?? participants.length,
    working: liveWorking ? liveWorking.size : (room.working_count ?? null),
  };
}

export function roomCountsText(counts: RoomCounts): string {
  const online = `${counts.online} of ${counts.total} online`;
  return counts.working ? `${online} · ${counts.working} working` : online;
}

/**
 * The newest directory row of room [id] in cached query data (`view=live|history`
 * infinite pages), for its server counters. Anything else in the cache is ignored.
 */
export function listedRoomRow(cached: readonly unknown[], id: string): Partial<RoomCountFields> | null {
  for (const data of cached) {
    const pages = (data as { pages?: unknown } | null | undefined)?.pages;
    if (!Array.isArray(pages)) continue;
    for (const page of pages) {
      const rooms = (page as { rooms?: unknown } | null | undefined)?.rooms;
      if (!Array.isArray(rooms)) continue;
      const row = rooms.find((r) => (r as { id?: unknown } | null)?.id === id);
      if (row) return row as Partial<RoomCountFields>;
    }
  }
  return null;
}

// ---- Member presence (members sheet) ----

export type RoomMemberState = "working" | "listening" | "ready" | "online" | "offline" | "update_required";

export const ROOM_MEMBER_LABELS: Record<RoomMemberState, string> = {
  working: "Working",
  listening: "Listening",
  ready: "Ready",
  online: "Online",
  offline: "Offline",
  update_required: "Update cxx to answer",
};

/**
 * One member's word. Working comes first (the same set as the counts); an
 * unreachable member is offline; a reachable member whose agent the snapshot
 * does not list, or a snapshot without liveness, is "Online" so the sheet never
 * contradicts the header's online count.
 */
export function roomMemberState(
  member: RoomMemberLike,
  agents: readonly RoomAgentLike[] | null | undefined,
  working: ReadonlySet<string> | null,
): RoomMemberState {
  if (working?.has(member.id)) return "working";
  if (!member.reachable) return "offline";
  if (member.chat_capable === false) return "update_required";
  const agent = member.session_id ? agents?.find((a) => a.id === member.session_id) : undefined;
  if (!agent) return "online";
  if (agent.liveness && agent.liveness !== "live") return "offline";
  if (agent.read_only) return "offline";
  if (agent.presence === "working") return "working";
  if (agent.presence === "listening") return "listening";
  if (agent.presence === "idle") return "ready";
  return "online";
}

// ---- Delivery per recipient (room_recipient vocabulary) ----

export type RoomRecipientState =
  | "not_reached"
  | "queued"
  | "delivering"
  | "delivered"
  | "working"
  | "answered"
  | "no_answer"
  | "expired"
  | "failed";

export const ROOM_RECIPIENT_LABELS: Record<RoomRecipientState, string> = {
  not_reached: "Not reached (offline)",
  queued: "Queued",
  delivering: "Delivering…",
  delivered: "Delivered",
  working: "Working",
  answered: "Answered",
  no_answer: "No answer",
  expired: "Expired",
  failed: "Failed",
};

/** Reasons the server writes instead of a bus status when no message was sent. */
const NOT_REACHED = new Set(["unreachable", "wrapper_update_required", "undeliverable"]);

/**
 * One recipient: an answer (a reply event from that member) wins; then the
 * aggregated [status] for "not reached"; then the bus [raw] status. Without a
 * `raw_status` the aggregated status (the bus status when there is no reason)
 * stands in for it. A status the rules do not know reads as queued, as on Android.
 */
export function roomRecipientState(
  status: string | null | undefined,
  raw: string | null | undefined,
  answered: boolean,
  working: boolean,
): RoomRecipientState {
  if (answered) return "answered";
  if (status && NOT_REACHED.has(status)) return "not_reached";
  switch (raw ?? status) {
    case "queued":
    case "batched":
    case "reboot_hold":
      return "queued";
    case "leased":
      return "delivering";
    case "accepted":
      return working ? "working" : "delivered";
    case "completed":
      return "no_answer";
    case "expired":
      return "expired";
    case "dead":
    case "canceled":
    case "ambiguous":
    case "failed":
      return "failed";
    default:
      return "queued";
  }
}

export interface RoomRecipient {
  address_id: string;
  name: string | null;
  state: RoomRecipientState;
}

/** One own room ask; [recipients] in delivery order. */
export interface RoomAsk {
  recipients: RoomRecipient[];
  asked: number;
  answered: number;
  working: number;
  notReached: number;
  /** Expired, failed, or done without an answer. */
  unanswered: number;
}

/**
 * The ask of a room [event]: per delivery row its state, with answers from reply
 * events in [events] and [working] member ids. Null when it asked nobody (a note).
 */
export function roomAsk(
  event: RoomEventLike,
  events: readonly RoomEventLike[],
  members: readonly RoomMemberLike[],
  working: ReadonlySet<string> | null,
): RoomAsk | null {
  const rows = (event.deliveries ?? []).filter((d) => d.address_id);
  if (!rows.length) return null;
  const answeredBy = new Set(
    events.filter((e) => e.reply_to === event.id).map((e) => roomActorMember(e.actor)).filter((m): m is string => !!m),
  );
  const names = new Map(members.map((m) => [m.id, roomPersonName(m)]));
  const recipients = rows.map((row) => ({
    address_id: row.address_id,
    name: names.get(row.address_id) ?? null,
    state: roomRecipientState(row.status, row.raw_status, answeredBy.has(row.address_id), !!working?.has(row.address_id)),
  }));
  const count = (...states: RoomRecipientState[]) => recipients.filter((r) => states.includes(r.state)).length;
  return {
    recipients,
    asked: recipients.length,
    answered: count("answered"),
    working: count("working"),
    notReached: count("not_reached"),
    unanswered: count("expired", "failed", "no_answer"),
  };
}

/** "2 of 3 answered · 1 working · 1 not reached · 1 without answer"; zero parts are left out. */
export function roomAskText(ask: RoomAsk): string {
  const parts = [`${ask.answered} of ${ask.asked} answered`];
  if (ask.working) parts.push(`${ask.working} working`);
  if (ask.notReached) parts.push(`${ask.notReached} not reached`);
  if (ask.unanswered) parts.push(`${ask.unanswered} without answer`);
  return parts.join(" · ");
}

// ---- Composer ----

export type RoomAudience = "everyone" | "selected" | "note";

export const NOBODY_ADDRESSED_ONLINE = "Nobody you ask is online right now";

/**
 * True when the composer asks someone but nobody it asks can answer now. A note
 * asks nobody and never warns; an unknown `chat_capable` counts as capable.
 */
export function nobodyAddressedOnline(
  audience: RoomAudience | undefined,
  recipients: readonly string[],
  members: readonly RoomMemberLike[],
): boolean {
  const canAnswer = (m: RoomMemberLike) => m.reachable && m.chat_capable !== false;
  const agents = members.filter(isRoomParticipant);
  switch (audience ?? "everyone") {
    case "note":
      return false;
    case "selected":
      return recipients.length > 0 && !agents.filter((m) => recipients.includes(m.id)).some(canAnswer);
    default:
      return !agents.some(canAnswer);
  }
}

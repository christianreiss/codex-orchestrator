/**
 * The Agents list: who needs the operator, who is working, who is ready, and
 * what was recent (port of Android domain/InboxBuilder.kt, PLAN §1.1 and §4 WA1a).
 * Pure; the list component renders it.
 *
 * Needs you is the server's S5 `needs_operator`, never re-derived from
 * prompts, notices or attention, and its membership is the one listing rule the
 * Overview, Chatty and the rail badge count with (`needsOperatorListed`: the
 * row's server `liveness`). The client's daemon join only words the row and
 * places the others: listed agents (live, or a sleeping daemon conversation)
 * and live rooms are in Current. An agent with an open question that the
 * server does not list is not in Needs you (the server refuses
 * `agent_offline`); it leads Recent with the muted "Open question" marker
 * (PLAN §6 decision 4, audit AGENTS-05 and AGENTS-11).
 *
 * A send of this browser that the server refused ("Not sent") or never
 * confirmed ("Not confirmed") is a line on the agent's own row, wherever the
 * row is, and never a Needs-you item or count (audit AGENTS-07).
 *
 * Host access requests, account sign-ins and uncertain starts stay out (PLAN §6
 * decision 2): the Overview, the top bar and the Start sheet own them.
 */
import type { AgentSessionRow } from "../api/agentSessions";
import type { DaemonHost } from "../api/hostDaemons";
import type { ChatRoom } from "../api/roomChats";
import { daemonLink, type DaemonLink } from "./daemon";
import { agentState, canAnswer, isQueueable, liveness, workingSince } from "./liveness";
import type { AgentState, NeedsKind, NeedsOperator, NeedsYouKind } from "./types";

/** One answer the row offers inline (≤ 3 choices). */
export interface InlineChoice { label: string; value: string }

/** A question, blocker, notice or attention of a listed agent. */
export interface AgentNeed {
  type: "agent";
  key: string;
  kind: NeedsYouKind;
  agent: AgentSessionRow;
  daemon: DaemonLink | null;
  needs: NeedsOperator;
  /** Null for a viewer without transcript access: the state shows, the text does not. */
  summary: string | null;
  choices: InlineChoice[];
  /** The plan-approval variant of a question (an open plan-mode daemon session). */
  plan: boolean;
  /** Answers go through now (Now or Wakes); otherwise "Answer when <agent> is ready". */
  canAnswer: boolean;
  /** Wall-clock ms the item waits since; null sorts last within its kind. */
  since: number | null;
}

export type NeedsYouItem = AgentNeed;

/**
 * This browser's last send to an agent, when it did not go through: `not_sent` the server refused
 * it for good, `not_confirmed` the response was lost (it may have arrived; sending again retries
 * the same request). The browser holds it; there is no outbox.
 */
export type SendIssue = "not_sent" | "not_confirmed";

export interface AgentRow {
  type: "agent";
  key: string;
  agent: AgentSessionRow;
  daemon: DaemonLink | null;
  state: AgentState;
  unread: number;
  lastActivity: number | null;
  workingSince: number | null;
  /** An open question that is not in Needs you: the server does not list the agent (answer when it returns), or the agent cannot take the answer now (paused, or busy with a buttons-only question; D-13). */
  openQuestion: boolean;
  /** This browser's last send to it did not go through. */
  sendIssue?: SendIssue | null;
}
export interface RoomRow {
  type: "room";
  key: string;
  room: ChatRoom;
  online: number;
  members: number;
  working: number;
  unread: number;
  lastActivity: number | null;
}
export type InboxEntry = AgentRow | RoomRow;

export interface InboxModel {
  needsYou: NeedsYouItem[];
  working: InboxEntry[];
  ready: InboxEntry[];
  recent: InboxEntry[];
}

export interface InboxInput {
  agents: readonly AgentSessionRow[];
  /** `/admin/host-daemons` hosts, for the daemon join and Sleeping; null while unknown. */
  daemonHosts?: readonly DaemonHost[] | null;
  /** The daemon links of `joinDaemon` (wins over `daemonHosts`): one join for list and conversation. */
  daemonLinks?: ReadonlyMap<string, DaemonLink>;
  /** Server-corrected clock in ms; activity reports expire against it. */
  now?: number;
  /** Rooms from `view=live`: trusted, no client-side predicate. */
  rooms?: readonly ChatRoom[];
  /** Rooms from `view=history`, for Recent. */
  historyRooms?: readonly ChatRoom[];
  /** This browser's sends that did not go through, per session id. */
  sendIssues?: Readonly<Record<string, SendIssue>>;
  /**
   * Agent sessions are on (`/admin/agent-sessions` `enabled`). Off, nothing is in Needs you,
   * as the rail badge and the Overview count nothing (audit AGENTS-05e). Default on.
   */
  sessionsEnabled?: boolean;
  /** Unread replies per session id (local, PLAN §6 decision 6). */
  unreadAgents?: Readonly<Record<string, number>>;
  /** Unread events per room id; the room's own `unread` otherwise. */
  unreadRooms?: Readonly<Record<string, number>>;
  /** Working members per room id from live `room_activity` frames; they win over `working_count`. */
  roomActivity?: Readonly<Record<string, number>>;
}

/** Needs-you kinds in severity order: blocker, question (plan variant), notice, attention. */
export const NEEDS_YOU_ORDER: readonly NeedsYouKind[] = ["blocker", "question", "notice", "attention"];

const time = (value: string | null | undefined): number | null => {
  const at = value ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : null;
};

/** The server's S5 `needs_operator`; absent means nothing is needed (no client derivation). */
export function needsOperator(agent: Pick<AgentSessionRow, "needs_operator">): NeedsOperator | null {
  return agent.needs_operator ?? null;
}

/** The Needs-you kind of a server need; a future code is plain attention, never dropped. */
export function needsKind(needs: NeedsOperator): NeedsKind {
  return (["question", "blocker", "notice", "attention"] as const).find((kind) => kind === needs.kind) ?? "attention";
}

/**
 * Inline answers for ≤ 3 choices when the answer mode allows a choice. Values
 * come from the prompt when the row carries it; with the S5 labels only, the
 * answer is the label. A redacted need (no choices) offers none.
 */
export function inlineChoices(agent: Pick<AgentSessionRow, "pending_prompt">, needs: NeedsOperator): InlineChoice[] {
  if (needsKind(needs) !== "question" || needs.answer_mode === "text") return [];
  const prompt = agent.pending_prompt;
  const choices = prompt?.choices?.length
    ? prompt.choices.map((c) => ({ label: c.label, value: c.value }))
    : prompt?.options?.length
      ? prompt.options.map((o) => ({ label: o, value: o }))
      : (needs.choices ?? []).map((c) => ({ label: c, value: c }));
  const usable = choices.filter((c) => typeof c.label === "string" && c.label.trim() !== "");
  return usable.length >= 1 && usable.length <= 3 ? usable : [];
}

/**
 * Whether the operator can answer an agent's open question right now, from the session row alone
 * (no daemon join, so the API port and the Android app judge the same row the same way): a
 * sleeping daemon conversation wakes on the answer; a live, writable agent takes it when its
 * receiver is ready; a busy agent whose server holds messages takes a typed answer, so only a
 * buttons-only question has to wait. A paused agent (no receiver that holds messages) cannot be
 * answered from the console.
 */
export function questionAnswerable(row: Pick<AgentSessionRow, "liveness" | "read_only" | "relay_ready" | "presence" | "receiver" | "activity" | "active_turn_started_at" | "needs_operator">): boolean {
  if (row.liveness === "sleeping") return true;
  if (row.liveness !== "live" || row.read_only) return false;
  if (row.relay_ready === true) return true;
  return isQueueable(row) && row.needs_operator?.answer_mode !== "buttons";
}

/**
 * The listing rule the Overview, Chatty's starters and the nav badge share
 * (PLAN WA7): a listed agent (live and writable, or sleeping) whose server
 * `needs_operator` is set, and for a question only while the operator can
 * answer it now (operator decision D-13, 2026-12-14: a count without a
 * possible action is noise; the question waits quietly under Working or
 * Ready and joins Needs you by itself once it is answerable). It reads the
 * row's own `liveness`, so all three count the same snapshot rows; the API
 * port is `agentsSignal` in api/src/services/chatty/needs-you.ts, held by
 * api/test/fixtures/needs-you-parity.json.
 */
export function needsOperatorListed(row: NeedsRow): boolean {
  const listed = row.liveness === "sleeping" || (row.liveness === "live" && !row.read_only);
  if (!listed || row.needs_operator == null) return false;
  return needsKind(row.needs_operator) !== "question" || questionAnswerable(row);
}

/** The parts of a session row the Needs-you rule reads. */
export type NeedsRow = Pick<AgentSessionRow, "liveness" | "read_only" | "relay_ready" | "presence" | "receiver" | "activity" | "active_turn_started_at" | "needs_operator">;

/**
 * What the empty conversation pane says about agents that need the operator: they lead the
 * Current list, or a filter or the Recent list hides them (audit AGENTS-05c). Empty at zero.
 */
export function needsPaneText(total: number, shown: number, list: "current" | "recent"): string {
  if (total <= 0) return "";
  const lead = total === 1 ? "1 agent needs you." : `${total} agents need you.`;
  if (list === "recent") return `${lead} Show Current to see ${total === 1 ? "it" : "them"}.`;
  if (shown >= total) return `${lead} They lead the list.`;
  return shown > 0 ? `${lead} Filters hide ${total - shown}; clear them to see all.` : `${lead} Clear filters to see ${total === 1 ? "it" : "them"}.`;
}

/** How many listed agents need the operator. */
export function countNeedsOperator(rows: readonly NeedsRow[]): number {
  return rows.filter(needsOperatorListed).length;
}

function roomRow(room: ChatRoom, input: InboxInput): RoomRow {
  const agents = room.members.filter((m) => m.engine !== "server");
  return {
    type: "room",
    key: `room:${room.id}`,
    room,
    online: room.online_count ?? agents.filter((m) => m.reachable).length,
    members: room.member_count ?? agents.length,
    working: input.roomActivity?.[room.id] ?? room.working_count ?? 0,
    unread: input.unreadRooms?.[room.id] ?? room.unread ?? 0,
    lastActivity: time(room.last_event?.at) ?? time(room.last_activity_at),
  };
}

const byKey = (a: { key: string }, b: { key: string }) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
const newest = (a: InboxEntry, b: InboxEntry) => (b.lastActivity ?? -Infinity) - (a.lastActivity ?? -Infinity) || byKey(a, b);
/** Unread first, then newest activity first. */
const rowOrder = (a: InboxEntry, b: InboxEntry) => Number(b.unread > 0) - Number(a.unread > 0) || newest(a, b);
/** Open questions lead Recent, then newest first. */
const recentOrder = (a: InboxEntry, b: InboxEntry) =>
  Number(b.type === "agent" && b.openQuestion) - Number(a.type === "agent" && a.openQuestion) || newest(a, b);
const needsOrder = (a: NeedsYouItem, b: NeedsYouItem) =>
  NEEDS_YOU_ORDER.indexOf(a.kind) - NEEDS_YOU_ORDER.indexOf(b.kind) ||
  (a.since ?? Infinity) - (b.since ?? Infinity) || byKey(a, b);

export function buildInbox(input: InboxInput): InboxModel {
  const needsYou: NeedsYouItem[] = [];
  const working: InboxEntry[] = [];
  const ready: InboxEntry[] = [];
  const recent: InboxEntry[] = [];

  for (const agent of input.agents) {
    if (!agent.id?.trim()) continue;
    const daemon = input.daemonLinks ? (input.daemonLinks.get(agent.id) ?? null) : daemonLink(agent, input.daemonHosts);
    const listing = liveness(agent, daemon);
    const listed = listing === "live" || listing === "sleeping";
    const need = needsOperator(agent);
    // The server's listing decides Needs you, as for every other count of it.
    const counted = input.sessionsEnabled !== false && needsOperatorListed(agent);
    const row: AgentRow = {
      type: "agent",
      key: `agent:${agent.id}`,
      agent,
      daemon,
      state: agentState(agent, daemon, input.now),
      unread: input.unreadAgents?.[agent.id] ?? 0,
      lastActivity: time(agent.last_event_at) ?? time(agent.started_at),
      workingSince: workingSince(agent),
      openQuestion: !counted && need !== null && needsKind(need) === "question",
      sendIssue: input.sendIssues?.[agent.id] ?? null,
    };
    if (listing !== "live") recent.push(row);
    if (need && counted) {
      const kind = needsKind(need);
      needsYou.push({
        type: "agent",
        key: row.key,
        kind,
        agent,
        daemon,
        needs: need,
        summary: typeof need.summary === "string" && need.summary.trim() ? need.summary : null,
        choices: inlineChoices(agent, need),
        plan: kind === "question" && daemon?.plan === true,
        canAnswer: canAnswer(agent, daemon),
        since: time(need.since),
      });
      continue;
    }
    if (!listed) continue;
    (row.state === "working" ? working : ready).push(row);
  }

  for (const room of input.rooms ?? []) {
    if (!room.id?.trim()) continue;
    const row = roomRow(room, input);
    // A live view that lost its last online member between reads is hidden too.
    if (row.online <= 0) continue;
    (row.working > 0 ? working : ready).push(row);
  }
  for (const room of input.historyRooms ?? []) if (room.id?.trim()) recent.push(roomRow(room, input));

  return {
    needsYou: needsYou.sort(needsOrder),
    working: working.sort(rowOrder),
    ready: ready.sort(rowOrder),
    recent: recent.sort(recentOrder),
  };
}

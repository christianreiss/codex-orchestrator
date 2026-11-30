/**
 * The one seam between the direct conversation's components and the agents
 * domain rules (PLAN §4 WA3). Components take only the plain data returned
 * here; none of them decides sendability, answerability or delivery itself.
 *
 * WA1a seam: until `$lib/agents/{liveness,delivery,vocabulary}` are on main,
 * these functions read the existing presence and receipt helpers. Swapping
 * them for the shared domain modules changes this file only.
 */
import { ApiError } from "$lib/api/client";
import { presenceView } from "$lib/portal/presence";
import { deliveryFor, deliveryIndex as receiptIndex, DELIVERY_LABEL, type Delivery } from "$lib/portal/delivery";
import type { AgentSessionRow } from "$lib/api/agentSessions";
import type { EventRow, Presence, PresenceTimings } from "$lib/portal/types";

export type Sendability = "now" | "waits" | "wakes" | "no";
export type Tone = "muted" | "primary" | "success" | "warning" | "destructive";

/** What the operator can do in this conversation right now, and why not. */
export interface ConversationGate {
  sendability: Sendability;
  /** Answers and close requests need the agent ready (409 `agent_relay_not_ready` otherwise). */
  canAnswer: boolean;
  /** The one state word of the header. */
  state: { code: string; word: string; tone: Tone };
  /** Start of the running turn in ms, for "Working 2m 10s"; null when none is reported. */
  workingSince: number | null;
  /** Why the composer cannot send a message; empty when it can. */
  composerReason: string;
  /** Why the open question cannot be answered; empty when it can. */
  answerReason: string;
  /** Avatar presence ring. */
  presence: Presence;
  /** The sentence behind the state word, for Agent info only. */
  detail: string;
}

export function agentLabel(row: Pick<AgentSessionRow, "launch_name" | "session_name" | "work" | "id">) {
  return row.launch_name || row.session_name || row.work.address_alias || `Session ${row.id.slice(0, 8)}`;
}

/** The send/answer gate of one conversation. Transport staleness never enters it (INT-6, P1-4). */
export function conversationGate(agent: AgentSessionRow, now: number, timings: PresenceTimings): ConversationGate {
  const view = presenceView(agent, now, timings);
  const name = agentLabel(agent);
  const sendability: Sendability = view.canSend ? "now" : "no";
  const started = agent.active_turn_started_at ? Date.parse(agent.active_turn_started_at) : NaN;
  const working = view.label === "Working";
  const tone: Tone = working ? "primary" : view.canSend ? "success" : view.presence === "idle" ? "warning" : "muted";
  const composerReason = sendability !== "no" ? ""
    : agent.read_only && view.presence !== "ended" ? "Read-only conversation · replies are off"
      : view.presence === "ended" ? "Session ended · it can't receive messages"
        : view.presence === "offline" ? "Agent offline · it can't receive messages"
          : `${name} can't take messages right now`;
  const canAnswer = sendability === "now" || sendability === "wakes";
  return {
    sendability,
    canAnswer,
    state: { code: view.presence, word: view.label, tone },
    workingSince: working && Number.isFinite(started) ? started : null,
    composerReason,
    answerReason: canAnswer ? "" : sendability === "no" ? composerReason : `Answer when ${name} is ready`,
    presence: view.presence,
    detail: view.detail,
  };
}

/** One own message's delivery as the conversation shows it. */
export interface OwnDelivery {
  kind: string;
  /** Short word, shown under the newest own message and on demand elsewhere. */
  word: string;
  tone: Tone;
  /** failed / expired / withdrawn / not sent: word and reason on every message. */
  alwaysLabelled: boolean;
  /** The server still holds it; the operator may withdraw it. */
  withdrawable: boolean;
}

export type DeliveryIndex = Map<string, Delivery>;

/** The delivery index of one timeline page (events plus the page's `deliveries[]`). */
export function deliveryIndex(events: EventRow[], _deliveries?: unknown): DeliveryIndex {
  return receiptIndex(events);
}

const TONE: Partial<Record<string, Tone>> = { failed: "destructive", canceled: "destructive", read: "primary", processing: "primary", replied: "success" };

/** The delivery of an own message, or null for anything else. */
export function ownDelivery(event: EventRow, index: DeliveryIndex, agent: AgentSessionRow, now: number): OwnDelivery | null {
  const state = deliveryFor(event, index, agent, now);
  if (!state) return null;
  const failed = state === "failed" || state === "canceled";
  return { kind: state, word: failed ? "Not delivered" : DELIVERY_LABEL[state], tone: TONE[state] ?? "muted", alwaysLabelled: failed, withdrawable: false };
}

/** The reason a send was refused, in words; null when the outcome is unknown (lost response). */
export function refusalReason(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  if ([408, 429].includes(error.status) || error.status >= 500) return null;
  switch (error.code) {
    case "agent_offline": return "agent offline";
    case "agent_queue_full": return "too many waiting messages";
    case "agent_relay_not_ready": return "agent not ready";
    case "agent_session_finished": return "agent ended";
    default: return error.message || "refused by the server";
  }
}

/** A send the server recorded but will not deliver (`status` canceled or dead, or S6 `failed`). */
export function refusedOnArrival(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const row = result as { status?: unknown; delivery?: { state?: unknown; reason?: unknown } };
  if (row.delivery?.state === "failed" || row.delivery?.state === "expired" || row.status === "canceled" || row.status === "dead") {
    return typeof row.delivery?.reason === "string" ? row.delivery.reason.replaceAll("_", " ") : "not delivered";
  }
  return null;
}

/** "2m 10s", "1h 5m", "45s". */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** The newest own message of a timeline and its delivery, for the header of the live region and the "latest" word. */
export function latestOwn(events: EventRow[], index: DeliveryIndex, agent: AgentSessionRow, now: number): { cursor: number; delivery: OwnDelivery | null } | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type === "user_message") return { cursor: event.cursor, delivery: ownDelivery(event, index, agent, now) };
  }
  return null;
}

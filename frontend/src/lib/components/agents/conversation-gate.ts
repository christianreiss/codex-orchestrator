/**
 * What the operator can do in one direct conversation, in words (PLAN §1.1).
 * The rules are the shared agents domain (`#lib/agents/liveness.ts`, `delivery`,
 * `vocabulary`); this module only puts them together for the header, the
 * composer and the decision bar, so no component decides them on its own.
 */
import { ApiError } from "#lib/api/client.ts";
import { formatTime } from "#lib/utils/format.ts";
import { agentState, canAnswer, canAnswerText, sendability, workingSince } from "#lib/agents/liveness.ts";
import { serverDelivery, type DeliveryStatus } from "#lib/agents/delivery.ts";
import { look, term } from "#lib/agents/vocabulary.ts";
import type { AgentState, Sendability } from "#lib/agents/types.ts";
import { resumeBlockReason, type DaemonLink } from "#lib/agents/daemon.ts";
import type { AgentSessionRow } from "#lib/api/agentSessions.ts";
import type { Presence } from "#lib/portal/types.ts";

export type Tone = "plain" | "muted" | "primary" | "success" | "warning" | "destructive";

export interface ConversationGate {
  sendability: Sendability;
  /** Answers and close requests need the agent ready (409 `agent_relay_not_ready` otherwise). */
  canAnswer: boolean;
  /** A busy agent takes typed text as the answer; the choices still wait for it to be ready. */
  canAnswerText: boolean;
  state: AgentState;
  /** Start of the running turn in ms, for "Working 2m 10s"; null when none is reported. */
  workingSince: number | null;
  /** Why the composer cannot send a message; empty when it can. */
  composerReason: string;
  /** What a message does beyond delivery, shown under the composer (a restart on the host); empty otherwise. */
  composerHint: string;
  /** Why the open question cannot be answered; empty when it can. */
  answerReason: string;
  /** Avatar ring. */
  presence: Presence;
}

/** Vocabulary tone → design token family (attention is the warning pair, VIS-4). */
export function toneOf(tone: string | null | undefined): Tone {
  switch (tone) {
    case "primary": case "success": case "warning": case "destructive": return tone;
    case "attention": return "warning";
    default: return "muted";
  }
}

export const TONE_CLASS: Record<Tone, string> = {
  plain: "text-foreground",
  muted: "text-muted-foreground",
  primary: "text-primary",
  success: "text-success",
  warning: "text-warning-muted-foreground",
  destructive: "text-destructive",
};

const PRESENCE: Record<AgentState, Presence> = { working: "working", ready: "listening", busy: "idle", paused: "idle", sleeping: "idle", offline: "offline", ended: "ended" };

export function conversationGate(agent: AgentSessionRow, name: string, daemon?: DaemonLink | null, now = Date.now()): ConversationGate {
  const state = agentState(agent, daemon, now);
  const send = sendability(agent, daemon);
  const answer = canAnswer(agent, daemon);
  // A daemon conversation wakes or restarts through its host, so the host and its run decide.
  const daemonReason = daemon ? resumeBlockReason(daemon.remote, daemon.host) : "";
  const composerReason = send === "wakes" || send === "restarts" ? daemonReason
    : send !== "no" ? ""
    : daemonReason ? daemonReason
    : state === "ended" ? "Session ended · it can't receive messages"
      : agent.read_only ? "Read-only conversation · replies are off"
        : state === "offline" ? "Agent offline · it can't receive messages"
          : term("agent_state", "paused") ?? "Paused · can't take messages";
  const host = daemon?.host?.fqdn ?? agent.host;
  return {
    sendability: send,
    canAnswer: answer,
    canAnswerText: canAnswerText(agent, daemon, agent.pending_prompt?.answer_mode),
    composerHint: composerReason ? ""
      : send === "restarts" ? `Starts the session again on ${host || "its host"}`
        : send === "wakes" ? `Wakes ${name} on ${host || "its host"}` : "",
    state,
    workingSince: state === "working" ? workingSince(agent) : null,
    composerReason,
    answerReason: answer ? "" : send === "no" ? composerReason : `Answer when ${name} is ready`,
    presence: PRESENCE[state],
  };
}

/**
 * The tone of an agent state *word*. Ready is plain text in the text ink (status-terms.json
 * `launch.ready` note, rule `engine_dot`, D-R1): the success tone of `agent_state.ready` colours the
 * presence mark around the avatar, never the word, so an agent with an open question is never a
 * green "Ready" in its header.
 */
export function stateWordTone(state: AgentState): Tone {
  return state === "ready" ? "plain" : toneOf(look("agent_state", state)?.tone);
}

/** The header's one state word, with the running time while working and the last contact while offline. */
export function stateWord(agent: AgentSessionRow, gate: ConversationGate, now: number): { word: string; tone: Tone } {
  const duration = gate.workingSince !== null ? formatDuration(now - gate.workingSince) : undefined;
  const time = gate.state === "offline" && agent.heartbeat_at ? formatTime(agent.heartbeat_at) : undefined;
  return { word: term("agent_state", gate.state, { length: "long", values: { duration, time } }) ?? "Unknown", tone: stateWordTone(gate.state) };
}

/**
 * Why a connected agent does not take a message now (Agent info): its
 * receiver, a close in flight, or a local CLI whose relay is closed. Never
 * "Busy" for an agent whose operator simply never opened a relay.
 */
export function notListeningDetail(agent: Pick<AgentSessionRow, "receiver" | "close">): string {
  if (agent.receiver) return agent.receiver.failure ?? (agent.receiver.state === "verifying" ? "Connecting this conversation to the receiver." : "Receiver is unavailable. Inspect connection details and reconnect the receiver.");
  switch (agent.close?.state) {
    case "pending":
      return "Closing — waiting for the agent to pick up the note";
    case "acknowledged":
      return "Closed by you — the terminal is still open";
    case "undeliverable":
      return "The close could not be delivered";
    default:
      return "Local CLI is running; remote relay is closed. Run #afk in the local session to open it.";
  }
}

/** The sentence behind the state word, for Agent info. Infrastructure lives here, not in the header. */
export function stateDetail(agent: AgentSessionRow, gate: ConversationGate): string {
  if (gate.state === "paused" || gate.state === "busy") return notListeningDetail(agent);
  if (gate.state === "offline") return "No confirmed connection. The client may reconnect; running work is unconfirmed.";
  return term("agent_state", gate.state, { length: "long" }) ?? "";
}

/** A delivery reason (server or send-error code) in words. */
export function reasonText(code: string | null | undefined, attempts?: number): string | null {
  if (!code) return null;
  return term("delivery_reason", code, { length: "long", values: { attempt: attempts || undefined } });
}

/** The delivery word of an own message in the conversation (long form). */
export function deliveryWord(status: DeliveryStatus, agentName: string, now: number): string {
  const reason = reasonText(status.reason, status.attempts) ?? undefined;
  const duration = status.kind === "working" && status.since !== null ? formatDuration(now - status.since) : undefined;
  return term("delivery", status.kind, { length: "long", values: { agent: agentName, attempt: status.attempts || undefined, reason, duration } }) ?? "Unknown";
}

/** Why the server refused a request for good; null when its outcome is unknown (lost response, busy server). */
export function refusedReason(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  if ([408, 429].includes(error.status) || error.status >= 500) return null;
  return reasonText(error.code) ?? error.message ?? "refused by the server";
}

/** "Not sent: <reason>" text of a refused send; null when the outcome is unknown. */
export function refusal(error: unknown): string | null {
  const reason = refusedReason(error);
  return reason === null ? null : (term("delivery", "not_sent", { length: "long", values: { reason } }) ?? `Not sent: ${reason}`);
}

/** The send response says the server recorded the message but will not deliver it. */
export function refusedOnArrival(result: unknown, agentName: string, now: number): string | null {
  if (!result || typeof result !== "object") return null;
  const row = result as { status?: unknown; delivery?: unknown };
  const status = row.delivery && typeof row.delivery === "object" ? serverDelivery(row.delivery as never) : null;
  if (status && ["failed", "expired", "withdrawn"].includes(status.kind)) return deliveryWord(status, agentName, now);
  if (row.status === "canceled" || row.status === "dead") return term("delivery", "failed") ?? "Not delivered";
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

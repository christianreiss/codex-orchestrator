/**
 * Whether an agent can act on a message now, and what it is doing (port of
 * Android domain/Liveness.kt, PLAN §4 WA1a).
 *
 * The server decides: S5 `liveness`, `relay_ready`, `presence` and the
 * receiver state of the owned control plane. There is no fallback for servers
 * without S5 (PLAN §0.3): a row without `liveness` is not live, it is unknown,
 * and the list shows it in Recent rather than guessing from presence.
 */
import type { AgentSessionRow } from "../api/agentSessions";
import type { DaemonLink } from "./daemon";
import type { AgentState, Liveness, Sendability } from "./types";

/** The parts of a session row these rules read. */
export type LivenessRow = Pick<AgentSessionRow, "liveness" | "read_only" | "relay_ready" | "presence" | "receiver" | "activity" | "active_turn_started_at">;

/**
 * The listing class. A daemon conversation is judged by its own daemon state
 * ([daemon] from `daemonLink`), which wins over the bound Portal session: after
 * the CLI exits, that session says `ended` although the conversation wakes on
 * the next message, and a running daemon is live while its Portal session is
 * not yet (or no longer) connected. Otherwise the server's `liveness`; a live but read-only
 * session is offline. Missing or unknown codes are offline (not listed).
 */
export function liveness(agent: LivenessRow, daemon?: DaemonLink | null): Liveness {
  if (daemon) return daemon.liveness;
  switch (agent.liveness) {
    case "live": return agent.read_only ? "offline" : "live";
    case "sleeping": return "sleeping";
    case "ended": return "ended";
    default: return "offline";
  }
}

/** The agent takes a message right now (the server's receiver readiness). */
export function isReachable(agent: LivenessRow, daemon?: DaemonLink | null): boolean {
  return liveness(agent, daemon) === "live" && agent.relay_ready === true && !agent.read_only;
}

/**
 * A connected agent that is not taking messages right now whose server holds
 * messages for it (`assertMessageHoldable` in owned.ts): a receiver exists,
 * has no failure and still offers the portal source. Sessions without receiver
 * state and daemon conversations are not queueable.
 */
export function isQueueable(agent: LivenessRow, daemon?: DaemonLink | null): boolean {
  if (daemon || liveness(agent) !== "live" || isReachable(agent)) return false;
  const receiver = agent.receiver;
  if (!receiver || receiver.failure) return false;
  const sources = Array.isArray(receiver.sources) ? receiver.sources : null;
  return sources === null || sources.some((s) => s?.source === "portal");
}

/**
 * The activity report still stands at [now]: connection-owned evidence
 * (`expires_at: null`) holds until the connection says otherwise; any other
 * report expires at `expires_at` (Android `legacyActivity`).
 */
export function activityCurrent(activity: LivenessRow["activity"], now: number): boolean {
  if (!activity) return false;
  if (activity.expires_at === null) return true;
  const until = Date.parse(activity.expires_at ?? "");
  return Number.isFinite(until) && until > now;
}

/**
 * A live agent with a running turn: the server's connection-owned presence or
 * a current activity report says so; an expired "working" report is not a
 * running turn. A live daemon conversation whose Portal session cannot take
 * messages yet is working on the host (the projection's `working`).
 */
export function isWorking(agent: LivenessRow, daemon?: DaemonLink | null, now = Date.now()): boolean {
  if (liveness(agent, daemon) !== "live") return false;
  if (daemon && !(agent.relay_ready === true && !agent.read_only)) return true;
  return agent.presence === "working" || (agent.activity?.state === "working" && activityCurrent(agent.activity, now));
}

/** How a message sent now would be handled. */
export function sendability(agent: LivenessRow, daemon?: DaemonLink | null): Sendability {
  switch (liveness(agent, daemon)) {
    case "sleeping": return "wakes";
    // An ended daemon conversation with a native transcript starts again on the host (PLAN §6 decision 8).
    case "ended": case "offline": return daemon?.continuable ? "restarts" : "no";
    case "live": return isReachable(agent, daemon) ? "now" : isQueueable(agent, daemon) ? "waits" : "no";
    default: return "no";
  }
}

/**
 * Whether an answer to an open question goes through now. The server holds
 * only messages for a busy agent; answers and close are refused with
 * `agent_relay_not_ready` (PLAN §1.1), so Waits is not enough.
 */
export function canAnswer(agent: LivenessRow, daemon?: DaemonLink | null): boolean {
  const value = sendability(agent, daemon);
  return value === "now" || value === "wakes";
}

/**
 * Whether typed text answers an open question of a busy agent. The server holds a
 * plain message for a busy agent and delivers it as the answer to the one open
 * question (`freeTextPrompt`), so only a buttons-only question has to wait.
 */
export function canAnswerText(agent: LivenessRow, daemon?: DaemonLink | null, answerMode?: string | null): boolean {
  return sendability(agent, daemon) === "waits" && answerMode !== "buttons";
}

/** The one state word of a row and the conversation header. */
export function agentState(agent: LivenessRow, daemon?: DaemonLink | null, now = Date.now()): AgentState {
  const value = liveness(agent, daemon);
  if (value !== "live") return value;
  if (isWorking(agent, daemon, now)) return "working";
  if (isReachable(agent, daemon)) return "ready";
  return isQueueable(agent, daemon) ? "busy" : "paused";
}

/** When the running turn started (S5 `active_turn_started_at`), for "Working 2m 10s"; null when unknown. */
export function workingSince(agent: Pick<AgentSessionRow, "active_turn_started_at">): number | null {
  const at = agent.active_turn_started_at ? Date.parse(agent.active_turn_started_at) : NaN;
  return Number.isFinite(at) ? at : null;
}

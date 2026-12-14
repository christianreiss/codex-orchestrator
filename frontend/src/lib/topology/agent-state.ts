/**
 * The Graph's state word for an agent node: the same `agent_state` code the Chats list shows
 * (Working, Ready, Busy · messages wait, Paused, Sleeping · wakes on message, Offline, Ended),
 * read from the agent's session row and its daemon link when the page has them, so a sleeping
 * daemon conversation is "Sleeping" in both views (DESIGN AGT-3, audit AGENTS-14). Without a
 * row (no `agent_portal.read`, or a node the list has not read yet) the topology's own presence
 * picks the nearest word.
 *
 * Pure; `node --test` loads it directly.
 */
import type { AgentSessionRow } from "../api/agentSessions";
import type { TopologyAgent } from "../api/topology";
import type { DaemonLink } from "../agents/daemon";
import type { AgentState } from "../agents/types";
import { agentState } from "#lib/agents/liveness.ts";

/** The words in the order the Graph's status filter offers them (the Chats sections' order). */
export const AGENT_STATE_ORDER: readonly AgentState[] = ["working", "ready", "busy", "paused", "sleeping", "offline", "ended"];

/** What the Graph knows of the Chats rows: one join for both views. */
export interface StateSource {
  row(id: string): AgentSessionRow | undefined;
  link(row: AgentSessionRow): DaemonLink | null;
  now: number;
}

/** The nearest state word from the topology's presence alone. */
export function presenceState(node: Pick<TopologyAgent, "presence" | "relay_ready">): AgentState {
  switch (node.presence) {
    case "working": return "working";
    case "listening": case "idle": return node.relay_ready ? "ready" : "paused";
    case "ended": return "ended";
    default: return "offline";
  }
}

export function graphAgentState(node: Pick<TopologyAgent, "id" | "presence" | "relay_ready">, source?: StateSource | null): AgentState {
  const row = source?.row(node.id);
  return row && source ? agentState(row, source.link(row), source.now) : presenceState(node);
}

/** A saved status filter from before the Graph spoke `agent_state` (raw presence codes) falls back to all. */
export function statusFilter(value: unknown): string {
  return typeof value === "string" && (value === "all" || (AGENT_STATE_ORDER as readonly string[]).includes(value)) ? value : "all";
}

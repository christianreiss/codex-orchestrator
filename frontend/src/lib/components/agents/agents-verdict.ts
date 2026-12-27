/**
 * The Agents page's verdict sentence (VRD-1): agents that need you, counted by the server's rule
 * (`countNeedsOperator`, the same as Overview, the navigation badge and the list), then activity:
 * "1 agent needs you · 3 agents working · 5 online". The Graph says its connections instead:
 * "1 agent needs you · 9 agents on 4 connections · 1 gone quiet".
 *
 * Pure; `node --test` loads it with the console's extension-less import hook.
 */
import { attentionLead, plural, type Verdict, type VerdictPart } from "../../verdict/verdict";

/**
 * The list's own inputs to its calm rule (AGT-2): rooms read, this browser's sends that did not go
 * through (`notSent` refused, `notConfirmed` response lost, AGENTS-07), a live link.
 */
export interface ListFacts { roomsFailed: boolean; notSent: number; notConfirmed?: number; current: boolean }

/** What the Graph draws. `quiet` links and agents without a known one recover by themselves: plain facts, no tone (C1, AGENTS-13). */
export interface LinkFacts { agents: number; connections: number; quiet: number; unattributed: number }

export type AgentsRead =
  | { status: "pending" } | { status: "denied" } | { status: "off" }
  /** `alerted`: the view below shows a failure alert (the Chats list does, the Graph only for its own read). */
  | { status: "error"; alerted: boolean }
  | { status: "ok"; needs: number; live: number; working: number; list?: ListFacts | null; links?: LinkFacts | null };

export function agentsVerdict(read: AgentsRead): Verdict | null {
  // A 403 is "No access" below; a failure the list already alerts is not repeated in a second tone
  // (review 2, P1-9). A Graph that loaded shows no sessions alert, so there the sentence names it.
  if (read.status === "denied" || (read.status === "error" && read.alerted)) return null;
  if (read.status === "off") return { lead: { text: "Agent sessions are off", tone: "muted" }, parts: [] };
  if (read.status === "pending") return { lead: attentionLead({ waiting: 0, danger: false, failed: [], denied: [], pending: true }), parts: [] };
  if (read.status === "error") return { lead: attentionLead({ waiting: 0, danger: false, failed: ["agents"], denied: [], pending: false }), parts: [] };
  const list = read.list ?? null;
  let lead = attentionLead({ waiting: read.needs, danger: false, failed: list?.roomsFailed ? ["rooms"] : [], denied: [], pending: false, noun: ["agent needs you", "agents need you"] });
  // Calm only after a current read over a live link with nothing unconfirmed (the list's rule).
  if (lead.tone === "ok" && (list?.notSent || list?.notConfirmed || (list && !list.current))) lead = { text: "Nothing needs you as of the last read", tone: "muted" };
  const parts: VerdictPart[] = [];
  if (list?.notSent) parts.push({ text: `${list.notSent} not sent`, tone: "warning" });
  if (list?.notConfirmed) parts.push({ text: `${list.notConfirmed} not confirmed`, tone: "warning" });
  if (read.links) {
    const { agents, connections, quiet, unattributed } = read.links;
    parts.push({ text: `${plural(agents, "agent", "agents")} on ${plural(connections, "connection", "connections")}`, tone: "muted" });
    if (quiet > 0) parts.push({ text: `${quiet} gone quiet`, tone: "muted" });
    else if (unattributed > 0) parts.push({ text: `${unattributed} without a known connection`, tone: "muted" });
  } else if (read.live > 0) parts.push({ text: `${plural(read.working, "agent", "agents")} working`, tone: "muted" }, { text: `${read.live} online`, tone: "muted" });
  else parts.push({ text: "no agent online", tone: "muted" });
  return { lead, parts };
}

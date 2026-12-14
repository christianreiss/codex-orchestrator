/**
 * The Hosts page's verdict sentence (VRD-1), from the same counts as its groups and its status
 * filter: "2 hosts need attention · 3 offline · 5 of 9 online". Only a call to action raises the
 * lead (C1); offline is plain status and stays muted. A list that could not be read is never
 * counted as 0: the list's own alert names it, so there is no sentence (one cause, said once, in
 * one tone, as the Overview's outage); a list still loading says so.
 *
 * Pure; `node --test` loads it with the console's extension-less import hook.
 */
import { attentionLead, type Verdict, type VerdictPart } from "../../verdict/verdict";
import type { AttentionItem } from "./hostAttention";

export interface HostsCounts {
  total: number;
  online: number;
  offline: number;
  /** Hosts with a call to action: the Needs attention group, filter and sort count. */
  attention: number;
}

export type HostsRead = { status: "pending" } | { status: "error" } | { status: "denied" } | { status: "ok"; counts: HostsCounts };

const NOUN: [string, string] = ["host needs attention", "hosts need attention"];

export function hostsVerdict(read: HostsRead): Verdict | null {
  // A 403 replaces the list with "No access", a failed read with the list's error alert; a
  // sentence beside either would repeat it in a second tone (review 2, P1-9).
  if (read.status === "denied" || read.status === "error") return null;
  if (read.status === "pending") return { lead: attentionLead({ waiting: 0, danger: false, failed: [], denied: [], pending: true, calm: "Nothing needs attention" }), parts: [] };
  const { total, online, offline, attention } = read.counts;
  if (total === 0) return { lead: { text: "No hosts yet", tone: "muted" }, parts: [] };
  const lead = attentionLead({ waiting: attention, danger: false, failed: [], denied: [], pending: false, noun: NOUN, calm: "Nothing needs attention" });
  const parts: VerdictPart[] = [];
  if (offline > 0) parts.push({ text: `${offline} offline`, tone: "muted" });
  parts.push({ text: `${online} of ${total} online`, tone: "muted" });
  return { lead, parts };
}

/**
 * One host's verdict, from the same items as its "Needs attention" list: every item is a call to
 * action. An access-request read that failed is named, since a waiting request would otherwise go
 * unsaid.
 */
export function hostDetailVerdict(items: readonly AttentionItem[], requests: "ok" | "pending" | "error" | "denied"): Verdict {
  const lead = attentionLead({
    waiting: items.length, danger: false, failed: requests === "error" ? ["access requests"] : [], denied: requests === "denied" ? ["access requests"] : [],
    pending: requests === "pending", noun: ["thing needs attention", "things need attention"], calm: "Nothing needs attention",
  });
  return { lead, parts: [] };
}

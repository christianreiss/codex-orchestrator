/**
 * The Hosts page's verdict sentence (Direction B, VRD-1), from the same counts as its groups:
 * "2 hosts need you · 3 offline · 1 not installed yet · 5 of 9 online". A list that could not be
 * read is named, never counted as 0; a list still loading says so.
 *
 * Pure; `node --test` loads it with the console's extension-less import hook.
 */
import { attentionLead, plural, type Verdict, type VerdictPart } from "../../verdict/verdict";
import type { AttentionItem } from "./hostAttention";

export interface HostsCounts {
  total: number;
  online: number;
  offline: number;
  needsYou: number;
  notInstalled: number;
}

export type HostsRead = { status: "pending" } | { status: "error" } | { status: "denied" } | { status: "ok"; counts: HostsCounts };

export function hostsVerdict(read: HostsRead): Verdict | null {
  // A 403 replaces the list with "No access"; a sentence beside it would repeat it.
  if (read.status === "denied") return null;
  if (read.status === "pending") return { lead: attentionLead({ waiting: 0, danger: false, failed: [], denied: [], pending: true }), parts: [] };
  if (read.status === "error") return { lead: attentionLead({ waiting: 0, danger: false, failed: ["hosts"], denied: [], pending: false }), parts: [] };
  const { total, online, offline, needsYou, notInstalled } = read.counts;
  if (total === 0) return { lead: { text: "No hosts yet", tone: "muted" }, parts: [] };
  const lead = attentionLead({ waiting: needsYou, danger: false, failed: [], denied: [], pending: false, noun: ["host needs you", "hosts need you"] });
  const parts: VerdictPart[] = [];
  if (offline > 0) parts.push({ text: `${offline} offline`, tone: "warning" });
  if (notInstalled > 0) parts.push({ text: `${notInstalled} not installed yet`, tone: "muted" });
  parts.push({ text: `${online} of ${total} online`, tone: "muted" });
  return { lead, parts };
}

/**
 * One host's verdict, from the same items as its "What to do" list: warnings need the operator;
 * the rest are suggested steps (most repair themselves on the next run). An access-request read
 * that failed is named, since a waiting request would otherwise go unsaid.
 */
export function hostDetailVerdict(items: readonly AttentionItem[], requests: "ok" | "pending" | "error" | "denied"): Verdict {
  const warnings = items.filter((item) => item.tone === "warning").length;
  const lead = attentionLead({
    waiting: warnings, danger: false, failed: requests === "error" ? ["access requests"] : [], denied: requests === "denied" ? ["access requests"] : [],
    pending: requests === "pending",
  });
  const steps = items.length - warnings;
  return { lead, parts: steps > 0 ? [{ text: plural(steps, "suggested step", "suggested steps"), tone: "muted" }] : [] };
}

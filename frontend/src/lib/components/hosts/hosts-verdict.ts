/**
 * The Hosts page's verdict sentence (VRD-1), from the same counts as its groups and its status
 * filter: "2 hosts need you · 3 offline · 5 of 9 online". Only a call to action raises the
 * lead (C1); offline is plain status and stays muted. A list that could not be read is never
 * counted as 0: the list's own alert names it, so there is no sentence (one cause, said once, in
 * one tone, as the Overview's outage); a list still loading says so.
 *
 * Pure; `node --test` loads it with the console's extension-less import hook.
 */
import { attentionLead, type Verdict, type VerdictPart } from "../../verdict/verdict";

export interface HostsCounts {
  total: number;
  online: number;
  offline: number;
  /** Hosts with a call to action: the "Needs you" filter. */
  attention: number;
}

export type HostsRead = { status: "pending" } | { status: "error" } | { status: "denied" } | { status: "ok"; counts: HostsCounts };

const NOUN: [string, string] = ["host needs you", "hosts need you"];

export function hostsVerdict(read: HostsRead): Verdict | null {
  // A 403 replaces the list with "No access", a failed read with the list's error alert; a
  // sentence beside either would repeat it in a second tone (review 2, P1-9).
  if (read.status === "denied" || read.status === "error") return null;
  if (read.status === "pending") return { lead: attentionLead({ waiting: 0, danger: false, failed: [], denied: [], pending: true }), parts: [] };
  const { total, online, offline, attention } = read.counts;
  if (total === 0) return { lead: { text: "No hosts yet", tone: "muted" }, parts: [] };
  const lead = attentionLead({ waiting: attention, danger: false, failed: [], denied: [], pending: false, noun: NOUN });
  // One fact, the exception first: how many are gone, or that none is.
  const parts: VerdictPart[] = [{ text: offline > 0 ? `${offline} of ${total} offline` : `${online} of ${total} online`, tone: "muted" }];
  return { lead, parts };
}

/**
 * The Overview's "Needs you" list: at most one row per kind of thing waiting
 * on the operator, each with a count and a link to the page that owns it.
 * Every count comes from a query that page already reads and is computed
 * with that page's own rule, so the two never disagree.
 *
 * Version drift and stale credentials are deliberately left out: they are
 * maintenance, not something waiting on a person. So are accounts near quota
 * (Quota by engine and Accounts show them; nothing there waits on a person)
 * and unclaimed feedback reports (owner decisions 2026-12-04).
 *
 * Pure and import-free at runtime so `node --test` can load it.
 */

export type NeedsYouId = "approvals" | "agents" | "access" | "runner" | "accounts" | "resets" | "stops";

/**
 * One signal as the page can read it. `hidden`: this operator may not read
 * it, or the feature is off, so it is neither counted nor reported missing.
 * `denied`: the server refused the read (403) although the session claimed the
 * capability. It is named as "No access", never retried, and keeps the list
 * from claiming that nothing needs the operator.
 */
export type Source<T> =
  | { status: "hidden" }
  | { status: "denied" }
  | { status: "pending" }
  | { status: "error" }
  | { status: "ok"; value: T };

export interface NeedsYouInput {
  /** Hosts waiting for a temporary access approval. */
  approvals: Source<number>;
  /** Agents in the Chats list waiting on the operator's answer. */
  agents: Source<number>;
  /** Open per-host temporary access windows, and the fleet-wide window's deadline. */
  access: Source<{ windows: number; fleetUntil: string | null }>;
  /** Switched-on engines whose credential check is failing. */
  runner: Source<number>;
  /**
   * Accounts of switched-on engines whose login needs attention (sign-in needed or login failed).
   * `renew`: the id of the one listed account whose login needs renewal, when it is the only one
   * listed and the operator may sign in from the console; the row then opens its renewal
   * (`/accounts?login=<id>`).
   */
  accounts: Source<{ attention: number; renew?: number | null }>;
  /**
   * Claude banked resets of switched-on engines: expiring within 10 days (`firstExpiry`: the soonest
   * of those ends), and worth using now. Absent: hidden.
   */
  resets?: Source<{ expiring: number; useNow: number; firstExpiry?: string | null }>;
  /** Sessions stopped at a usage limit that wait for a resume or "Mark handled" (open quota stops). Absent: hidden. */
  stops?: Source<number>;
}

export type NeedsYouTone = "danger" | "warning" | "info";

export interface NeedsYouRow {
  id: NeedsYouId;
  count: number;
  /** The row's sentence, also the link's accessible name. */
  text: string;
  /** Secondary detail, e.g. the other parts of a combined row. */
  detail?: string;
  /** An instant the sentence continues with ("…, the first in 1 d 20 h"): the soonest banked reset to expire. */
  until?: string;
  /** Words before that instant: "the first" when several resets expire, absent for a single one ("…, in 8 d 12 h"). */
  untilLead?: string;
  /** Route inside the console, without the base path. */
  href: string;
  tone: NeedsYouTone;
}

export interface NeedsYouState {
  rows: NeedsYouRow[];
  /** Signals that could not be read: named, never shown as zero. */
  failed: { id: NeedsYouId; label: string }[];
  /** Signals the server refused to this operator: named, never retried. */
  denied: { id: NeedsYouId; label: string }[];
  /** Some signal has not answered yet. */
  pending: boolean;
  /** Every readable signal answered and none needs the operator. */
  calm: boolean;
}

export const NEEDS_YOU_LIMIT = 8;

/** Rows appear in this order: what expires or blocks someone first. */
const ORDER: readonly NeedsYouId[] = ["approvals", "agents", "access", "runner", "accounts", "resets", "stops"];

const SOURCE_LABEL: Record<NeedsYouId, string> = {
  approvals: "access requests",
  agents: "waiting agents",
  access: "temporary access",
  runner: "engine credentials",
  accounts: "accounts",
  resets: "banked resets",
  stops: "stopped sessions",
};

const HIDDEN: Source<never> = { status: "hidden" };
const sourceOf = (input: NeedsYouInput, id: NeedsYouId): Source<unknown> => (id === "stops" ? (input.stops ?? HIDDEN) : id === "resets" ? (input.resets ?? HIDDEN) : input[id]);

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

function row(id: NeedsYouId, input: NeedsYouInput): NeedsYouRow | null {
  switch (id) {
    case "approvals": {
      const source = input.approvals;
      if (source.status !== "ok" || source.value <= 0) return null;
      const n = source.value;
      return { id, count: n, tone: "warning", href: "/hosts?insecure=1", text: `${n} ${plural(n, "host is", "hosts are")} waiting for temporary access approval` };
    }
    case "agents": {
      const source = input.agents;
      if (source.status !== "ok" || source.value <= 0) return null;
      const n = source.value;
      return { id, count: n, tone: "warning", href: "/agents", text: `${n} ${plural(n, "agent is", "agents are")} waiting for your answer` };
    }
    case "access": {
      const source = input.access;
      if (source.status !== "ok") return null;
      const { windows, fleetUntil } = source.value;
      if (fleetUntil) {
        return {
          id, count: windows + 1, tone: "danger", href: "/hosts?insecure=1",
          text: windows > 0
            ? `Fleet-wide temporary access is open, plus ${windows} host ${plural(windows, "window", "windows")}`
            : "Fleet-wide temporary access is open",
        };
      }
      if (windows <= 0) return null;
      return { id, count: windows, tone: "warning", href: "/hosts?insecure=1", text: `${windows} temporary access ${plural(windows, "window is", "windows are")} open` };
    }
    case "runner": {
      const source = input.runner;
      if (source.status !== "ok" || source.value <= 0) return null;
      const n = source.value;
      return { id, count: n, tone: "danger", href: "/dashboard?tab=runner", text: `${n} ${plural(n, "engine fails", "engines fail")} the credential check` };
    }
    case "accounts": {
      const source = input.accounts;
      if (source.status !== "ok" || source.value.attention <= 0) return null;
      const { attention: n, renew } = source.value;
      const single = n === 1 && typeof renew === "number" && Number.isInteger(renew) && renew > 0;
      return { id, count: n, tone: "danger", href: single ? `/accounts?login=${renew}` : "/accounts", text: `${n} account ${plural(n, "sign-in needs", "sign-ins need")} attention` };
    }
    case "resets": {
      const source = input.resets ?? HIDDEN;
      if (source.status !== "ok") return null;
      const { expiring, useNow, firstExpiry = null } = source.value;
      if (expiring <= 0 && useNow <= 0) return null;
      const soon = expiring > 0 && `${expiring} banked ${plural(expiring, "reset expires", "resets expire")} within 10 days`;
      const now = useNow > 0 && `${useNow} banked ${plural(useNow, "reset is", "resets are")} worth using now`;
      const parts = [soon, now].filter((p): p is string => !!p);
      const href = "/accounts?engine=claude";
      return {
        id, count: Math.max(expiring, useNow), tone: expiring > 0 ? "warning" : "info", href,
        text: parts[0]!,
        ...(parts.length > 1 ? { detail: parts.slice(1).join(" · ") } : {}),
        ...(soon && firstExpiry ? { until: firstExpiry, ...(expiring > 1 ? { untilLead: "the first" } : {}) } : {}),
      };
    }
    case "stops": {
      const source = input.stops ?? HIDDEN;
      if (source.status !== "ok" || source.value <= 0) return null;
      const n = source.value;
      return { id, count: n, tone: "warning", href: "/accounts#quota-stops", text: `${n} ${plural(n, "session stopped", "sessions stopped")} at a usage limit ${plural(n, "waits", "wait")} for a resume` };
    }
  }
}

export function needsYou(input: NeedsYouInput): NeedsYouState {
  const rows = ORDER.map((id) => row(id, input)).filter((entry): entry is NeedsYouRow => entry !== null).slice(0, NEEDS_YOU_LIMIT);
  const failed = ORDER.filter((id) => sourceOf(input, id).status === "error").map((id) => ({ id, label: SOURCE_LABEL[id] }));
  const denied = ORDER.filter((id) => sourceOf(input, id).status === "denied").map((id) => ({ id, label: SOURCE_LABEL[id] }))
    // accounts and resets share one read; name the refused read once.
    .filter((entry, _, all) => !(entry.id === "resets" && all.some((other) => other.id === "accounts")));
  const pending = ORDER.some((id) => sourceOf(input, id).status === "pending");
  return { rows, failed, denied, pending, calm: rows.length === 0 && failed.length === 0 && denied.length === 0 && !pending };
}

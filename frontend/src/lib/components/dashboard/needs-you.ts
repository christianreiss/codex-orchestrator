/**
 * The Overview's "Needs you" list: at most one row per kind of thing waiting
 * on the operator, each with a count and a link to the page that owns it.
 * Every count comes from a query that page already reads and is computed
 * with that page's own rule, so the two never disagree.
 *
 * Version drift and stale credentials are deliberately left out: they are
 * maintenance, not something waiting on a person. So are accounts near quota
 * (Usage and Accounts show them; nothing there waits on a person)
 * and unclaimed feedback reports (owner decisions 2026-12-04), and open access:
 * it closes by itself when its time runs out, so it is plain status on Hosts
 * (operator decision C1, 2026-12-14). Work waiting for a fresh-start approval
 * and stuck wake-ups are listed only for an operator who may release them
 * (operator decision D-12, 2026-12-14). Board questions and decision points addressed to this
 * operator are the ninth signal (coordinator decision N5, 2026-12-15): the question waits for them.
 *
 * A signal this operator may read but not act on is no call to action: it
 * becomes a neutral notice ("1 agent is waiting for an operator") without a
 * tone, a glyph or a count, and the verdict does not count it (operator
 * decision D-8, 2026-12-14). `act` names those signals.
 *
 * Pure and import-free at runtime so `node --test` can load it.
 */
import type { Capability } from "../../auth/capabilities";

export type NeedsYouId = "approvals" | "agents" | "questions" | "keyRequests" | "freshStarts" | "runner" | "accounts" | "keys" | "resets" | "stops" | "wakes";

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
  /** Hosts asking for access (an access request waiting for Allow or Deny). */
  approvals: Source<number>;
  /** Agents in the Chats list waiting on the operator's answer. */
  agents: Source<number>;
  /**
   * Board questions and decision points waiting for this operator's answer: the board inbox's
   * `counts.waiting_for_you` (design D8, coordinator decision N5). Absent: hidden (no
   * `projects.participate`, or the board module is off).
   */
  questions?: Source<number>;
  /** App keys agents ask for (`GET /admin/api-key-requests`): an agent waits for each. Absent: hidden. */
  keyRequests?: Source<number>;
  /** Whether the credential check service runs (`runner-state.ts` `runnerHealth`). */
  runner: Source<"ready" | "unavailable" | "unconfigured" | "none">;
  /**
   * Accounts of switched-on engines whose login needs attention (sign-in needed or login failed).
   * `renew`: the id of the one listed account whose login needs renewal, when it is the only one
   * listed and the operator may sign in from the console; the row then opens its renewal
   * (`/accounts?login=<id>`). `engine`: the first listed engine in Accounts tab order; the row
   * otherwise opens that tab (`/accounts?engine=<engine>`), whose caption and the other tabs'
   * captions name the accounts.
   */
  accounts: Source<{ attention: number; renew?: number | null; engine?: string | null }>;
  /**
   * App keys whose requests this server refuses (`api-keys/key-refusals.ts` `keysSignal`), and the
   * name when it is only one (operator request 2026-12-28). Absent: hidden.
   */
  keys?: Source<{ refused: number; name: string | null }>;
  /**
   * Claude banked resets of switched-on engines the server advises spending: now (`useNow`) or in
   * a recommended window (`inWindow`). Absent: hidden.
   */
  resets?: Source<{ useNow: number; inWindow: number }>;
  /** Sessions stopped at a usage limit that wait for a resume or "Mark handled" (open quota stops). Absent: hidden. */
  stops?: Source<number>;
  /**
   * Work settled because its native transcript is gone, waiting for an operator's one fresh-start
   * approval (`GET /admin/agent-messaging/state` `needs_fresh_start`). Absent: hidden.
   */
  freshStarts?: Source<number>;
  /**
   * Wake-ups stuck until an operator acts: stopped after repeated failed recoveries, or blocked by
   * their own configuration (`GET /admin/schedules` `needs_operator`). Absent: hidden.
   */
  wakes?: Source<number>;
  /**
   * Whether this operator may act on each signal (`NEEDS_YOU_ACTION`). `false`: a waiting signal
   * becomes a neutral notice instead of a row. Absent: may act.
   */
  act?: Partial<Record<NeedsYouId, boolean>>;
}

/**
 * The capability that acts on each signal (D-8): answering an access request, answering an agent,
 * fixing the server's credential check, renewing a sign-in, changing who answers an app key, using a
 * banked reset, resuming a stopped session, approving a fresh start, repairing a wake-up.
 */
export const NEEDS_YOU_ACTION: Record<NeedsYouId, Capability> = {
  approvals: "hosts.activate_insecure",
  agents: "agent_portal.manage",
  questions: "projects.participate",
  keyRequests: "keys.manage",
  freshStarts: "agent_messaging.manage",
  runner: "settings.manage",
  accounts: "auth.login",
  keys: "keys.manage",
  resets: "auth.login",
  stops: "agent_messaging.manage",
  wakes: "agent_messaging.manage",
};

/** A signal waiting on someone with a capability this operator lacks: words only, linking to its page. */
export interface NeedsYouNotice {
  id: NeedsYouId;
  text: string;
  href: string;
}

export type NeedsYouTone = "danger" | "warning" | "info";

export interface NeedsYouRow {
  id: NeedsYouId;
  count: number;
  /** The row's sentence, also the link's accessible name. */
  text: string;
  /** Secondary detail, e.g. the other parts of a combined row. */
  detail?: string;
  /** Route inside the console, without the base path. */
  href: string;
  tone: NeedsYouTone;
}

export interface NeedsYouState {
  rows: NeedsYouRow[];
  /** Signals waiting on an operator who may act, when this one may not (D-8): never counted. */
  notices: NeedsYouNotice[];
  /** Signals that could not be read: named, never shown as zero. */
  failed: { id: NeedsYouId; label: string }[];
  /** Signals the server refused to this operator: named, never retried. */
  denied: { id: NeedsYouId; label: string }[];
  /** Some signal has not answered yet. */
  pending: boolean;
  /** Every readable signal answered and none needs the operator. */
  calm: boolean;
}

export const NEEDS_YOU_LIMIT = 11;

/** Rows appear in this order: what expires or blocks someone first. */
const ORDER: readonly NeedsYouId[] = ["approvals", "agents", "questions", "keyRequests", "freshStarts", "runner", "accounts", "keys", "resets", "stops", "wakes"];

const SOURCE_LABEL: Record<NeedsYouId, string> = {
  approvals: "access requests",
  agents: "waiting agents",
  questions: "project questions",
  keyRequests: "key requests",
  runner: "the credential runner",
  accounts: "accounts",
  keys: "app keys",
  resets: "banked resets",
  stops: "stopped sessions",
  freshStarts: "fresh-start approvals",
  wakes: "wake-ups",
};

const HIDDEN: Source<never> = { status: "hidden" };
const sourceOf = (input: NeedsYouInput, id: NeedsYouId): Source<unknown> => input[id] ?? HIDDEN;

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

function row(id: NeedsYouId, input: NeedsYouInput): NeedsYouRow | null {
  switch (id) {
    case "approvals": {
      const source = input.approvals;
      if (source.status !== "ok" || source.value <= 0) return null;
      const n = source.value;
      return { id, count: n, tone: "warning", href: "/hosts?insecure=1", text: `${n} ${plural(n, "host is", "hosts are")} asking for access` };
    }
    case "agents": {
      const source = input.agents;
      if (source.status !== "ok" || source.value <= 0) return null;
      const n = source.value;
      return { id, count: n, tone: "warning", href: "/agents", text: `${n} ${plural(n, "agent needs", "agents need")} you` };
    }
    case "questions": {
      const source = input.questions ?? HIDDEN;
      if (source.status !== "ok" || source.value <= 0) return null;
      const n = source.value;
      return { id, count: n, tone: "warning", href: "/project-questions", text: `${n} ${plural(n, "question waits", "questions wait")} for your answer` };
    }
    case "keyRequests": {
      const source = input.keyRequests ?? HIDDEN;
      if (source.status !== "ok" || source.value <= 0) return null;
      const n = source.value;
      return { id, count: n, tone: "warning", href: "/api-keys", text: `${n} ${plural(n, "agent asks", "agents ask")} for an API key` };
    }
    case "runner": {
      const source = input.runner;
      // Only a configured check that cannot run waits on someone. Not configured is how this
      // installation is set up: the Fleet band says so in words, and Needs you stays calm.
      if (source.status !== "ok" || source.value !== "unavailable") return null;
      return { id, count: 1, tone: "danger", href: "/dashboard#runner", text: "The credential check cannot run: new credentials cannot be stored" };
    }
    case "accounts": {
      const source = input.accounts;
      if (source.status !== "ok" || source.value.attention <= 0) return null;
      const { attention: n, renew, engine = null } = source.value;
      const single = n === 1 && typeof renew === "number" && Number.isInteger(renew) && renew > 0;
      const href = single ? `/accounts?login=${renew}` : engine ? `/accounts?engine=${engine}` : "/accounts";
      return { id, count: n, tone: "danger", href, text: `${n} account ${plural(n, "sign-in needs", "sign-ins need")} attention` };
    }
    case "keys": {
      const source = input.keys ?? HIDDEN;
      if (source.status !== "ok" || source.value.refused <= 0) return null;
      const { refused: n, name } = source.value;
      return { id, count: n, tone: "danger", href: "/api-keys", text: n === 1 && name ? `Requests with the app key ${name} are refused` : `Requests with ${n} app ${plural(n, "key", "keys")} are refused` };
    }
    case "resets": {
      const source = input.resets ?? HIDDEN;
      if (source.status !== "ok") return null;
      const { useNow, inWindow } = source.value;
      if (useNow <= 0 && inWindow <= 0) return null;
      const now = useNow > 0 && `${useNow} banked ${plural(useNow, "reset is", "resets are")} worth using now`;
      const later = inWindow > 0 && `${inWindow} banked ${plural(inWindow, "reset is", "resets are")} worth using in ${plural(inWindow, "its", "their")} window`;
      const parts = [now, later].filter((p): p is string => !!p);
      return {
        id, count: useNow + inWindow, tone: "warning", href: "/accounts?engine=claude",
        text: parts[0]!,
        ...(parts.length > 1 ? { detail: parts.slice(1).join(" · ") } : {}),
      };
    }
    case "stops": {
      const source = input.stops ?? HIDDEN;
      if (source.status !== "ok" || source.value <= 0) return null;
      const n = source.value;
      return { id, count: n, tone: "warning", href: "/accounts#quota-stops", text: `${n} ${plural(n, "session stopped", "sessions stopped")} at a usage limit ${plural(n, "waits", "wait")} for a resume` };
    }
    case "freshStarts": {
      const source = input.freshStarts ?? HIDDEN;
      if (source.status !== "ok" || source.value <= 0) return null;
      const n = source.value;
      return { id, count: n, tone: "warning", href: "/agent-messaging?view=deliveries&needs=fresh_start", text: `${n} work ${plural(n, "item waits", "items wait")} for a fresh-start approval` };
    }
    case "wakes": {
      const source = input.wakes ?? HIDDEN;
      if (source.status !== "ok" || source.value <= 0) return null;
      const n = source.value;
      return { id, count: n, tone: "warning", href: "/schedules", text: `${n} ${plural(n, "wake-up is", "wake-ups are")} stuck until you act` };
    }
  }
}

/** The neutral words for a signal this operator may read but not act on (D-8). */
function noticeText(entry: NeedsYouRow): string {
  const n = entry.count;
  switch (entry.id) {
    case "approvals": return `${n} ${plural(n, "host is", "hosts are")} asking an operator for access`;
    case "agents": return `${n} ${plural(n, "agent is", "agents are")} waiting for an operator`;
    case "questions": return `${n} ${plural(n, "question waits", "questions wait")} for an operator's answer`;
    case "keyRequests": return `${n} API key ${plural(n, "request waits", "requests wait")} for an operator`;
    case "runner": return "The credential check cannot run until an operator fixes it";
    case "accounts": return `${n} account ${plural(n, "sign-in waits", "sign-ins wait")} for an operator`;
    case "keys": return `${n} app ${plural(n, "key", "keys")} with refused requests ${plural(n, "waits", "wait")} for an operator`;
    case "resets": return `${n} banked ${plural(n, "reset waits", "resets wait")} for an operator to use ${plural(n, "it", "them")}`;
    case "stops": return `${n} ${plural(n, "session stopped", "sessions stopped")} at a usage limit ${plural(n, "waits", "wait")} for an operator`;
    case "freshStarts": return `${n} work ${plural(n, "item waits", "items wait")} for an operator's fresh-start approval`;
    case "wakes": return `${n} ${plural(n, "wake-up waits", "wake-ups wait")} for an operator`;
  }
}

export function needsYou(input: NeedsYouInput): NeedsYouState {
  const waiting = ORDER.map((id) => row(id, input)).filter((entry): entry is NeedsYouRow => entry !== null);
  const mayAct = (entry: NeedsYouRow) => input.act?.[entry.id] !== false;
  const rows = waiting.filter(mayAct).slice(0, NEEDS_YOU_LIMIT);
  const notices = waiting.filter((entry) => !mayAct(entry)).map((entry) => ({ id: entry.id, text: noticeText(entry), href: entry.href }));
  const failed = ORDER.filter((id) => sourceOf(input, id).status === "error").map((id) => ({ id, label: SOURCE_LABEL[id] }));
  const denied = ORDER.filter((id) => sourceOf(input, id).status === "denied").map((id) => ({ id, label: SOURCE_LABEL[id] }))
    // accounts and resets share one read; name the refused read once.
    .filter((entry, _, all) => !(entry.id === "resets" && all.some((other) => other.id === "accounts")));
  const pending = ORDER.some((id) => sourceOf(input, id).status === "pending");
  return { rows, notices, failed, denied, pending, calm: rows.length === 0 && failed.length === 0 && denied.length === 0 && !pending };
}

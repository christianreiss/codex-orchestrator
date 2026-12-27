/**
 * What the account list and the account's sheet both say about one account, worked out once from the
 * words of `account-state.ts`. Pure, so `node --test` can load it.
 */
import type { ProviderAccount } from "../../api/accounts";
import type { SignInExpiry } from "./credential-check";
import {
  atLimitWarns, bankedCell, displayName, earlyResetWindows, isNearQuota, isStranded, quotaExhausted, renewalState, rowStatus, serverReadNote,
  sessionsText, usageCells, usageSilenceText, usageSilenceWarns, type AccountStatus, type RowStatus,
} from "./account-state";

/** The one step that repairs a sign-in; null when it works, settles by itself, or only a host can renew it. */
export type Remedy = "sign-in" | "verify" | null;

/** One piece of the row's second line, with a live dot or its tone's glyph before it. */
export interface StatePart {
  key: "sign-in" | "usage" | "login" | "banked" | "idle";
  text: string;
  tone: "danger" | "warning" | "muted";
  live?: boolean;
  /** The exact time behind the words. */
  at?: string | null;
}

export interface AccountFacts {
  name: string;
  email: string | null;
  row: RowStatus;
  status: AccountStatus;
  /** A failed or unproven sign-in somebody has to look at. */
  problem: boolean;
  /** A sign-in that still works but ends soon, or has just ended. Null beside a `problem`: one remedy, said once. */
  ends: SignInExpiry | null;
  remedy: Remedy;
  /** The only room left in the pool, out of reach until its sign-in is checked. */
  stranded: boolean;
  parts: StatePart[];
  cells: ReturnType<typeof usageCells>;
  refused: ReturnType<typeof quotaExhausted>;
  /** No other account of the engine has room while this one is at its limit. */
  limitWarns: boolean;
  stale: boolean;
  /** A host whose sessions report no usage, so the readings lag behind. */
  silence: { text: string; warns: boolean } | null;
  banked: ReturnType<typeof bankedCell>;
  /** The windows that were reset off schedule in the last day. */
  early: Set<"short" | "long">;
  where: string;
  readNote: string | null;
  emulatedNote: string | null;
  nearQuotaNote: string;
}

export interface FactsContext {
  engineOn: boolean;
  hostNames: ReadonlyMap<number, string>;
  /** High, but another usable account of the engine has headroom. */
  poolCovered: boolean;
  /** The accounts of the same engine. */
  peers: readonly ProviderAccount[];
  /** The engine's sign-in that is about to end, whosever it is. */
  expiry?: SignInExpiry | null;
}

/**
 * A sign-in the provider refused needs a new sign-in; one that is only unproven is checked again. The
 * check repeats the server's renewal, so it cannot help once the refresh token itself is spent, and it
 * is not offered while a session may still hold the token.
 */
export function signInRemedy(account: ProviderAccount, status: AccountStatus, stranded: boolean): Remedy {
  if (status.signIn) return "sign-in";
  if (stranded) return "verify";
  if (status.tone !== "warning") return null;
  const failure = renewalState(account) === "failed" ? account.renewal?.failure?.code : null;
  if (failure && failure !== "runner_unavailable") return "sign-in";
  return account.sessions.length ? null : "verify";
}

function emulationNote(account: ProviderAccount): string | null {
  const short = account.quota_snapshot?.short;
  if (account.quota_snapshot?.emulation.enabled && !account.quota_policy?.unlimited && short?.source !== "emulated" && typeof account.usage.short_used_percent !== "number")
    return "Emulated quota unavailable: waiting for reliable weekly observations.";
  return short?.source === "emulated" && short.status === "stale" ? "Emulated quota stale: work allowed." : null;
}

/** The row's second line: what somebody has to do first, then what the account is doing. A sign-in that works is not mentioned. */
function stateParts(row: RowStatus, ends: SignInExpiry | null, limitWarns: boolean, banked: ReturnType<typeof bankedCell>): StatePart[] {
  const { login, usage } = row;
  const parts: StatePart[] = [];
  const loud = login.tone === "danger" || login.tone === "warning";
  if (loud) parts.push({ key: "sign-in", text: login.label, tone: login.tone as "danger" | "warning" });
  else if (ends) parts.push({ key: "sign-in", text: ends.text, tone: ends.tone, at: ends.at });
  if (usage) parts.push({ key: "usage", text: usage.label, tone: usage.kind === "at_limit" && limitWarns ? "warning" : "muted", live: usage.kind === "active" });
  // "In use" already says that its sign-in is in use.
  if (!loud && login.label !== "OK" && !(usage?.kind === "active" && login.label === "Sign-in in use")) parts.push({ key: "login", text: login.label, tone: "muted" });
  if (!parts.length) parts.push({ key: "idle", text: "Idle", tone: "muted" });
  // Banked resets are news only when the server advises spending one; else they are spare quota.
  if (banked?.action) parts.push({ key: "banked", text: `${banked.action.word === "Use now" ? "Use a banked reset now" : "Use a banked reset"}`, tone: "warning" });
  else if (banked && banked.tone !== "muted") parts.push({ key: "banked", text: banked.text.replace(/ (resets?)$/, " banked $1"), tone: "muted" });
  return parts;
}

export function accountFacts(account: ProviderAccount, context: FactsContext, now = Date.now()): AccountFacts {
  const { engineOn, hostNames, poolCovered, peers } = context;
  const stranded = engineOn && peers.length > 0 && account.state === "enabled" && isStranded(account, peers, now);
  const row = rowStatus(account, engineOn, hostNames, poolCovered, now, stranded);
  const problem = row.login.tone === "danger" || row.login.tone === "warning";
  const ends = !problem && account.state !== "removing" && context.expiry?.account?.id === account.id ? context.expiry : null;
  const limitWarns = atLimitWarns(account, peers, now);
  const banked = bankedCell(account, now);
  const silence = usageSilenceText(account, hostNames, now);
  return {
    name: displayName(account),
    email: account.provider_email ?? account.email ?? null,
    row,
    status: row.login,
    problem,
    ends,
    remedy: account.state === "removing" || !engineOn ? null : ends ? "sign-in" : signInRemedy(account, row.login, stranded),
    stranded,
    parts: stateParts(row, ends, limitWarns, banked),
    cells: usageCells(account, now),
    refused: quotaExhausted(account, now),
    limitWarns,
    stale: account.usage.stale && account.engine !== "grok",
    silence: silence ? { text: silence, warns: usageSilenceWarns(account, peers, now) } : null,
    banked,
    early: earlyResetWindows(account, now),
    where: sessionsText(account, hostNames),
    readNote: serverReadNote(account),
    emulatedNote: emulationNote(account),
    nearQuotaNote: isNearQuota(account) ? (poolCovered ? "Near quota; other accounts of this engine have headroom." : "Near quota.") : "",
  };
}

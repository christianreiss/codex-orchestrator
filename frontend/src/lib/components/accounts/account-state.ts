/**
 * Plain-language state of a provider account, derived from the API row.
 *
 * Pure and import-free at runtime (type imports are erased) so `node --test`
 * can load it. Thresholds are stated once here and echoed in the stat strip
 * hints: an account "needs attention" when its login or verification is
 * broken, and is "near quota" when either usage window reaches 80%. Totals
 * judge an engine with several usable accounts as a pool: its high accounts
 * count only when no usable account has headroom (`nearQuotaCounted`).
 */
import type { BankedResetAdvice, BankedResetGrant, BankedResetKind, BankedResets, ProviderAccount } from "../../api/accounts";
import type { Engine } from "../../constants/engines";
// The rules (who needs attention, what is near quota, how accounts are pooled and ordered) live
// once, in the API's import-free account-view module, which also serves the Android companion.
// This file keeps their names and adds the words.
import * as rules from "../../../../../api/src/services/account-view.ts";

export const NEAR_QUOTA_PERCENT = rules.NEAR_QUOTA_PERCENT;
/** The usage bar level (`UsageCell.svelte`): ok, warn or critical, none without a reading. */
export const usageLevel = rules.usageLevel;
/** A provider window that is used up (at or over 100 %): the cell says "At limit" instead of the reset. */
export function windowFull(used: number | null | undefined): boolean {
  return typeof used === "number" && used >= 100;
}

export type LoginHealth = NonNullable<ProviderAccount["login_health"]>;

/** Badge tone of the one status a row shows: the words carry the meaning, the tone only supports it (VIS-4). */
export type AccountTone = "success" | "warning" | "danger" | "neutral";

/** A time that belongs to a status explanation ("Checked 3 days ago"), shown through `Timestamp`. */
export interface StatusTime {
  label: string;
  at: string;
}

export interface AccountStatus {
  tone: AccountTone;
  /** The one badge: "Sign-in OK", "Sign-in not checked", "Sign-in needed", … */
  label: string;
  /** The explanation for the tooltip and the detail row, in full sentences. */
  detail: string;
  times: StatusTime[];
  /** Only a new sign-in helps: the row offers "Sign in…". */
  signIn: boolean;
}

/** The info badge beside the status while a drain steers the account. */
export interface DrainBadge {
  label: string;
  detail: string;
  times: StatusTime[];
}

/** A drain that still steers the account (running or handing back); an ended one is only on record. */
export const liveDrain = (account: Pick<ProviderAccount, "drain">): NonNullable<ProviderAccount["drain"]> | null =>
  rules.liveDrain(account) as NonNullable<ProviderAccount["drain"]> | null;

/** Loaded on purpose: a running drain is not a quota warning. */
export const isDraining = (account: Pick<ProviderAccount, "drain">): boolean => rules.isDraining(account);

const DRAIN_ENDED: Record<NonNullable<NonNullable<ProviderAccount["drain"]>["ended_reason"]>, string> = {
  target_reached: "target reached",
  provider_limit: "the provider's usage limit",
  window_reset: "weekly reset",
  account_unusable: "account no longer usable",
  stopped: "stopped",
  superseded: "replaced by a drain of another account",
};
export const drainEndText = (reason: NonNullable<ProviderAccount["drain"]>["ended_reason"]): string => (reason ? DRAIN_ENDED[reason] : "ended");

type Drain = NonNullable<ProviderAccount["drain"]>;

/** Why a waiting drain takes no work, in words (older servers send no reason: the 5-hour window). */
export function drainWaitingText(drain: Pick<Drain, "waiting_reason" | "waiting_until">): string {
  switch (drain.waiting_reason) {
    case "no_reading": return "waiting for a current weekly reading";
    case "provider_limit": return "waiting: the provider refused a turn";
    case "ceiling": return "waiting: at the pool's hand-over ceiling";
    default: return "waiting for the 5-hour window";
  }
}

/** The other account of the same engine whose drain is running: starting a drain here ends it. */
export function runningDrainElsewhere(account: Pick<ProviderAccount, "id" | "engine">, accounts: readonly ProviderAccount[]): ProviderAccount | null {
  return accounts.find((other) => other.id !== account.id && other.engine === account.engine && other.drain?.state === "active") ?? null;
}

/** The ended drain's one line for a day after it ("Drain ended: target reached"), or null. */
export function drainEndedNote(account: Pick<ProviderAccount, "drain">): { text: string; at: string | null } | null {
  const drain = account.drain;
  return drain?.state === "ended" ? { text: `Drain ended: ${drainEndText(drain.ended_reason)}`, at: drain.ended_at } : null;
}

/**
 * Whether running sessions of this engine switch accounts live: Claude always,
 * any other engine once its live switching is on (`liveSwitch` from
 * `GET /admin/accounts/live-switch/:engine`; unknown is off). Such an engine
 * gets "Where sessions run" on Accounts (D-18).
 */
export const switchesLive = (engine: Engine, liveSwitch: boolean | null | undefined): boolean => engine === "claude" || liveSwitch === true;

/**
 * Whether a drain moves running sessions of this engine (every drain pulls
 * since 2026-11-30): only where they switch live (`switchesLive`). Without it
 * only new sessions come to the drained account.
 */
export const drainMovesRunning = switchesLive;

/**
 * Why "Drain…" cannot be used on this account, or null when it can. A new drain on an account the
 * provider refused at its weekly limit is refused by the server (409 `account_drain_provider_limit`),
 * so the action says so up front; changing a running drain stays open.
 */
export function drainUnavailable(account: ProviderAccount, now = Date.now()): string | null {
  if (account.drain_max_percent === undefined) return "This server does not offer account drains";
  if (account.drain_max_percent === null)
    return account.usage.current_window?.period === "monthly" ? "Drains need a weekly limit; this account has a monthly one" : "Drains need a weekly limit; none is known for this account";
  if (account.state !== "enabled" || account.verification_state !== "verified") return "Only an enabled, verified account can be drained";
  if (account.quota_policy?.unlimited) return "An unlimited account has no usage to drain";
  const refused = quotaExhausted(account, now);
  if (refused?.window === "long" && !isDraining(account)) return weeklyLimitText(displayName(account), refused.until, now);
  return null;
}

/** "Buffies is at its weekly limit until 21:00; a drain can start after the reset" (409 `account_drain_provider_limit`). */
export const weeklyLimitText = (name: string, until: string, now = Date.now()): string =>
  `${name} is at its weekly limit until ${backTime(until, now)}; a drain can start after the reset`;

/**
 * The message for a drain start the server refused because the provider refused the account at its
 * weekly limit (409 `account_drain_provider_limit`, `until` in the body), or null for any other error.
 */
export function drainRefusedMessage(error: unknown, name: string, now = Date.now()): string | null {
  if (!error || typeof error !== "object") return null;
  const e = error as { code?: unknown; body?: unknown };
  if (e.code !== "account_drain_provider_limit") return null;
  const until = (e.body && typeof e.body === "object" ? (e.body as { until?: unknown }).until : null);
  return typeof until === "string" && Number.isFinite(Date.parse(until))
    ? `${weeklyLimitText(name, until, now)}. Nothing changed; a running drain of another account goes on.`
    : `${name} is at its weekly limit; a drain can start after the reset. Nothing changed; a running drain of another account goes on.`;
}

/** The refusal marker, while it still holds the account back (`window`: which limit, null when unknown). */
export const quotaExhausted = (account: Pick<ProviderAccount, "quota_exhausted">, now = Date.now()): { until: string; window: "short" | "long" | null } | null =>
  rules.quotaExhausted(account, now);

/** A refused account warns only when no other usable account of its engine has room (C1; shared `atLimitWarns`). */
export const atLimitWarns = (account: ProviderAccount, accounts: readonly ProviderAccount[], now = Date.now()): boolean => rules.atLimitWarns(account, accounts, now);

/**
 * When a refused account is back, in the local clock: "21:00" within 20 hours, else with the day
 * ("Wed 21:00"), so a weekly reset a day out never reads like today (status-terms `account_now.at_limit`).
 */
export function backTime(iso: string, now = Date.now()): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return iso;
  const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(at);
  if (at - now < 20 * 3_600_000) return time;
  return `${new Intl.DateTimeFormat(undefined, { weekday: "short" }).format(at)} ${time}`;
}

/** The usage word of an account the provider refused: "At limit · back 21:00" (status-terms `account_now.at_limit`). */
export const atLimitText = (until: string, now = Date.now()): string => `At limit · back ${backTime(until, now)}`;

/** "In use · 1 session", "In use · 6 sessions" (status-terms `account_now.in_use`): several accounts can carry sessions at once. */
export const inUseText = (count: number): string => `In use · ${count} ${count === 1 ? "session" : "sessions"}`;

/**
 * The newest reading's age when it is old (`usage.stale`): "95% weekly, read 2 days ago", for the
 * window the refusal names (the weekly one when unknown); "" when the reading is current or absent.
 */
export function staleReadingText(account: ProviderAccount, window: "short" | "long" | null, now = Date.now()): string {
  if (!account.usage.stale || account.engine === "grok") return "";
  const value = window === "short" ? account.usage.short_used_percent : account.usage.weekly_used_percent;
  const age = readingAge(account.usage.fetched_at, now);
  if (typeof value !== "number" || !age) return "";
  return `${Math.round(value)}% ${window === "short" ? "in the 5-hour window" : "weekly"}, read ${age}`;
}

/** Real hosts whose sessions use the account without usage reports (shared `silentUsageHosts`, Claude only). */
export const silentUsageHosts = (account: ProviderAccount, now = Date.now()): number[] => rules.silentUsageHosts(account, now);
/** The silence warns only when a running drain or the pool's only candidate leans on the reading (shared `usageSilenceWarns`). */
export const usageSilenceWarns = (account: ProviderAccount, accounts: readonly ProviderAccount[], now = Date.now()): boolean => rules.usageSilenceWarns(account, accounts, now);

/** "tower-werkstatt.docker01.uggs.io" → "tower-werkstatt": the host's own name, short enough for a row. */
const shortHost = (fqdn: string): string => fqdn.split(".")[0] || fqdn;

/**
 * "tower-werkstatt reports no usage; readings may be behind" for the hosts whose sessions have run
 * on the account for 2 hours without any reading of it, or "" when there are none.
 */
export function usageSilenceText(account: ProviderAccount, hostNames: ReadonlyMap<number, string>, now = Date.now()): string {
  const hosts = silentUsageHosts(account, now).map((id) => shortHost(hostNames.get(id) ?? `host #${id}`));
  if (!hosts.length) return "";
  const list = hosts.length === 1 ? hosts[0] : `${hosts.slice(0, -1).join(", ")} and ${hosts[hosts.length - 1]}`;
  return `${list} ${hosts.length === 1 ? "reports" : "report"} no usage; readings may be behind`;
}

/** Highest usage percent across the windows an account reports, or null. */
export const peakUsage = (account: ProviderAccount): number | null => rules.peakUsage(account);

export const isNearQuota = (account: ProviderAccount): boolean => rules.isNearQuota(account);

/** Enabled and verified: the account can take new sessions and live switches. */
export const isUsable = (account: ProviderAccount): boolean => rules.isUsable(account);

/**
 * The server's pool score as used (same rule as live switching, without the quota reserve), or the
 * highest window when it is absent. What is shown as used; `reservedScore` is what the rules compare.
 */
export const poolScore = (account: ProviderAccount): number | null => rules.poolScore(account);

/**
 * The quota reserve that counts now: points kept for the operator's own use, 0 while an overdrive
 * drain suspends it (0 without one or from an older server). The reserve editor reads `configuredReserve`.
 */
export const reservePercent = (account: Pick<ProviderAccount, "pool" | "reserve_percent">): number =>
  account.pool?.reserve_percent ?? account.reserve_percent ?? 0;

/** The reserve is being released ahead of the weekly reset: `reservePercent` is below `configuredReserve`. */
export const reserveReleasing = (account: Pick<ProviderAccount, "pool" | "reserve_releasing">): boolean =>
  account.reserve_releasing ?? account.pool?.reserve_releasing ?? false;

/** The configured quota reserve, also while an overdrive drain suspends it. */
export const configuredReserve = (account: Pick<ProviderAccount, "pool" | "reserve_percent">): number =>
  account.reserve_percent ?? account.pool?.reserve_percent ?? 0;

/** The pool score the rules compare: what is used plus the quota reserve (at most 100). */
export const reservedScore = (account: ProviderAccount): number | null => rules.reservedScore(account);

/** A pool score in words: "87%", or "no reading yet" (never shown as 0%). */
export function scoreText(account: ProviderAccount): string {
  const score = poolScore(account);
  return score === null ? "no reading yet" : `${Math.round(score)}%`;
}

/**
 * Whether a window the account was read in has reset since that reading: its figure no longer says
 * anything about now, and the server scores the window as no reading until a new one arrives.
 */
export const resetPassed = (account: Pick<ProviderAccount, "usage">, now = Date.now()): boolean => rules.resetPassed(account, now);

/** Why an account has no pool score: read once, but a reset passed since; or never read. */
export const unreadText = (account: ProviderAccount, now = Date.now()): string =>
  rules.unreadText(account, now) === "reset_passed" ? "not read since its reset" : "no reading yet";

const SERVER_READ_WORDS: Record<NonNullable<ProviderAccount["usage"]["server_read"]>["outcome"], string> = {
  read: "",
  no_window: "Anthropic's answer carried no current window",
  access_expired: "its access token has expired, and a usage read never spends the refresh token",
  no_credentials: "there is no verified sign-in to read it with",
  rejected: "Anthropic refused its access token",
  unavailable: "Anthropic did not answer; the server tries again later",
};

/**
 * The usage tooltip line about the server's own read (Claude): that the reading came from it, or why
 * it could not read the account after its reset. Null when neither applies.
 */
export function serverReadNote(account: Pick<ProviderAccount, "usage">): string | null {
  const code = rules.serverReadNote(account);
  if (!code) return null;
  if (code === "read_by_server") return "Read by the server from Anthropic after the reset; no session had reported since.";
  return `Not read since the reset: ${SERVER_READ_WORDS[code as keyof typeof SERVER_READ_WORDS]}.`;
}

/** A usable account below the near-quota level. No reading yet counts as unused, as in the server policy. */
export const hasHeadroom = (account: ProviderAccount): boolean => rules.hasHeadroom(account);

/** One engine's accounts judged together, the way agents are advised (`poolRecommendation`). */
export interface EnginePool {
  engine: ProviderAccount["engine"];
  accounts: ProviderAccount[];
  usable: ProviderAccount[];
  /** More than one usable account: the engine's quota is judged as a pool. */
  pooled: boolean;
  /** Usable accounts with headroom. */
  headroom: ProviderAccount[];
  /** Accounts at or above the near-quota level (the per-row "Near quota"). */
  high: ProviderAccount[];
  /** The usable account with the lowest score among those whose login is OK and that have a reading, or null. */
  best: ProviderAccount | null;
  /** Usable accounts whose login is OK but whose usage is unknown now (never read, or a reset passed since). */
  unread: ProviderAccount[];
  /** Near quota as an engine: for a pool only when no usable account has headroom. */
  nearQuota: boolean;
  /** Accounts whose login or verification is broken. */
  attention: ProviderAccount[];
  /**
   * Enabled accounts whose access token expired and whose renewal by the server failed: no switch
   * target until Verify proves them (`loginUnchecked`, 2026-12-15). A planned or pending renewal and
   * other unproven logins heal by themselves and are not counted.
   */
  unchecked: ProviderAccount[];
  /**
   * Accounts with room whose sign-in is not proven while no proven account has room: the pool is
   * stranded until one is checked, and agents are told to pause. Part of `unchecked` (2026-12-15).
   */
  stranded: ProviderAccount[];
  /** Accounts with a running drain, for the group header. */
  draining: ProviderAccount[];
  /** Mean short / weekly window over the usable accounts reporting it, rounded; null when none does. */
  avgShort: number | null;
  avgWeekly: number | null;
  /** Usable accounts with any current reading. */
  reporting: number;
  /** Usable accounts behind each average (its coverage). */
  shortReporting: number;
  weeklyReporting: number;
}

/** The warning words for `pool.unchecked` (a failed renewal), on Accounts and on the Overview: "1 not usable as a switch target". */
export const notSwitchTargetsText = (n: number): string => `${n} not usable as ${n === 1 ? "a switch target" : "switch targets"}`;

// The rows pass through untouched, so the server's pools hold the console's own account objects.
export const enginePools = (accounts: readonly ProviderAccount[], now = Date.now()): EnginePool[] =>
  rules.enginePools(accounts, now) as unknown as EnginePool[];

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The header tooltip: both averages with their coverage, and which accounts least-used leaves out. */
export function poolDetailText(pool: EnginePool): string {
  const of = pool.usable.length;
  const lines: string[] = [];
  if (pool.avgShort !== null) lines.push(`5-hour average ${pool.avgShort}% over ${pool.shortReporting} of ${of} usable accounts.`);
  if (pool.avgWeekly !== null) lines.push(`Weekly average ${pool.avgWeekly}% over ${pool.weeklyReporting} of ${of} usable accounts.`);
  const left = pool.usable.filter((account) => loginHealthOf(account) !== "ok");
  const inUse = left.filter((account) => loginInUse(account));
  const notOk = left.filter((account) => !loginInUse(account));
  if (notOk.length) lines.push(`Least used leaves out ${notOk.map(displayName).join(", ")}: sign-in not OK.`);
  if (inUse.length) lines.push(`Least used leaves out ${inUse.map(displayName).join(", ")}: sign-in in use, not proven right now.`);
  if (pool.unread.length) lines.push(`No current reading for ${pool.unread.map(displayName).join(", ")}: unknown until one arrives, never counted as its old figure or as 0%.`);
  return lines.join(" ");
}

/** One upcoming quota reset of a pool account: when that account gets capacity back. */
export interface PoolReset {
  account: ProviderAccount;
  /** `period` is Grok's one billing window (weekly or monthly). */
  window: "short" | "weekly" | "period";
  at: string;
  /** "4 days", "1 day 14 hours", "8 hours 40 minutes" or "40 minutes" from now (`untilPrecise`). */
  in: string;
}

/**
 * How long until `at`, in words and graded by distance (2026-12-10): "40 minutes" under an hour,
 * "8 hours 40 minutes" under a day, "1 day 14 hours" under two days, then whole days ("4 days",
 * rounded). Precise where it matters for the next hours; the exact time stays in the tooltip.
 */
export function untilPrecise(at: number, now = Date.now()): string {
  const minutes = Math.max(1, Math.round((at - now) / 60_000));
  if (minutes < 60) return plural(minutes, "minute", "minutes");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${plural(hours, "hour", "hours")} ${plural(minutes % 60, "minute", "minutes")}` : plural(hours, "hour", "hours");
  if (hours < 48) return hours % 24 ? `1 day ${plural(hours % 24, "hour", "hours")}` : "1 day";
  return plural(Math.round(minutes / 1440), "day", "days");
}

/**
 * When this account gets its long window back: the weekly reset, Grok's billing period. Null for
 * an account that is paused, being removed, unlimited or unsupported, without a reading of that
 * window, or whose reset has passed (nothing known to come back). Sorts the list and feeds `poolResets`.
 */
export const longResetAt = (account: ProviderAccount, now = Date.now()): number | null => rules.longResetAt(account, now);

/**
 * The upcoming resets of the pool's usable accounts, soonest first: the weekly (long) window of
 * every account that reports one, Grok's billing period, and the 5-hour window where an account
 * still has one. A window whose reset has passed, or without a reading, has nothing to come back.
 */
export function poolResets(pool: Pick<EnginePool, "usable">, now = Date.now()): PoolReset[] {
  const out: PoolReset[] = [];
  const add = (account: ProviderAccount, window: PoolReset["window"], used: number | null | undefined, at: string | null | undefined) => {
    const time = at ? Date.parse(at) : NaN;
    if (typeof used !== "number" || !Number.isFinite(used) || !Number.isFinite(time) || time <= now) return;
    out.push({ account, window, at: new Date(time).toISOString(), in: untilPrecise(time, now) });
  };
  for (const account of pool.usable) {
    if (account.quota_policy?.unlimited || account.usage.supported === false) continue;
    const long = longResetAt(account, now);
    if (long !== null) out.push({ account, window: account.engine === "grok" && account.usage.current_window ? "period" : "weekly", at: new Date(long).toISOString(), in: untilPrecise(long, now) });
    add(account, "short", account.usage.short_used_percent, account.usage.short_resets_at);
  }
  return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.account.id - b.account.id);
}

/** The server's untouched default label ("Claude", "Claude account", "Claude 1"), which reads like the provider. */
export const isDefaultLabel = (label: string): boolean => rules.isDefaultLabel(label);

/**
 * The name shown for an account. A default label would read like the provider itself, so it
 * shows the login e-mail when known, else "Claude account #1". Rename and search keep the stored label.
 */
export const displayName = (account: Pick<ProviderAccount, "id" | "label" | "email">): string => rules.displayName(account);

/**
 * Accounts counted in "near quota" totals. A high account of an engine whose pool still has
 * headroom is not counted: work continues on the other accounts. Single-account engines keep
 * the per-account rule.
 */
export function nearQuotaCounted(accounts: readonly ProviderAccount[]): ProviderAccount[] {
  return enginePools(accounts).flatMap((pool) => (pool.nearQuota ? pool.high : []));
}

/**
 * No account of the engine has room left: every usable account is at its limit (a window at or over
 * 100 %), so nothing can take work until a reset. One of the two quota states that warn (`quotaWarns`).
 */
export function poolAtLimit(pool: Pick<EnginePool, "usable">): boolean {
  return pool.usable.length > 0 && pool.usable.every((account) => (poolScore(account) ?? 0) >= 100);
}

/** Ids of accounts whose engine pool has headroom elsewhere, for the per-row status detail. */
export const poolCoveredIds = (accounts: readonly ProviderAccount[], now = Date.now()): Set<number> => rules.poolCoveredIds(accounts, now);

/**
 * The server's verdict on the login (`login_health`). An older server sends none: then the same
 * order without the proof, so a verified login whose access token expired is still not OK.
 */
export const loginHealthOf = (account: ProviderAccount, now = Date.now()): LoginHealth => rules.loginHealthOf(account, now);

/** Only a new sign-in repairs this login (the provider refused it, or its refresh token expired). */
export const loginNeedsRenewal = (account: ProviderAccount): boolean => loginHealthOf(account) === "rejected";

/** A host reported that the provider refused this login's refresh (Claude, cxx 0.9.218+). */
export const loginRejectedOnHost = (account: ProviderAccount): boolean =>
  account.refresh_state === "login_required" && account.refresh_error === "refresh_rejected";

/** The account to sign in with: the provider's e-mail when known, else the name shown. */
export const signInName = (account: ProviderAccount): string => account.provider_email || account.email || displayName(account);

export const needsAttention = (account: ProviderAccount, now = Date.now()): boolean => rules.needsAttention(account, now);

/**
 * The one not-checked login the operator acts on (2026-12-15, refining D-10): enabled, its access
 * token expired (`proof_gap: access_expired`, not "Sign-in in use"), and the server's renewal of it ran
 * and failed (`renewal.state: failed`). A sign-in becomes a warning only after a check or renewal
 * failed: a planned or pending renewal is neutral. The warning tone and every count follow this.
 */
export const loginUnchecked = (account: ProviderAccount, now = Date.now()): boolean => rules.loginUnchecked(account, now);

/** How the server's renewal of the sign-in stands now (`scheduled` turns `overdue` by the clock), or null. */
export const renewalState = (account: ProviderAccount, now = Date.now()): "scheduled" | "overdue" | "recovering" | "failed" | null => rules.renewalState(account, now);
/** The server renews the sign-in by itself (scheduled or pending): neutral words, no count. */
export const renewalPlanned = (account: ProviderAccount, now = Date.now()): boolean => rules.renewalPlanned(account, now);

/**
 * How old the last check of a "Sign-in in use" may be: the verification worker's longest re-check
 * interval plus grace (`DEFAULT_LOGIN_CHECK_MAX_AGE_MS` in api/src/services/account-login-health.ts).
 */
export const IN_USE_CHECK_MAX_AGE_MS = rules.IN_USE_CHECK_MAX_AGE_MS;
/** How long past its access expiry a login in use stays "Sign-in in use": a host uploads the renewed login 12–17 min after expiry. */
export const IN_USE_EXPIRED_GRACE_MS = rules.IN_USE_EXPIRED_GRACE_MS;

const timeOf = (iso: string | null | undefined): number => (iso ? Date.parse(iso) : NaN);

/**
 * A login the server cannot count as proven (`login_health: unchecked`), but with positive evidence
 * that it works: sessions on a real host run on it right now, it was verified and checked within
 * the verification worker's interval, nothing says it needs a new sign-in, and its access token is
 * at most 20 minutes past expiry (the host using it renews it). It is still no switch target; the
 * console shows it neutral ("Sign-in in use") and does not count it as not checked. `proof_gap` must
 * be `access_expired` with a known expiry or `check_stale`; anything else stays "Sign-in not checked".
 */
export const loginInUse = (account: ProviderAccount, now = Date.now()): boolean => rules.loginInUse(account, now);

/**
 * The server calls the login OK but does not count it as proven (`proven: false`, an enabled
 * account): it is not a switch target, so it is not shown green either. An older server sends no
 * `proven`; then `login_health` alone decides.
 */
export const loginOkUnproven = (account: ProviderAccount, now = Date.now()): boolean => rules.loginOkUnproven(account, now);

/** Why a login is not proven right now (`proof_gap`), in words that finish "Not proven: …". */
export const PROOF_GAP_TEXT: Record<NonNullable<ProviderAccount["proof_gap"]>, string> = {
  access_expired: "its access token has expired or expires within 15 minutes",
  check_stale: "its last check is older than 30 minutes",
  never_checked: "it has never been checked",
  not_verified: "it is not verified",
  login_required: "it needs a new sign-in",
  account_unusable: "the account is paused or removed",
};
export const proofGapText = (gap: string | null | undefined): string =>
  (gap && (PROOF_GAP_TEXT as Record<string, string>)[gap]) || (gap ? gap.replaceAll("_", " ") : "not proven");

/** The detail-row line on the proof, or null on a server that does not report it. */
export function proofLine(account: ProviderAccount): { proven: boolean; text: string; at: string | null } | null {
  if (account.proven === undefined) return null;
  if (account.proven) return { proven: true, text: "Proven to work, checked", at: account.login_checked_at ?? account.verification_checked_at ?? null };
  const why = account.proof_gap ? `Not proven: ${proofGapText(account.proof_gap)}.` : "Not proven.";
  return { proven: false, text: `${why} Nothing is moved onto it until a check proves it.`, at: null };
}

/** A live check's outcome (`live_check.code`) as it reads inside "could not be proven (…)". */
const LIVE_CHECK_TEXT: Record<string, string> = {
  rejected: "the provider rejected the sign-in",
  login_required: "it needs a new sign-in",
  unverifiable: "its access token expired and checking it would spend the refresh token a host may still use",
  rotated_elsewhere: "another holder renewed the sign-in meanwhile",
  unavailable: "the check could not run",
  account_unusable: "the account is paused or removed",
  no_credentials: "no credentials are stored",
};
export const liveCheckText = (code: string | null | undefined): string | null => (code ? (LIVE_CHECK_TEXT[code] ?? code.replaceAll("_", " ")) : null);

const UNPROVEN_CODES = new Set(["account_switch_target_unproven", "account_drain_target_unproven"]);

/**
 * The message for a move the server refused because the target's login is not proven
 * (409 `account_switch_target_unproven` / `account_drain_target_unproven`, with `proof_gap`,
 * `live_check` and `live_reason` in the error body), or null for any other error.
 */
export function unprovenMoveMessage(error: unknown, name: string): string | null {
  if (!error || typeof error !== "object") return null;
  const e = error as { code?: unknown; body?: unknown };
  if (typeof e.code !== "string" || !UNPROVEN_CODES.has(e.code)) return null;
  const body = (e.body && typeof e.body === "object" ? e.body : {}) as { proof_gap?: unknown; live_check?: unknown };
  const parts = [
    liveCheckText(typeof body.live_check === "string" ? body.live_check : null),
    typeof body.proof_gap === "string" ? proofGapText(body.proof_gap) : null,
  ].filter((part): part is string => !!part);
  return `${name}'s sign-in could not be proven just now${parts.length ? ` (${parts.join("; ")})` : ""}. Nothing moved.`;
}

/** The answer of `POST /admin/accounts/:id/verify`; `live_check` is absent on an older server. */
export interface VerifyAnswer {
  verification_state: string;
  reason?: string | null;
  live_check?: { ok: boolean; code: string; reason?: string | null } | null;
  /** The quota read after the check (2026-12-10); absent on an older server. */
  usage?: { outcome: "read" | "skipped" | "failed"; reason?: string | null } | null;
}

const USAGE_NOT_READ: Record<string, string> = {
  access_expired: "its access token has expired, and no refresh is spent for a reading",
  backoff: "the provider asked to wait before the next reading",
  no_credentials: "no sign-in to read with",
  not_eligible: "the account is not in use",
};

/** The quota part of a Verify toast, or "" when there is nothing to say. */
function verifyUsageText(usage: VerifyAnswer["usage"]): string {
  if (!usage || usage.reason === "login_not_usable" || usage.reason === "not_enabled") return "";
  if (usage.outcome === "read") return " Quota updated.";
  const why = usage.reason ? USAGE_NOT_READ[usage.reason] ?? usage.reason : null;
  return usage.outcome === "failed" ? ` The quota could not be read${why ? ` (${why})` : ""}.` : ` Quota not read${why ? `: ${why}` : ""}.`;
}

/** What a Verify found, for the toast: the live check's outcome, else the stored verdict, then the quota read. */
export function verifyOutcome(result: VerifyAnswer, name: string, signInAs: string): { tone: "success" | "info" | "warning" | "error"; message: string } {
  const outcome = verifyLoginOutcome(result, name, signInAs);
  return { ...outcome, message: outcome.message + verifyUsageText(result.usage) };
}

function verifyLoginOutcome(result: VerifyAnswer, name: string, signInAs: string): { tone: "success" | "info" | "warning" | "error"; message: string } {
  const live = result.live_check;
  const why = (text: string | null | undefined) => (text ? ` (${text.replace(/\.$/, "")})` : "");
  if (!live) {
    return result.verification_state === "verified"
      ? { tone: "success", message: `${name}: verified.` }
      : { tone: "error", message: `${name}: ${result.reason ?? `verification ${result.verification_state}`}` };
  }
  switch (live.code) {
    case "proven": return { tone: "success", message: `${name}: sign-in works.` };
    case "rejected":
    case "login_required":
      return { tone: "error", message: `${name}: the provider rejected this login${why(live.reason)}. Sign in again as ${signInAs}.` };
    case "unverifiable":
      return { tone: "info", message: `${name}: not checked. Its access token expired and a host may still be using the refresh token, so the check was skipped to avoid spending it.` };
    case "rotated_elsewhere":
      return { tone: "info", message: `${name}: another holder renewed this sign-in just now. It counts as proven once that host's traffic or the next check confirms it.` };
    case "unavailable":
      return { tone: "warning", message: `${name}: the check could not run (runner unreachable or timed out)${why(live.reason)}. Nothing changed.` };
    case "account_unusable":
      return { tone: "info", message: `${name}: the account is gone or being removed; nothing was checked.` };
    case "no_credentials":
      return { tone: "error", message: `${name}: no credentials are stored to check.` };
    default:
      return live.ok ? { tone: "success", message: `${name}: sign-in works.` } : { tone: "warning", message: `${name}: ${liveCheckText(live.code)}${why(live.reason)}.` };
  }
}

const isPast = (iso: string | null | undefined, now: number) => {
  const at = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(at) && at <= now;
};

/** "Access token expired" / "Access token expires" with its time, or nothing. */
function accessTime(account: ProviderAccount, now: number): StatusTime[] {
  const at = account.access_expires_at;
  return at ? [{ label: isPast(at, now) ? "Access token expired" : "Access token expires", at }] : [];
}

function checkedTime(account: ProviderAccount, label = "Last checked"): StatusTime[] {
  const at = account.login_checked_at ?? account.verification_checked_at;
  return at ? [{ label, at }] : [];
}

const NOT_A_TARGET = "so it is not used as a switch target until a check proves it";
/**
 * The action of the one warning case (`loginUnchecked`: the server's renewal failed). With sessions on
 * it Verify does not spend the refresh token a host may still hold, so it is not offered.
 */
const verifyNow = (account: ProviderAccount, tone: AccountTone): string => {
  if (tone !== "warning") return "";
  // Verify runs the same renewal, which refuses a fenced or already used refresh token again: only a
  // new sign-in (or a host's upload of a renewed one) helps there. It retries an unreachable runner.
  const code = renewalState(account) === "failed" ? account.renewal?.failure?.code : null;
  if (code && code !== "runner_unavailable") return ` Sign in again as ${signInName(account)}, or let a host that uses it upload a renewed sign-in.`;
  return account.sessions.length ? "" : " Verify in its actions proves it now.";
};
const HOST_RENEWS = "A host that uses it renews it; if the provider refuses, it shows Sign-in needed.";
/** Why the server waits before it renews a resting sign-in (the refresh token rotates per use). */
const SERVER_WAITS = "The server renews it once no host can still be renewing the same sign-in";

/** A local clock time, "08:10": short visible words whose tooltip keeps the zoned time (`times`). */
const clock = (iso: string): string => {
  const at = Date.parse(iso);
  return Number.isFinite(at) ? new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(at) : iso;
};

/** The badge of a planned renewal (status-terms `sign_in.renews` / `sign_in.renewal_pending`). */
export const renewsText = (dueAt: string): string => `Renews at ${clock(dueAt)}`;
export const RENEWAL_PENDING = "Renewal pending";
/** The provider refused the renewal and hosts may still bring a renewed sign-in (`sign_in.repairing`). */
export const REPAIRING = "Repairing sign-in";

/** Why the server could not renew a sign-in (`renewal.failure.code`), finishing "The server could not renew it: …". */
function renewalFailureText(failure: NonNullable<NonNullable<ProviderAccount["renewal"]>["failure"]> | null): string {
  switch (failure?.code) {
    case "runner_unavailable":
      return `the credential check could not run, ${failure.attempts} times in a row`;
    case "unverifiable":
      return "it cannot send this sign-in's refresh token again";
    case "rotated_elsewhere":
      return "its refresh token was already used elsewhere";
    case "login_rejected":
      return "the provider rejected the sign-in";
    default:
      return failure?.code ? failure.code.replaceAll("_", " ") : "the renewal failed";
  }
}

/** "Its access token expired 5 min ago." or "Its access token expires in 8 min." */
function accessSentence(account: ProviderAccount, now: number): string {
  const expires = timeOf(account.access_expires_at);
  if (!Number.isFinite(expires)) return "";
  return expires > now ? `Its access token expires in ${untilShort(expires, now)}. ` : `Its access token expired ${readingAge(account.access_expires_at, now)}. `;
}

/** "Renews at 08:10" / "Renewal pending" / "Repairing sign-in": the server handles this sign-in by itself (neutral, C1). */
function plannedRenewal(account: ProviderAccount, now: number): Pick<AccountStatus, "label" | "detail" | "times"> | null {
  const renewal = account.renewal;
  const state = renewalState(account, now);
  if (!renewal || !state || state === "failed") return null;
  if (state === "recovering")
    return {
      label: REPAIRING,
      detail: `The provider refused the server's renewal. The hosts that used this sign-in are asked for a newer one until ${clock(renewal.due_at)}; if none has it, a new sign-in is needed. Until then it is not used as a switch target.`,
      times: [{ label: "Repair ends", at: renewal.due_at }, ...accessTime(account, now)],
    };
  if (state === "scheduled")
    return {
      label: renewsText(renewal.due_at),
      detail: `${accessSentence(account, now)}${SERVER_WAITS}, at ${clock(renewal.due_at)}; until then it is not used as a switch target.`,
      times: [{ label: "Renews", at: renewal.due_at }, ...accessTime(account, now)],
    };
  return {
    label: RENEWAL_PENDING,
    detail: `${accessSentence(account, now)}${SERVER_WAITS}; it was due at ${clock(renewal.due_at)} and waits while a host may still hold it. Until then it is not used as a switch target.`,
    times: [{ label: "Renewal due", at: renewal.due_at }, ...accessTime(account, now)],
  };
}

/** The first sentence of a failed renewal, or "". */
function failedRenewal(account: ProviderAccount, now: number): string {
  if (renewalState(account, now) !== "failed") return "";
  return `The server could not renew it: ${renewalFailureText(account.renewal?.failure ?? null)}. `;
}

/** "Sign-in in use" in words, by why the login is not proven (`proof_gap`); absolute times go in `times`. */
function inUseDetail(account: ProviderAccount, now: number): string {
  const checkedAt = account.login_checked_at ?? account.verification_checked_at;
  if (account.proof_gap === "check_stale") return `Checked ${readingAge(checkedAt, now)} and in use. It is re-checked before anything is moved onto it.`;
  const expires = timeOf(account.access_expires_at);
  const when = expires > now ? `expires in ${untilShort(expires, now)}` : `expired ${readingAge(account.access_expires_at, now)}`;
  const renewer = sessionHosts(account).length === 1 ? "the host using it" : "a host using it";
  return `Its access token ${when}; ${renewer} renews it and uploads the new one. Until then it is not used as a switch target; sessions on it carry on.`;
}

/** "Sign-in not checked" in words, by `proof_gap`; it never claims a check is old when it is not. */
function uncheckedDetail(account: ProviderAccount, now: number): string {
  const checkedAt = account.login_checked_at ?? account.verification_checked_at;
  const checked = timeOf(checkedAt);
  const expires = timeOf(account.access_expires_at);
  const expiredText = () => `Its access token expired ${readingAge(account.access_expires_at, now)}, ${NOT_A_TARGET}. ${HOST_RENEWS}`;
  switch (account.proof_gap) {
    case "access_expired":
      if (!Number.isFinite(expires)) return `The expiry of its access token is unknown, ${NOT_A_TARGET}.`;
      if (expires > now) return `Its access token expires in ${untilShort(expires, now)}, too soon to count as proven, ${NOT_A_TARGET}. ${HOST_RENEWS}`;
      return expiredText();
    case "check_stale":
      if (Number.isFinite(checked)) return `Last checked ${readingAge(checkedAt, now)}; a check proves a sign-in for 30 minutes, ${NOT_A_TARGET}.`;
      return `Nothing has checked this sign-in yet, ${NOT_A_TARGET}.`;
    case "never_checked":
      return `Nothing has checked this sign-in yet, ${NOT_A_TARGET}.`;
    default:
      // The proof counts the login as proven (Grok/Kimi: the server renews their short tokens itself),
      // although `login_health` reads unchecked: say only that, never "not proven".
      if (account.proven === true)
        return `The server counts this sign-in as proven, but its access token ${Number.isFinite(expires) && expires <= now ? `expired ${readingAge(account.access_expires_at, now)}` : "expires within 15 minutes"}, so it is not shown as OK until a renewed token is stored.`;
      // An older server (no `proof_gap`): only what the timestamps show.
      if (Number.isFinite(expires) && expires <= now) return expiredText();
      if (Number.isFinite(checked)) return `Not proven right now (last checked ${readingAge(checkedAt, now)}), ${NOT_A_TARGET}.`;
      return `Not proven right now, ${NOT_A_TARGET}.`;
  }
}

/**
 * The one status a row shows. Login first: a login the server cannot vouch for is never OK.
 * `poolCovered`: the account is high, but another usable account of its engine has headroom.
 */
/**
 * The account's one status. `withUsage: false` leaves the provider's usage-limit refusal to the usage
 * part of a two-part row status (`rowStatus`), so the badge says only how the login stands.
 */
export function accountStatus(account: ProviderAccount, engineOn: boolean, poolCovered = false, now = Date.now(), withUsage = true): AccountStatus {
  // Which case holds, in which order and in which tone, is the shared rule; the words follow the code.
  const { code, tone } = rules.accountStatus(account, engineOn, now, withUsage);
  const health = loginHealthOf(account, now);
  const who = signInName(account);
  const tail = () => {
    const notes: string[] = [];
    // On a row the usage part says it (Now); only the one-part status carries it here.
    if (withUsage && isNearQuota(account)) notes.push(poolCovered ? "Near quota; other accounts of this engine have headroom." : "Near quota.");
    if (account.refresh_state && !["idle", "login_required"].includes(account.refresh_state)) notes.push(`Credential refresh: ${account.refresh_state.replaceAll("_", " ")}.`);
    return notes.length ? ` ${notes.join(" ")}` : "";
  };
  switch (code) {
    case "removing":
      return { tone: "neutral", label: "Removing", detail: "Waiting for active sessions to finish; then the stored credentials are retired.", times: [], signIn: false };
    case "rejected": {
      const refreshExpired = isPast(account.refresh_expires_at, now);
      const why = account.login_rejected_host
        ? `Claude Code on ${account.login_rejected_host} could not refresh this sign-in: the provider rejected it.`
        : loginRejectedOnHost(account) && account.verification_reason
          ? sentence(account.verification_reason)
          : refreshExpired
            ? "Its refresh token has expired."
            : "The provider no longer accepts this sign-in.";
      const times: StatusTime[] = [
        ...(account.login_rejected_at ? [{ label: "Rejected", at: account.login_rejected_at }] : []),
        ...(refreshExpired && account.refresh_expires_at ? [{ label: "Refresh token expired", at: account.refresh_expires_at }] : []),
        ...accessTime(account, now),
      ];
      return { tone: "danger", label: "Sign-in needed", detail: `${why} Sign in again as ${who}; nothing is moved onto it until then.`, times, signIn: true };
    }
    case "failed": {
      const reason = account.verification_reason ? sentence(account.verification_reason) : "The last check of this sign-in failed.";
      return { tone: "danger", label: "Sign-in failed", detail: `${reason} Sign in again as ${who}, or replace the credentials.`, times: checkedTime(account, "Checked"), signIn: true };
    }
    case "paused":
      return { tone: "neutral", label: "Paused", detail: `Not used for new sessions; running sessions move to another account whose sign-in is proven.${health === "ok" ? "" : " Its sign-in is not proven right now."}`, times: checkedTime(account), signIn: false };
    case "engine_off":
      return { tone: "neutral", label: "Engine off", detail: "The engine is off; the account is kept but not used.", times: [], signIn: false };
    case "pending":
      return { tone, label: "Not verified yet", detail: account.verification_reason ? sentence(account.verification_reason) : "Waiting for the first check of this sign-in.", times: [], signIn: false };
    case "limit": {
      const exhausted = quotaExhausted(account, now);
      return {
        // Heals by itself at the reset: neutral words (C1); the pool header warns when no account has room.
        tone, label: "Usage limit reached",
        detail: "The provider refused a turn at its usage limit; new sessions use other accounts until then.",
        times: exhausted ? [{ label: "Back", at: exhausted.until }] : [], signIn: false,
      };
    }
    case "in_use":
      return { tone: "neutral", label: "Sign-in in use", detail: inUseDetail(account, now) + tail(), times: [...checkedTime(account), ...accessTime(account, now)], signIn: false };
    case "unchecked": {
      const planned = plannedRenewal(account, now);
      if (planned) return { tone, ...planned, detail: planned.detail + tail(), times: [...planned.times, ...checkedTime(account)], signIn: false };
      return { tone, label: "Sign-in not checked", detail: failedRenewal(account, now) + uncheckedDetail(account, now) + verifyNow(account, tone) + tail(), times: [...checkedTime(account), ...accessTime(account, now)], signIn: false };
    }
    case "unproven":
      return {
        tone, label: "Sign-in not recently checked",
        detail: `Not proven right now: ${proofGapText(account.proof_gap)}. It is not used as a switch target until a check proves it; sessions already on it carry on.${verifyNow(account, tone)}${tail()}`,
        times: [...checkedTime(account), ...accessTime(account, now)], signIn: false,
      };
    case "ok":
      // Plain words, no success colour: the normal state needs nothing (contract `sign_in.ok`, C1).
      return {
        tone: "neutral", label: "Sign-in OK",
        detail: (account.proven ? "Proven to work; running sessions may move here." : "Verified, and its access token is still valid.") + tail(),
        times: [...checkedTime(account), ...accessTime(account, now)], signIn: false,
      };
  }
}

/** The "Draining" / "Drain done" badge beside the status, or null. An ended drain is only a detail-row line. */
/** A server or provider reason as a sentence: capitalised, one closing period. */
export function sentence(text: string): string {
  const trimmed = text.trim().replace(/\.+$/, "");
  return trimmed ? `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}.` : "";
}

/** A reading's age, compact for a caption: "12 min ago", "43 h ago", "4 days ago"; "" when unknown. */
export function readingAge(at: string | null | undefined, now = Date.now()): string {
  const age = rules.readingAge(at, now);
  if (!age) return "";
  return age.unit === "min" ? `${age.value} min ago` : age.unit === "h" ? `${age.value} h ago` : `${age.value} days ago`;
}

/** The usage half of a row status: what the account is doing now. Null: idle. */
export interface UsageState {
  kind: "active" | "at_limit" | "cooldown" | "reserve" | "draining";
  /** "In use · 3 sessions", "At limit · back 21:00", "Cooldown", "Reserve", "Draining", "Drain queued" or "Drain done". */
  label: string;
  /** Full sentences for the tooltip and the detail row, including where its sessions run. */
  detail: string;
  times: StatusTime[];
}

/** The login half and the usage half of an account row's status ("OK · Active"). */
export interface RowStatus {
  /** The login badge: "OK" for a proven login, otherwise the problem in words (as `accountStatus`). */
  login: AccountStatus;
  usage: UsageState | null;
  /** Live sessions on the account (a runner task counts as one). */
  sessions: number;
}

/** "3 sessions on a.example and b.example", "1 runner task", or "" without sessions. */
export function sessionsText(account: ProviderAccount, hostNames: ReadonlyMap<number, string>): string {
  const count = account.sessions.length;
  if (!count) return "";
  const names = sessionHosts(account).map((id) => hostNames.get(id) ?? "an unknown host");
  const runner = account.sessions.some((session) => session.host_id === 0);
  const where = [...names, ...(runner ? ["the server (runner task)"] : [])];
  const list = where.length <= 1 ? where.join("") : `${where.slice(0, -1).join(", ")} and ${where[where.length - 1]}`;
  return `${count} ${count === 1 ? "session" : "sessions"} on ${list}`;
}

/**
 * What the account is doing: At limit while the provider's refusal holds ("At limit · back 21:00"),
 * Cooldown while its pool score is at or over the engine's hand-over ceiling (`drain_ceiling_percent`, 100 where the
 * server names none), until the windows over it reset; Draining (or Drain queued / Drain done)
 * while a drain steers it; Reserve when only its quota reserve takes it to the ceiling (the rest is
 * kept for the operator); In use with live sessions ("In use · 3 sessions"); otherwise idle (null). A provider refusal
 * outranks a drain; a drain outranks the ceiling, because a drain may run past it on purpose.
 */
export function usageState(account: ProviderAccount, hostNames: ReadonlyMap<number, string> = new Map(), now = Date.now()): UsageState | null {
  // Which state holds, and in which order, is the shared rule; the words follow the code.
  const state = rules.usageState(account, now);
  if (!state) return null;
  const where = sessionsText(account, hostNames);
  const tail = where ? ` ${where}.` : "";
  const resets = state.until ? [{ label: "Resets", at: state.until }] : [];
  const score = poolScore(account);
  switch (state.code) {
    case "cooldown_refused": {
      // The refusal is the one authority (C1, 2026-12-15): it heads the row, not the lagging reading.
      const refused = quotaExhausted(account, now);
      const limit = refused?.window === "long" ? "weekly limit" : refused?.window === "short" ? "5-hour limit" : "usage limit";
      const reading = staleReadingText(account, refused?.window ?? null, now);
      return {
        kind: "at_limit", label: atLimitText(state.until!, now),
        detail: `The provider refused a turn at its ${limit}; new sessions use other accounts until it is back, by itself at the reset.${reading ? ` Its newest reading, ${reading}, is older than the refusal.` : ""}${tail}`,
        times: [{ label: "Back", at: state.until! }],
      };
    }
    case "draining":
    case "drain_waiting":
    case "drain_queued":
    case "drain_done": {
      // The console words the auto and overdrive variants too.
      const drain = drainBadge(account, now);
      return drain && { kind: "draining", label: drain.label, detail: `${drain.detail}${tail}`, times: drain.times };
    }
    case "cooldown_ceiling":
      return {
        kind: "cooldown", label: "Cooldown",
        detail: `At ${Math.round(score ?? 0)}%, at or over the ${account.drain_ceiling_percent ?? 100}% hand-over limit: running sessions move to other accounts and new ones start elsewhere until it resets.${tail}`,
        times: resets,
      };
    case "reserve":
      return {
        kind: "reserve", label: "Reserve",
        detail: `${reservePercent(account)}% kept for your own use${reserveReleasing(account) ? ` (of ${configuredReserve(account)}%, released step by step before the weekly reset)` : ""}; sessions move to other accounts until it resets.${score === null ? "" : ` At ${Math.round(score)}% used.`}${tail}`,
        times: resets,
      };
    case "active":
      return { kind: "active", label: inUseText(account.sessions.length), detail: `In use: ${where}.`, times: [] };
  }
}

/** Whether `account` is the room the engine's pool can only reach after its sign-in is checked (`EnginePool.stranded`). */
export const isStranded = (account: ProviderAccount, peers: readonly ProviderAccount[], now = Date.now()): boolean =>
  enginePools(peers.some((peer) => peer.id === account.id) ? peers : [...peers, account], now).some((pool) => pool.stranded.some((a) => a.id === account.id));

/** The persistent note on a stranded account's row: it stays until a check proves the sign-in. */
export const STRANDED_NOTE = "Every other account of this engine is at its limit, so this is the only room left, but nothing is moved onto it until its sign-in is checked. Agents are told to pause. Use Verify to check it now.";

/** The two-part status of an account row: the login badge ("OK" when proven) and what the account is doing. */
export function rowStatus(account: ProviderAccount, engineOn: boolean, hostNames: ReadonlyMap<number, string> = new Map(), poolCovered = false, now = Date.now(), stranded = false): RowStatus {
  let login = accountStatus(account, engineOn, poolCovered, now, false);
  // The one room left waits on the operator: a warning that stays until the proof is fresh (C1).
  if (stranded && login.tone === "neutral" && login.label !== "Sign-in OK") login = { ...login, tone: "warning", detail: `${STRANDED_NOTE} ${login.detail}` };
  const ok = login.label === "Sign-in OK";
  const quiet = account.state === "removing" || !engineOn;
  return { login: ok ? { ...login, label: "OK" } : login, usage: quiet ? null : usageState(account, hostNames, now), sessions: account.sessions.length };
}

/** "40 min", "11 h" or "2 d" until `at`. */
function untilShort(at: number, now: number): string {
  const minutes = Math.max(1, Math.round((at - now) / 60_000));
  if (minutes < 90) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} d`;
}

/** A drain the server started on its own in the 24 h before the weekly reset (`started_by: "auto"`). */
export const isAutoDrain = (drain: Pick<Drain, "started_by">): boolean => drain.started_by === "auto";

export function drainBadge(account: ProviderAccount, now = Date.now()): DrainBadge | null {
  const badge = drainBadgeOf(account, now);
  const drain = liveDrain(account);
  if (!badge || drain?.blocked_reason !== "mythos_target_unavailable") return badge;
  const n = drain.blocked_scopes ?? 0;
  const held = n === 1 ? "1 scope running Mythos stays" : n > 1 ? `${n} scopes running Mythos stay` : "Scopes running Mythos stay";
  return { ...badge, detail: `${badge.detail} ${held} here: no other CVP-verified account can take them.` };
}

function drainBadgeOf(account: ProviderAccount, now: number): DrainBadge | null {
  const drain = liveDrain(account);
  if (!drain) return null;
  if (isAutoDrain(drain) && drain.state === "active" && drain.phase !== "queued") {
    const reset = Date.parse(drain.until);
    const resets = Number.isFinite(reset) && reset > now ? `resets in ${untilPrecise(reset, now)}` : "resets now";
    const state = drain.phase === "waiting" ? drainWaitingText(drain) : `now ${drain.weekly_percent === null ? "no reading" : `${Math.round(drain.weekly_percent)}%`}`;
    const room = drain.phase === "open" && drain.pull_room === false ? " No room left to move running sessions here." : "";
    return { label: "Draining (auto)", detail: `Auto-drain: ${resets} · to ${drain.target_percent}% weekly · ${state}.${room}`, times: [{ label: "Resets", at: drain.until }] };
  }
  if (drain.state === "returning")
    return { label: "Drain done", detail: `Drain done: ${drainEndText(drain.ended_reason)}; sessions go back to the pool.`, times: drain.ended_at ? [{ label: "Done", at: drain.ended_at }] : [] };
  // Overdrive: the configured reserve does not count while the drain is active.
  const over = drain.overdrive === true && drain.state === "active";
  const name = over ? "Draining (overdrive)" : "Draining";
  const reserveNote = over ? ` Overdrive: the ${account.reserve_percent ?? 0}% reserve does not count until the drain ends.` : "";
  if (drain.phase === "waiting")
    return { label: name, detail: `Draining to ${drain.target_percent}% weekly · ${drainWaitingText(drain)}.${reserveNote}`, times: drain.waiting_until ? [{ label: "Back", at: drain.waiting_until }] : [] };
  if (drain.phase === "queued")
    return { label: "Drain queued", detail: `Drain to ${drain.target_percent}% weekly queued: another drain of this engine goes first.`, times: [] };
  const reading = drain.weekly_percent === null ? "no reading" : `${Math.round(drain.weekly_percent)}%`;
  const room = drain.pull_room === false ? " No room left to move running sessions here." : "";
  return { label: name, detail: `Draining to ${drain.target_percent}% weekly · now ${reading}.${room}${reserveNote}`, times: [{ label: "Ends", at: drain.until }] };
}

/** One usage cell: a window's reading, or why there is none. */
export interface UsageCell {
  /** Shown inside the cell when it differs from the column header ("Monthly", "Emulated 8h"). */
  label: string | null;
  used: number | null;
  reset: string | null;
  /** The account's quota reserve on a provider window (absent: none): the meter marks 100 - reserve. */
  reserve?: number;
  /** The configured reserve while it is being released before the weekly reset (absent: not releasing). */
  reserveOf?: number;
}

/** A window's figure as it stands now: 100 while a refusal holds that window (`windowNow`). */
export const usedNow = (account: ProviderAccount, window: "short" | "long", used: number | null | undefined, now = Date.now()) =>
  rules.windowNow(account, window, used, null, now).used;

/**
 * The two fixed usage columns (5-hour, Weekly) of a row. Grok's one reported period lands in the
 * long column with its own name; Kimi's monthly totals are not shown here (the detail row has them).
 */
export function usageCells(account: ProviderAccount, now = Date.now()): { short: UsageCell | null; long: UsageCell | null; note: string | null } {
  // Which windows exist and their readings are the shared rule; the words follow. The reserve
  // mark uses the console's `reservePercent`, which also reads a top-level `reserve_percent`.
  const cells = rules.usageCells(account, now);
  const reserve = account.quota_policy?.unlimited ? 0 : reservePercent(account);
  const releasing = reserve > 0 && reserveReleasing(account) ? { reserveOf: configuredReserve(account) } : {};
  const NOTE = { unsupported: "Quota not reported by this provider", no_reading: "Usage unavailable", waiting: "Waiting for usage data" } as const;
  const LONG_LABEL: Record<string, string | null> = { weekly: null, monthly: "Monthly", period: "Period" };
  const word = (cell: rules.UsageCell | null, long: boolean): UsageCell | null => {
    if (!cell) return null;
    const label = cell.kind === "emulated" ? `Emulated ${cell.hours}h` : long && account.engine === "grok" ? (LONG_LABEL[cell.kind] ?? null) : null;
    return { label, used: cell.used, reset: cell.reset, ...(reserve && cell.kind !== "emulated" ? { reserve, ...releasing } : {}) };
  };
  return { short: word(cells.short, false), long: word(cells.long, true), note: cells.note ? NOTE[cells.note] : null };
}

/**
 * By engine, then by the next long reset, soonest first (2026-12-10, operator choice: by reset
 * only); accounts without a known reset (`longResetAt` null) last, then by name. Problems are not
 * moved up: their badge and "Needs you" carry them. The rule is `account-view.ts`'s.
 */
export const sortAccounts = (accounts: ProviderAccount[], now = Date.now()): ProviderAccount[] => rules.sortAccounts(accounts, now);

export function matchesSearch(account: ProviderAccount, term: string): boolean {
  const needle = term.trim().toLowerCase();
  if (!needle) return true;
  return `${account.label} #${account.id} ${account.engine} ${account.plan?.name ?? ""}`.toLowerCase().includes(needle);
}

/** Distinct real host ids using the account (host 0 is the server-side runner). */
export const sessionHosts = (account: ProviderAccount): number[] => rules.sessionHosts(account);

// ---------------------------------------------------------------------------
// Claude's banked usage-limit resets, as the Accounts page words them. The server derives every
// state (usable, expired, …) and every recommendation; this section only phrases them.

const KIND_WORDS: Record<BankedResetKind, string> = {
  session: "5-hour reset",
  weekly: "weekly reset",
  full: "full reset",
  fable: "Fable reset",
};
const KIND_DETAIL: Record<BankedResetKind, string> = {
  session: "clears the 5-hour limit",
  weekly: "clears the weekly limit",
  full: "clears the 5-hour and weekly limits",
  fable: "gives back what Fable used of the weekly limit",
};
const STATE_WORDS: Record<BankedResetGrant["state"], string> = {
  usable: "Usable now",
  held: "Not usable right now",
  pending: "Not started yet",
  used_up: "Used",
  expired: "Expired",
  gone: "No longer listed",
};

/**
 * The 10-day expiry signal of the owner decision of 2026-12-04, reversed by decision D-11 (2026-12-14):
 * an expiring reset nobody needs lapses harmlessly, so expiry no longer warns here. Kept exported only
 * until the Overview's Needs you no longer reads it.
 */
export const BANKED_EXPIRY_WARN_MS = 10 * 86_400_000;

/** "1 Fable reset", "2 weekly resets". */
export function kindCount(kind: BankedResetKind, count: number): string {
  return `${count} ${KIND_WORDS[kind]}${count === 1 ? "" : "s"}`;
}
export const kindDetail = (kind: BankedResetKind) => KIND_DETAIL[kind];

/** Grants with resets left that have not lapsed, soonest end first (the server sorts them). */
export function liveGrants(banked: BankedResets | null | undefined): BankedResetGrant[] {
  return (banked?.grants ?? []).filter((g) => (g.state === "usable" || g.state === "held" || g.state === "pending") && g.resets_left > 0);
}

/** "1 Fable reset", "1 weekly reset, 2 Fable resets". */
export function heldText(grants: readonly BankedResetGrant[]): string {
  const byKind = new Map<BankedResetKind, number>();
  for (const g of grants) byKind.set(g.kind, (byKind.get(g.kind) ?? 0) + g.resets_left);
  return [...byKind].map(([kind, n]) => kindCount(kind, n)).join(", ");
}

/**
 * What the server advises doing with an account's banked resets now, when it advises acting: "Use now"
 * (with `until`, the end of its corridor, for a weekly or full reset) or "Use" with the corridor. The
 * most urgent item wins, in the server's order (use now first, then the earliest corridor; `pace.ts`).
 * Null when no item acts: no advice yet (a cold pace cache), keep, keep until needed, not needed by the
 * pool or not usable. Decision D-11: only this counts and colours; the expiry date never does.
 */
export interface BankedAction {
  word: "Use now" | "Use";
  /** "Use now": when its corridor closes (weekly or full reset only). */
  until: string | null;
  /** "Use": the hours the server recommends spending it in. */
  corridor: { from: string; until: string } | null;
  /** The server's own sentence for the item. */
  text: string;
}

export function bankedAction(banked: BankedResets | null | undefined): BankedAction | null {
  const acting = bankedGroups(banked).flatMap((group) => {
    const first = group.grants[0]!;
    const verdict = bankedVerdict({ kind: group.kind, state: group.state, use_requires_limit: first.use_requires_limit, percent_used: first.percent_used, advice: group.advice });
    return verdict.act ? [{ verdict, text: group.advice?.text ?? "", now: group.advice?.state === "use_now" }] : [];
  });
  const from = (item: (typeof acting)[number]) => (item.verdict.corridor ? Date.parse(item.verdict.corridor.from) : -Infinity);
  const best = acting.sort((a, b) => Number(b.now) - Number(a.now) || from(a) - from(b))[0];
  if (!best) return null;
  return best.now
    ? { word: "Use now", until: best.verdict.corridor?.until ?? null, corridor: null, text: best.text }
    : { word: "Use", until: null, corridor: best.verdict.corridor, text: best.text };
}

export interface BankedBadge {
  label: string;
  tone: "info" | "warning" | "outline";
  /** The tooltip: what is held, what the server advises, until when. */
  detail: string;
  expiresAt: string | null;
  /** The server's advice to spend one now or in a corridor (`bankedAction`); the only warning. */
  action: BankedAction | null;
}

const SPEND_WHERE = "Spend one on claude.ai (Settings → Usage) or with /limit-reset in Claude Code.";

/**
 * The row badge: what the account holds and how soon the first one lapses ("1 reset · 3 d 4 h"),
 * warning-toned only when the server advises spending one now or in a corridor (D-11; the expiry is
 * information). A never-checked account shows nothing here (its detail row says so); one that likely
 * holds a new campaign grant shows an outline "Reset not checked".
 */
export function bankedBadge(account: Pick<ProviderAccount, "banked_resets">, now = Date.now()): BankedBadge | null {
  const banked = account.banked_resets;
  if (!banked) return null;
  const live = liveGrants(banked);
  if (live.length) {
    const count = live.reduce((n, g) => n + g.resets_left, 0);
    const end = banked.next_expiry_at ? Date.parse(banked.next_expiry_at) : NaN;
    const action = bankedAction(banked);
    const label = `${count} ${count === 1 ? "reset" : "resets"}${Number.isFinite(end) ? ` · ${untilPrecise(end, now)}` : ""}`;
    const advice = action ? ` ${action.text ? sentence(action.text) : `${action.word}.`} ${SPEND_WHERE}` : " Nothing to do now: the server does not advise spending one yet.";
    const detail = `Banked: ${heldText(live)}.${advice}${Number.isFinite(end) ? ` The first expires in ${untilPrecise(end, now)}.` : ""}`;
    return { label, tone: action ? "warning" : "info", detail, expiresAt: banked.next_expiry_at, action };
  }
  if (banked.likely_new_grant) {
    return {
      label: "Reset not checked",
      tone: "outline",
      detail: `Another account received "${banked.likely_new_grant.label}" after this one was last checked; it likely has it too. It is checked when a session runs on it.`,
      expiresAt: null,
      action: null,
    };
  }
  return null;
}

/** Beyond this the Banked column leaves out when the first reset lapses: it is not news yet. */
export const BANKED_EXPIRY_SHOW_MS = 30 * 86_400_000;

/**
 * The Banked column of a Claude row: "4 resets", the server's verdict when it advises spending one
 * ("Use now · until …" or "Use <corridor>", warning: the one call to action, D-11), and a muted
 * "first expires in 6 d 12 h" caption within 30 days; "Not checked" (muted) when a campaign likely
 * reached the account after its last check; nothing otherwise. The expiry never warns on its own.
 */
export function bankedCell(
  account: Pick<ProviderAccount, "banked_resets">,
  now = Date.now(),
): { text: string; caption: string; tone: "default" | "warning" | "muted"; detail: string; expiresAt: string | null; action: BankedAction | null } | null {
  const badge = bankedBadge(account, now);
  if (!badge) return null;
  if (badge.tone === "outline") return { text: "Not checked", caption: "", tone: "muted", detail: badge.detail, expiresAt: null, action: null };
  const live = liveGrants(account.banked_resets);
  const count = live.reduce((n, g) => n + g.resets_left, 0);
  const end = badge.expiresAt ? Date.parse(badge.expiresAt) : NaN;
  const caption = Number.isFinite(end) && end - now <= BANKED_EXPIRY_SHOW_MS ? `first expires in ${untilPrecise(end, now)}` : "";
  return { text: `${count} ${count === 1 ? "reset" : "resets"}`, caption, tone: badge.action ? "warning" : "default", detail: badge.detail, expiresAt: badge.expiresAt, action: badge.action };
}

// ── The expanded detail of an account row ────────────────────────────────────
// Short facts instead of sentences (owner feedback 2026-12-04: "a wall of text"). The sentences stay
// in `accountStatus` / `usageState` for the row's tooltips and for a state that is not the normal one.

/** One short fact: a muted lead-in and a value, or an instant shown through `Timestamp`. */
export interface DetailFact {
  key: string;
  /** Muted lead-in ("Target", "Ends", "Back"); "" when the value reads on its own. */
  label: string;
  value?: string;
  /** An instant, shown after the lead-in. */
  at?: string | null;
}

const capitalised = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * A live drain as the facts of the Now line: the weekly reading against its target, why it waits and
 * until when. `note` is the one sentence no figure carries (queued behind another drain, no room to
 * pull, sessions going back). Null without a live drain; an ended one is `drainEndedNote`.
 */
export function drainFacts(account: Pick<ProviderAccount, "drain">): { facts: DetailFact[]; note: string | null } | null {
  const drain = liveDrain(account);
  if (!drain) return null;
  if (drain.state === "returning")
    return {
      facts: [{ key: "reason", label: "", value: capitalised(drainEndText(drain.ended_reason)) }, ...(drain.ended_at ? [{ key: "done", label: "Done", at: drain.ended_at }] : [])],
      note: "Sessions go back to the pool.",
    };
  const target: DetailFact = { key: "target", label: "Target", value: `${drain.target_percent}% weekly` };
  if (drain.phase === "queued") return { facts: [target], note: "Another drain of this engine goes first." };
  const end: DetailFact = { key: "ends", label: isAutoDrain(drain) ? "Resets" : "Ends", at: drain.until };
  if (drain.phase === "waiting")
    return {
      facts: [target, { key: "waiting", label: "", value: capitalised(drainWaitingText(drain)) }, ...(drain.waiting_until ? [{ key: "back", label: "Back", at: drain.waiting_until }] : []), ...(isAutoDrain(drain) ? [end] : [])],
      note: null,
    };
  const reading = drain.weekly_percent === null ? "no reading" : `${Math.round(drain.weekly_percent)}%`;
  return {
    facts: [{ key: "weekly", label: "Weekly", value: `${reading} → ${drain.target_percent}%` }, end],
    note: drain.pull_room === false ? "No room left to move running sessions here." : null,
  };
}

/** An off-schedule reset per window as figures: "Weekly 88% → 3%", "2 d 23 h before schedule". */
export function earlyResetFacts(account: Pick<ProviderAccount, "early_reset">, now = Date.now()): { windows: Array<{ window: string; change: string; early: string }>; detectedAt: string } | null {
  if (!earlyResetBadge(account, now)) return null;
  const record = account.early_reset!;
  const observed = Date.parse(record.observed_at);
  return {
    detectedAt: record.detected_at,
    windows: record.resets.map((r) => {
      const scheduled = Date.parse(r.scheduled_reset_at);
      return {
        window: r.window === "short" ? "5-hour" : "Weekly",
        change: `${r.before}% → ${r.after}%`,
        early: Number.isFinite(scheduled) && Number.isFinite(observed) && scheduled > observed ? `${untilPrecise(scheduled, observed)} before schedule` : "",
      };
    }),
  };
}

/** Live grants that read the same, shown as one item ("3 × Fable reset"). */
export interface BankedGroup {
  key: string;
  kind: BankedResetKind;
  state: BankedResetGrant["state"];
  /** Resets left over the whole group, and how many its grants started with. */
  count: number;
  total: number;
  grants: BankedResetGrant[];
  /** The group's first end and, for a grant that has not started, its start. */
  endsAt: string | null;
  startsAt: string | null;
  advice: BankedResetAdvice | null;
  /** The provider's titles of the grants, each once. */
  labels: string[];
}

const GROUP_SPAN_MS = 3_600_000;
const near = (a: string | null, b: string | null): boolean => (a === null || b === null ? a === b : Math.abs(Date.parse(a) - Date.parse(b)) < GROUP_SPAN_MS);

/**
 * The live grants of an account as items. Grants of one kind and state that end within the same hour
 * and carry the same advice sentence are one item with their resets added up, so three identical
 * campaign grants are not printed three times. The server's order (soonest end first) is kept.
 */
export function bankedGroups(banked: BankedResets | null | undefined): BankedGroup[] {
  const groups: BankedGroup[] = [];
  for (const grant of liveGrants(banked)) {
    const advice = grant.advice ?? null;
    const group = groups.find((g) =>
      g.kind === grant.kind && g.state === grant.state && near(g.endsAt, grant.ends_at) && (grant.state !== "pending" || near(g.startsAt, grant.starts_at))
      && (g.advice?.state ?? null) === (advice?.state ?? null) && (g.advice?.text ?? "") === (advice?.text ?? "")
      && g.grants[0]!.use_requires_limit === grant.use_requires_limit);
    if (group) {
      group.count += grant.resets_left;
      group.total += grant.resets_total;
      group.grants.push(grant);
      if (!group.labels.includes(grant.label)) group.labels.push(grant.label);
    } else {
      groups.push({
        key: grant.grant_key, kind: grant.kind, state: grant.state, count: grant.resets_left, total: grant.resets_total, grants: [grant],
        endsAt: grant.ends_at, startsAt: grant.starts_at, advice, labels: [grant.label],
      });
    }
  }
  return groups;
}

/** "3 × Fable reset": the count as a figure, the kind in the singular. */
export const kindName = (kind: BankedResetKind): string => capitalised(KIND_WORDS[kind]);

/** "35 h", "45 min": the dry time a reset avoids. */
function gainSpan(hours: number): string {
  return hours >= 1 ? `${Math.round(hours)} h` : `${Math.max(1, Math.round(hours * 60))} min`;
}

/** What to do with a banked item, as a word and at most one short reason. */
export interface BankedVerdict {
  /** "Use now", "Use", "Keep", "Keep until needed", "Not needed by the pool", "Not usable", or the grant's state without advice. */
  word: string;
  /** The operator has something to do with it now or in the corridor. */
  act: boolean;
  /**
   * The hours the server recommends spending it in, written after the word and drawn on the track.
   * Only for a real corridor of a weekly or full reset; `from`/`until` of other advice mean something else.
   */
  corridor: { from: string; until: string } | null;
  /** `expires_unused`: where it would give back the most, should it be spent anyway. Never drawn. */
  best: { from: string; until: string } | null;
  /** A figure-based reason ("saves about 35 h without capacity"); "" when only the server's sentence says why. */
  reason: string;
}

/**
 * The verdict of one item from the server's advice (`advice.state`); the console never decides it.
 * `from`/`until` are a spending corridor only for `window` and for `use_now` of a weekly or full
 * reset; for a 5-hour or Fable reset `until` is the window's own reset, and for `expires_unused`
 * they name where the reset gives back the most, which is not a recommendation to use it.
 */
export function bankedVerdict(item: Pick<BankedResetGrant, "kind" | "state" | "use_requires_limit" | "percent_used"> & { advice?: BankedResetAdvice | null }): BankedVerdict {
  const advice = item.advice ?? null;
  const none = { act: false, corridor: null, best: null, reason: "" };
  if (!advice) return { ...none, word: STATE_WORDS[item.state] };
  const span = advice.from && advice.until ? { from: advice.from, until: advice.until } : null;
  const pooled = item.kind === "weekly" || item.kind === "full";
  const fable = item.kind === "fable" && typeof item.percent_used?.seven_day_overage_included === "number"
    ? `Fable used ${item.percent_used.seven_day_overage_included}% of the weekly limit` : "";
  const gain = pooled && typeof advice.gain_hours === "number" && advice.gain_hours > 0 ? `saves about ${gainSpan(advice.gain_hours)} without capacity` : "";
  switch (advice.state) {
    case "use_now":
      return { word: "Use now", act: true, corridor: pooled ? span : null, best: null, reason: gain || fable };
    case "window":
      return { word: "Use", act: true, corridor: span, best: null, reason: [item.use_requires_limit ? "once it hits its limit" : "", gain].filter(Boolean).join(" · ") };
    case "hold":
      return { ...none, word: "Keep", reason: fable };
    case "on_demand":
      return { ...none, word: "Keep until needed" };
    case "expires_unused":
      return { ...none, word: "Not needed by the pool", best: span };
    case "not_usable":
      return { ...none, word: item.state === "pending" ? STATE_WORDS.pending : "Not usable" };
    default:
      return { ...none, word: STATE_WORDS[item.state] };
  }
}

/**
 * Where a spending corridor sits on a line from now to the item's end, in percent of that line.
 * Null when it cannot be drawn truthfully: no end, an end in the past, or a corridor outside the line.
 */
export function corridorTrack(corridor: { from: string; until: string } | null, endsAt: string | null, now = Date.now()): { left: number; width: number } | null {
  const end = endsAt ? Date.parse(endsAt) : NaN;
  if (!corridor || !Number.isFinite(end) || end <= now) return null;
  const from = Math.max(now, Date.parse(corridor.from));
  const until = Math.min(end, Date.parse(corridor.until));
  if (!Number.isFinite(from) || !Number.isFinite(until) || until <= from) return null;
  const left = ((from - now) / (end - now)) * 100;
  const width = ((until - from) / (end - now)) * 100;
  return { left: Math.round(left * 10) / 10, width: Math.round(width * 10) / 10 };
}

/**
 * The Banked resets line of an account that lists nothing to use: unknown is never none (INT-6).
 * `text` is the state in two or three words, `hint` what it means.
 */
export function bankedEmpty(account: Pick<ProviderAccount, "banked_resets">): { text: string; hint: string } {
  const banked = account.banked_resets;
  if (!banked || !banked.checked_at) return { text: "Not checked yet", hint: "Read when a session runs on this account." };
  if (banked.eligible === false && banked.ineligible_reason === "no_grant") return { text: "None offered", hint: "Anthropic lists none for this account." };
  if (banked.eligible === false && !banked.eligible_at) return { text: "Not readable yet", hint: `Anthropic's answer: ${banked.ineligible_reason ?? "unknown reason"}.` };
  return { text: "None to use", hint: "" };
}

/**
 * The last check could not list the grants (Anthropic answered `surface` or `cli_version`), so the
 * ones shown are from the earlier reading `eligible_at`. Null when the list is the last check's.
 */
export function bankedStaleRead(banked: BankedResets | null | undefined): { listedAt: string; reason: string } | null {
  if (!banked || banked.eligible !== false || !banked.eligible_at || banked.ineligible_reason === "no_grant") return null;
  return { listedAt: banked.eligible_at, reason: banked.ineligible_reason ?? "unknown reason" };
}

// ── Off-schedule resets (server quota-reset-early.ts) ────────────────────────
/** Shown this long after detection (server `EARLY_RESET_SHOW_MS`). */
export const EARLY_RESET_SHOW_MS = 24 * 3_600_000;

/**
 * "Reset early" when the provider gave the account its quota back before the
 * window's scheduled reset (a free reset, a spent banked reset) within the last
 * day: one line per window in words, and when it was seen.
 */
/** The windows an off-schedule reset gave back within the last day, for the usage cells' caption. */
export function earlyResetWindows(account: Pick<ProviderAccount, "early_reset">, now = Date.now()): Set<"short" | "long"> {
  return earlyResetBadge(account, now) ? new Set(account.early_reset!.resets.map((r) => r.window)) : new Set();
}

export function earlyResetBadge(account: Pick<ProviderAccount, "early_reset">, now = Date.now()): { lines: string[]; detectedAt: string } | null {
  const record = account.early_reset;
  const at = record ? Date.parse(record.detected_at) : NaN;
  if (!record || !Number.isFinite(at) || now - at > EARLY_RESET_SHOW_MS || !record.resets.length) return null;
  const observed = Date.parse(record.observed_at);
  return {
    detectedAt: record.detected_at,
    lines: record.resets.map((r) => {
      const scheduled = Date.parse(r.scheduled_reset_at);
      const when = Number.isFinite(scheduled) && Number.isFinite(observed) && scheduled > observed ? `, ${untilPrecise(scheduled, observed)} before its scheduled reset` : "";
      return `${r.window === "short" ? "5-hour" : "Weekly"} limit back at ${r.after}% (was ${r.before}%)${when}.`;
    }),
  };
}

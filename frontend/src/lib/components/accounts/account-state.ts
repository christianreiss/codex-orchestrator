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

export const NEAR_QUOTA_PERCENT = 80;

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
  /** The one badge: "Login OK", "Login not checked", "Sign-in needed", … */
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
  account.drain && account.drain.state !== "ended" ? account.drain : null;

/** Loaded on purpose: a running drain is not a quota warning. */
export const isDraining = (account: Pick<ProviderAccount, "drain">): boolean => account.drain?.state === "active";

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
 * Whether a drain moves running sessions of this engine (every drain pulls
 * since 2026-11-30): Claude always switches live, any other engine once its
 * live switching is on (`liveSwitch` from `GET /admin/accounts/live-switch/:engine`;
 * unknown is off). Without it only new sessions come to the drained account.
 */
export const drainMovesRunning = (engine: Engine, liveSwitch: boolean | null | undefined): boolean => engine === "claude" || liveSwitch === true;

/** Why "Drain…" cannot be used on this account, or null when it can. */
export function drainUnavailable(account: ProviderAccount): string | null {
  if (account.drain_max_percent === undefined) return "This server does not offer account drains";
  if (account.drain_max_percent === null)
    return account.usage.current_window?.period === "monthly" ? "Drains need a weekly limit; this account has a monthly one" : "Drains need a weekly limit; none is known for this account";
  if (account.state !== "enabled" || account.verification_state !== "verified") return "Only an enabled, verified account can be drained";
  if (account.quota_policy?.unlimited) return "An unlimited account has no usage to drain";
  return null;
}

/** The refusal marker, while it still holds the account back. */
export function quotaExhausted(account: Pick<ProviderAccount, "quota_exhausted">, now = Date.now()): { until: string } | null {
  const until = account.quota_exhausted?.until;
  return until && Date.parse(until) > now ? { until } : null;
}

/** Highest usage percent across the windows an account reports, or null. */
export function peakUsage(account: ProviderAccount): number | null {
  const { usage } = account;
  const values = [usage.short_used_percent, usage.weekly_used_percent, usage.current_window?.used_percent, ...(usage.windows ?? []).map(window => window.used_percent)]
    .filter((value): value is number => typeof value === "number");
  return values.length ? Math.max(...values) : null;
}

export const isNearQuota = (account: ProviderAccount): boolean => !account.quota_policy?.unlimited && !isDraining(account) && (peakUsage(account) ?? 0) >= NEAR_QUOTA_PERCENT;

/** Enabled and verified: the account can take new sessions and live switches. */
export const isUsable = (account: ProviderAccount): boolean =>
  account.pool?.usable ?? (account.state === "enabled" && account.verification_state === "verified");

/**
 * The server's pool score as used (same rule as live switching, without the quota reserve), or the
 * highest window when it is absent. What is shown as used; `reservedScore` is what the rules compare.
 */
export function poolScore(account: ProviderAccount): number | null {
  if (account.pool) return account.pool.used !== undefined ? account.pool.used : account.pool.score;
  return account.quota_policy?.unlimited ? 0 : peakUsage(account);
}

/**
 * The quota reserve that counts now: points kept for the operator's own use, 0 while an overdrive
 * drain suspends it (0 without one or from an older server). The reserve editor reads `configuredReserve`.
 */
export const reservePercent = (account: Pick<ProviderAccount, "pool" | "reserve_percent">): number =>
  account.pool?.reserve_percent ?? account.reserve_percent ?? 0;

/** The configured quota reserve, also while an overdrive drain suspends it. */
export const configuredReserve = (account: Pick<ProviderAccount, "pool" | "reserve_percent">): number =>
  account.reserve_percent ?? account.pool?.reserve_percent ?? 0;

/** The pool score the rules compare: what is used plus the quota reserve (at most 100). */
export function reservedScore(account: ProviderAccount): number | null {
  if (account.pool) return account.pool.score;
  return poolScore(account);
}

/** A pool score in words: "87%", or "no reading yet" (never shown as 0%). */
export function scoreText(account: ProviderAccount): string {
  const score = poolScore(account);
  return score === null ? "no reading yet" : `${Math.round(score)}%`;
}

/**
 * Whether a window the account was read in has reset since that reading: its figure no longer says
 * anything about now, and the server scores the window as no reading until a new one arrives.
 */
export function resetPassed(account: Pick<ProviderAccount, "usage">, now = Date.now()): boolean {
  const { usage } = account;
  return ([[usage.short_used_percent, usage.short_resets_at], [usage.weekly_used_percent, usage.weekly_resets_at]] as const)
    .some(([used, reset]) => typeof used === "number" && !!reset && Date.parse(reset) <= now);
}

/** Why an account has no pool score: read once, but a reset passed since; or never read. */
export const unreadText = (account: ProviderAccount, now = Date.now()): string =>
  resetPassed(account, now) ? "not read since its reset" : "no reading yet";

const SERVER_READ_WORDS: Record<NonNullable<ProviderAccount["usage"]["server_read"]>["outcome"], string> = {
  read: "",
  no_window: "Anthropic's answer carried no current window",
  access_expired: "its access token has expired, and a usage read never spends the refresh token",
  no_credentials: "there is no verified login to read it with",
  rejected: "Anthropic refused its access token",
  unavailable: "Anthropic did not answer; the server tries again later",
};

/**
 * The usage tooltip line about the server's own read (Claude): that the reading came from it, or why
 * it could not read the account after its reset. Null when neither applies.
 */
export function serverReadNote(account: Pick<ProviderAccount, "usage">): string | null {
  const { usage } = account;
  if (usage.source === "server_read") return "Read by the server from Anthropic after the reset; no session had reported since.";
  const read = usage.server_read;
  if (!read || read.outcome === "read") return null;
  return `Not read since the reset: ${SERVER_READ_WORDS[read.outcome]}.`;
}

/** A usable account below the near-quota level. No reading yet counts as unused, as in the server policy. */
export const hasHeadroom = (account: ProviderAccount): boolean => isUsable(account) && (poolScore(account) ?? 0) < NEAR_QUOTA_PERCENT;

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
  /** Enabled accounts in use whose login nothing proves right now (not checked, or never verified). */
  unchecked: ProviderAccount[];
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

/** One window as the pool scores it: the server's value, else the raw reading. */
function windowValue(account: ProviderAccount, window: "short" | "weekly"): number | null {
  const value = account.pool && window in account.pool ? account.pool[window] : window === "short" ? account.usage.short_used_percent : account.usage.weekly_used_percent;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function average(values: (number | null)[]): number | null {
  const present = values.filter((value): value is number => value !== null);
  return present.length ? Math.round(present.reduce((sum, value) => sum + value, 0) / present.length) : null;
}

export function enginePools(accounts: readonly ProviderAccount[]): EnginePool[] {
  const engines = [...new Set(accounts.map((account) => account.engine))].sort((a, b) => ENGINE_ORDER.indexOf(a) - ENGINE_ORDER.indexOf(b));
  return engines.map((engine) => {
    const mine = accounts.filter((account) => account.engine === engine);
    const usable = mine.filter(isUsable);
    const headroom = usable.filter(hasHeadroom);
    // A draining account is full on purpose: never counted high (`isNearQuota` excludes it too).
    const high = mine.filter((account) => !isDraining(account) && (isNearQuota(account) || (isUsable(account) && !hasHeadroom(account))));
    const pooled = usable.length > 1;
    // Least used is a measured claim: an account without a current reading is unknown, not 0 %.
    const ok = usable.filter((account) => loginHealthOf(account) === "ok");
    const best = ok.filter((account) => poolScore(account) !== null).sort((a, b) => poolScore(a)! - poolScore(b)! || a.id - b.id)[0] ?? null;
    const unread = ok.filter((account) => poolScore(account) === null);
    return {
      engine, accounts: mine, usable, pooled, headroom, high, best, unread,
      nearQuota: pooled ? headroom.length === 0 : high.length > 0,
      attention: mine.filter(needsAttention),
      unchecked: mine.filter((account) => loginUnchecked(account)),
      draining: mine.filter(isDraining),
      avgShort: average(usable.map((account) => windowValue(account, "short"))),
      avgWeekly: average(usable.map((account) => windowValue(account, "weekly"))),
      reporting: usable.filter((account) => poolScore(account) !== null).length,
      shortReporting: usable.filter((account) => windowValue(account, "short") !== null).length,
      weeklyReporting: usable.filter((account) => windowValue(account, "weekly") !== null).length,
    };
  });
}

export type PoolState = { tone: "danger" | "warning" | "success"; label: string };

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The group header's one badge: logins first (a login the server cannot vouch for is never OK),
 * then the pool rule (never near quota while a usable account has headroom).
 */
export function poolState(pool: EnginePool): PoolState {
  if (pool.attention.length) return { tone: "danger", label: `${plural(pool.attention.length, "login", "logins")} ${pool.attention.length === 1 ? "needs" : "need"} attention` };
  if (!pool.usable.length) return { tone: "warning", label: "No usable account" };
  if (pool.unchecked.length) return { tone: "warning", label: `${plural(pool.unchecked.length, "login", "logins")} not checked` };
  if (pool.nearQuota) return { tone: "warning", label: pool.pooled ? "Pool near quota" : "Near quota" };
  return { tone: "success", label: "OK" };
}

/** The group header's drain line ("Draining: alpha@example.test"), or "" without a running drain. */
export function poolDrainText(pool: Pick<EnginePool, "draining">): string {
  return pool.draining.length ? `Draining: ${pool.draining.map(displayName).join(", ")}` : "";
}

/**
 * The group header's muted summary: "Weekly 60% avg · Least used DLS 15%". The average names its
 * coverage when an account does not report (an unmeasured account is not zero); the least-used
 * account is chosen only among accounts whose login is OK and that have a current reading, and it is
 * named only when there is a choice (two read accounts, or nothing unknown beside it). Accounts
 * without a current reading are named with the reason: "Private: not read since its reset".
 */
export function poolUsageText(pool: EnginePool, now = Date.now()): string {
  if (!pool.usable.length) return "";
  // Grok and Kimi Code report other windows (period, monthly); their rows show them, the pool score does not.
  if (!pool.reporting && pool.usable.some((account) => peakUsage(account) !== null)) return "";
  const parts: string[] = [];
  if (pool.avgWeekly !== null) parts.push(`Weekly ${pool.avgWeekly}% avg${pool.weeklyReporting < pool.usable.length ? ` (${pool.weeklyReporting} of ${pool.usable.length})` : ""}`);
  else if (pool.avgShort !== null) parts.push(`5-hour ${pool.avgShort}% avg${pool.shortReporting < pool.usable.length ? ` (${pool.shortReporting} of ${pool.usable.length})` : ""}`);
  else parts.push("No usage reported yet");
  const read = pool.usable.filter((account) => loginHealthOf(account) === "ok" && poolScore(account) !== null).length;
  if (pool.best && (read > 1 || !pool.unread.length)) parts.push(`Least used ${displayName(pool.best)} ${scoreText(pool.best)}`);
  for (const reason of ["not read since its reset", "no reading yet"]) {
    const names = pool.unread.filter((account) => unreadText(account, now) === reason).map(displayName);
    if (names.length) parts.push(`${names.join(", ")}: ${reason}`);
  }
  return parts.join(" · ");
}

/** The header tooltip: both averages with their coverage, and which accounts least-used leaves out. */
export function poolDetailText(pool: EnginePool): string {
  const of = pool.usable.length;
  const lines: string[] = [];
  if (pool.avgShort !== null) lines.push(`5-hour average ${pool.avgShort}% over ${pool.shortReporting} of ${of} usable accounts.`);
  if (pool.avgWeekly !== null) lines.push(`Weekly average ${pool.avgWeekly}% over ${pool.weeklyReporting} of ${of} usable accounts.`);
  const left = pool.usable.filter((account) => loginHealthOf(account) !== "ok");
  const inUse = left.filter((account) => loginInUse(account));
  const notOk = left.filter((account) => !loginInUse(account));
  if (notOk.length) lines.push(`Least used leaves out ${notOk.map(displayName).join(", ")}: login not OK.`);
  if (inUse.length) lines.push(`Least used leaves out ${inUse.map(displayName).join(", ")}: login in use, not proven right now.`);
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
export function longResetAt(account: ProviderAccount, now = Date.now()): number | null {
  if (account.state === "paused" || account.state === "removing") return null;
  if (account.quota_policy?.unlimited || account.usage.supported === false) return null;
  const grok = account.engine === "grok" ? account.usage.current_window : null;
  const used = grok ? grok.used_percent : account.usage.weekly_used_percent;
  const at = grok ? grok.resets_at : account.usage.weekly_resets_at;
  const time = at ? Date.parse(at) : NaN;
  return typeof used === "number" && Number.isFinite(used) && Number.isFinite(time) && time > now ? time : null;
}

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

const RESET_WORDS: Record<PoolReset["window"], string> = { short: "5-hour", weekly: "weekly", period: "billing period" };

/**
 * The group header's next-reset line: "Next weekly reset: DLS in 2 d 4 h", plus the next 5-hour
 * reset when an account still has that window. "" when no reset is known.
 */
export function poolNextResetText(pool: Pick<EnginePool, "usable">, now = Date.now()): string {
  const resets = poolResets(pool, now);
  const long = resets.find((reset) => reset.window !== "short");
  const short = resets.find((reset) => reset.window === "short");
  const parts: string[] = [];
  if (long) parts.push(`Next ${RESET_WORDS[long.window]} reset: ${displayName(long.account)} in ${long.in}`);
  if (short) parts.push(`next 5-hour reset: ${displayName(short.account)} in ${short.in}`);
  const text = parts.join(" · ");
  return text ? text[0]!.toUpperCase() + text.slice(1) : "";
}

/** The order of the long resets for the header tooltip: "Weekly resets: DLS in 2 d 4 h, Private in 5 d 8 h." */
export function poolResetOrderText(pool: Pick<EnginePool, "usable">, now = Date.now()): string {
  const long = poolResets(pool, now).filter((reset) => reset.window !== "short");
  if (long.length < 2) return "";
  return `${long[0]!.window === "period" ? "Billing periods reset" : "Weekly resets"}: ${long.map((reset) => `${displayName(reset.account)} in ${reset.in}`).join(", ")}.`;
}

/** A table entry: a single-account engine stays one row; an engine with several accounts becomes a group. */
export type AccountEntry =
  | { kind: "account"; account: ProviderAccount }
  | { kind: "group"; pool: EnginePool; rows: ProviderAccount[] };

/**
 * One entry per engine. `problems` (Accounts) leads with the engine that needs attention, then engine
 * order, and sorts group rows by their next reset (`sortAccounts`); `listed` (Overview) keeps the server order.
 */
export function accountEntries(accounts: readonly ProviderAccount[], order: "problems" | "listed" = "problems"): AccountEntry[] {
  const entries = enginePools(accounts).map((pool): AccountEntry =>
    pool.accounts.length > 1 ? { kind: "group", pool, rows: order === "problems" ? sortAccounts(pool.accounts) : pool.accounts } : { kind: "account", account: pool.accounts[0]! },
  );
  if (order === "listed") {
    const first = (entry: AccountEntry) => accounts.findIndex((account) => account.engine === entryEngine(entry));
    return entries.sort((a, b) => first(a) - first(b));
  }
  return entries.sort((a, b) => entryRank(a) - entryRank(b) || ENGINE_ORDER.indexOf(entryEngine(a)) - ENGINE_ORDER.indexOf(entryEngine(b)));
}

export const entryEngine = (entry: AccountEntry): ProviderAccount["engine"] => (entry.kind === "group" ? entry.pool.engine : entry.account.engine);

/** Problems first, as in `sortAccounts`: attention 0, login not checked, near quota or paused 1, the rest 2. */
export function entryRank(entry: AccountEntry): number {
  if (entry.kind === "account") return accountRank(entry.account);
  return entry.pool.attention.length ? 0 : entry.pool.nearQuota || !entry.pool.usable.length || entry.pool.unchecked.length ? 1 : 2;
}

export const entryKey = (entry: AccountEntry): string => (entry.kind === "group" ? `engine:${entry.pool.engine}` : `account:${entry.account.id}`);

/** Expanded groups as stored in the `open` URL parameter: a comma-separated engine list. */
export function parseOpen(value: string | null | undefined): Set<string> {
  return new Set((value ?? "").split(",").map((part) => part.trim()).filter(Boolean));
}

export function toggleOpen(value: string | null | undefined, engine: string): string {
  const open = parseOpen(value);
  if (open.has(engine)) open.delete(engine);
  else open.add(engine);
  return [...open].sort((a, b) => ENGINE_ORDER.indexOf(a) - ENGINE_ORDER.indexOf(b)).join(",");
}

/** The server's untouched default label ("Claude", "Claude account", "Claude 1"), which reads like the provider. */
export const isDefaultLabel = (label: string): boolean => /^(Claude|ChatGPT|Grok|Kimi Code)( account| \d+)?$/.test(label.trim());

/**
 * The name shown for an account. A default label would read like the provider itself, so it
 * shows the login e-mail when known, else "Claude account #1". Rename and search keep the stored label.
 */
export function displayName(account: Pick<ProviderAccount, "id" | "label" | "email">): string {
  if (!isDefaultLabel(account.label)) return account.label;
  return account.email || `${account.label.trim().replace(/( account| \d+)$/, "")} account #${account.id}`;
}

/**
 * Accounts counted in "near quota" totals. A high account of an engine whose pool still has
 * headroom is not counted: work continues on the other accounts. Single-account engines keep
 * the per-account rule.
 */
export function nearQuotaCounted(accounts: readonly ProviderAccount[]): ProviderAccount[] {
  return enginePools(accounts).flatMap((pool) => (pool.nearQuota ? pool.high : []));
}

/** Ids of accounts whose engine pool has headroom elsewhere, for the per-row status detail. */
export function poolCoveredIds(accounts: readonly ProviderAccount[]): Set<number> {
  return new Set(enginePools(accounts).flatMap((pool) => (pool.pooled && !pool.nearQuota ? pool.high.map((account) => account.id) : [])));
}

/**
 * The server's verdict on the login (`login_health`). An older server sends none: then the same
 * order without the proof, so a verified login whose access token expired is still not OK.
 */
export function loginHealthOf(account: ProviderAccount, now = Date.now()): LoginHealth {
  if (account.login_health) return account.login_health;
  if (account.refresh_state === "login_required") return "rejected";
  if (account.verification_state === "failed") return "failed";
  if (account.verification_state !== "verified") return "pending";
  const expires = account.access_expires_at ? Date.parse(account.access_expires_at) : NaN;
  return Number.isFinite(expires) && expires <= now ? "unchecked" : "ok";
}

/** Only a new sign-in repairs this login (the provider refused it, or its refresh token expired). */
export const loginNeedsRenewal = (account: ProviderAccount): boolean => loginHealthOf(account) === "rejected";

/** A host reported that the provider refused this login's refresh (Claude, cxx 0.9.218+). */
export const loginRejectedOnHost = (account: ProviderAccount): boolean =>
  account.refresh_state === "login_required" && account.refresh_error === "refresh_rejected";

/** The account to sign in with: the provider's e-mail when known, else the name shown. */
export const signInName = (account: ProviderAccount): string => account.provider_email || account.email || displayName(account);

export function needsAttention(account: ProviderAccount): boolean {
  const health = loginHealthOf(account);
  return health === "rejected" || health === "failed";
}

/** In use, but nothing proves its login works right now: never shown as OK. A "Login in use" account is not counted. */
export function loginUnchecked(account: ProviderAccount, now = Date.now()): boolean {
  if (account.state !== "enabled") return false;
  const health = loginHealthOf(account, now);
  if (health === "unchecked" && loginInUse(account, now)) return false;
  return health === "unchecked" || health === "pending" || loginOkUnproven(account);
}

/**
 * How old the last check of a "Login in use" may be: the verification worker's longest re-check
 * interval plus grace (`DEFAULT_LOGIN_CHECK_MAX_AGE_MS` in api/src/services/account-login-health.ts).
 */
export const IN_USE_CHECK_MAX_AGE_MS = 6 * 3_600_000 + 15 * 60_000;
/** How long past its access expiry a login in use stays "Login in use": a host uploads the renewed login 12–17 min after expiry. */
export const IN_USE_EXPIRED_GRACE_MS = 20 * 60_000;

const timeOf = (iso: string | null | undefined): number => (iso ? Date.parse(iso) : NaN);

/**
 * A login the server cannot count as proven (`login_health: unchecked`), but with positive evidence
 * that it works: sessions on a real host run on it right now, it was verified and checked within
 * the verification worker's interval, nothing says it needs a new sign-in, and its access token is
 * at most 20 minutes past expiry (the host using it renews it). It is still no switch target; the
 * console shows it neutral ("Login in use") and does not count it as not checked. `proof_gap` must
 * be `access_expired` with a known expiry or `check_stale`; anything else stays "Login not checked".
 */
export function loginInUse(account: ProviderAccount, now = Date.now()): boolean {
  if (account.state !== "enabled" || loginHealthOf(account, now) !== "unchecked") return false;
  if (account.verification_state !== "verified" || account.refresh_state === "login_required" || isPast(account.refresh_expires_at, now)) return false;
  if (!sessionHosts(account).length) return false;
  const checked = timeOf(account.login_checked_at ?? account.verification_checked_at);
  if (!Number.isFinite(checked) || now - checked > IN_USE_CHECK_MAX_AGE_MS) return false;
  const expires = timeOf(account.access_expires_at);
  if (account.proof_gap === "access_expired") return Number.isFinite(expires) && expires > now - IN_USE_EXPIRED_GRACE_MS;
  if (account.proof_gap === "check_stale") return !Number.isFinite(expires) || expires > now - IN_USE_EXPIRED_GRACE_MS;
  return false;
}

/**
 * The server calls the login OK but does not count it as proven (`proven: false`, an enabled
 * account): it is not a switch target, so it is not shown green either. An older server sends no
 * `proven`; then `login_health` alone decides.
 */
export const loginOkUnproven = (account: ProviderAccount): boolean =>
  account.state === "enabled" && account.proven === false && loginHealthOf(account) === "ok";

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
  rejected: "the provider rejected the login",
  login_required: "the login needs a new sign-in",
  unverifiable: "its access token expired and checking it would spend the refresh token a host may still use",
  rotated_elsewhere: "another holder renewed the login meanwhile",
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
  return `${name}'s login could not be proven just now${parts.length ? ` (${parts.join("; ")})` : ""}. Nothing moved.`;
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
  no_credentials: "no login to read with",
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
    case "proven": return { tone: "success", message: `${name}: login works.` };
    case "rejected":
    case "login_required":
      return { tone: "error", message: `${name}: the provider rejected this login${why(live.reason)}. Sign in again as ${signInAs}.` };
    case "unverifiable":
      return { tone: "info", message: `${name}: not checked. Its access token expired and a host may still be using the refresh token, so the check was skipped to avoid spending it.` };
    case "rotated_elsewhere":
      return { tone: "info", message: `${name}: another holder renewed this login just now. It counts as proven once that host's traffic or the next check confirms it.` };
    case "unavailable":
      return { tone: "warning", message: `${name}: the check could not run (runner unreachable or timed out)${why(live.reason)}. Nothing changed.` };
    case "account_unusable":
      return { tone: "info", message: `${name}: the account is gone or being removed; nothing was checked.` };
    case "no_credentials":
      return { tone: "error", message: `${name}: no credentials are stored to check.` };
    default:
      return live.ok ? { tone: "success", message: `${name}: login works.` } : { tone: "warning", message: `${name}: ${liveCheckText(live.code)}${why(live.reason)}.` };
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
const HOST_RENEWS = "A host that uses it renews it; if the provider refuses, it shows Sign-in needed.";

/** "Login in use" in words, by why the login is not proven (`proof_gap`); absolute times go in `times`. */
function inUseDetail(account: ProviderAccount, now: number): string {
  const checkedAt = account.login_checked_at ?? account.verification_checked_at;
  if (account.proof_gap === "check_stale") return `Checked ${readingAge(checkedAt, now)} and in use. It is re-checked before anything is moved onto it.`;
  const expires = timeOf(account.access_expires_at);
  const when = expires > now ? `expires in ${untilShort(expires, now)}` : `expired ${readingAge(account.access_expires_at, now)}`;
  const renewer = sessionHosts(account).length === 1 ? "the host using it" : "a host using it";
  return `Its access token ${when}; ${renewer} renews it and uploads the new one. Until then it is not used as a switch target; sessions on it carry on.`;
}

/** "Login not checked" in words, by `proof_gap`; it never claims a check is old when it is not. */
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
      if (Number.isFinite(checked)) return `Last checked ${readingAge(checkedAt, now)}; a check proves a login for 30 minutes, ${NOT_A_TARGET}.`;
      return `Nothing has checked this login yet, ${NOT_A_TARGET}.`;
    case "never_checked":
      return `Nothing has checked this login yet, ${NOT_A_TARGET}.`;
    default:
      // The proof counts the login as proven (Grok/Kimi: the server renews their short tokens itself),
      // although `login_health` reads unchecked: say only that, never "not proven".
      if (account.proven === true)
        return `The server counts this login as proven, but its access token ${Number.isFinite(expires) && expires <= now ? `expired ${readingAge(account.access_expires_at, now)}` : "expires within 15 minutes"}, so it is not shown as OK until a renewed token is stored.`;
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
  const health = loginHealthOf(account, now);
  const who = signInName(account);
  if (account.state === "removing")
    return { tone: "neutral", label: "Removing", detail: "Waiting for active sessions to finish; then the stored credentials are retired.", times: [], signIn: false };
  if (health === "rejected") {
    const refreshExpired = isPast(account.refresh_expires_at, now);
    const why = account.login_rejected_host
      ? `Claude Code on ${account.login_rejected_host} could not refresh this login: the provider rejected it.`
      : loginRejectedOnHost(account) && account.verification_reason
        ? sentence(account.verification_reason)
        : refreshExpired
          ? "Its refresh token has expired."
          : "The provider no longer accepts this login.";
    const times: StatusTime[] = [
      ...(account.login_rejected_at ? [{ label: "Rejected", at: account.login_rejected_at }] : []),
      ...(refreshExpired && account.refresh_expires_at ? [{ label: "Refresh token expired", at: account.refresh_expires_at }] : []),
      ...accessTime(account, now),
    ];
    return { tone: "danger", label: "Sign-in needed", detail: `${why} Sign in again as ${who}; nothing is moved onto it until then.`, times, signIn: true };
  }
  if (health === "failed") {
    const reason = account.verification_reason ? sentence(account.verification_reason) : "The last check of this login failed.";
    return { tone: "danger", label: "Login failed", detail: `${reason} Sign in again as ${who}, or replace the credentials.`, times: checkedTime(account, "Checked"), signIn: true };
  }
  if (account.state === "paused")
    return { tone: "neutral", label: "Paused", detail: `Not used for new sessions; running sessions move to another account whose login is proven.${health === "ok" ? "" : " Its login is not proven right now."}`, times: checkedTime(account), signIn: false };
  if (!engineOn) return { tone: "neutral", label: "Engine off", detail: "Disabled fleet-wide; the account is kept but not used.", times: [], signIn: false };
  if (health === "pending")
    return { tone: "warning", label: "Not verified yet", detail: account.verification_reason ? sentence(account.verification_reason) : "Waiting for the first check of this login.", times: [], signIn: false };
  const notes: string[] = [];
  // On a row the usage part says it (Now); only the one-part status carries it here.
  if (withUsage && isNearQuota(account)) notes.push(poolCovered ? "Near quota; other accounts of this engine have headroom." : "Near quota.");
  if (account.refresh_state && !["idle", "login_required"].includes(account.refresh_state)) notes.push(`Credential refresh: ${account.refresh_state.replaceAll("_", " ")}.`);
  const tail = notes.length ? ` ${notes.join(" ")}` : "";
  const exhausted = withUsage ? quotaExhausted(account, now) : null;
  if (exhausted)
    return {
      tone: "warning", label: "Usage limit reached",
      detail: "The provider refused a turn at its usage limit; new sessions use other accounts until then.",
      times: [{ label: "Back", at: exhausted.until }], signIn: false,
    };
  if (health === "unchecked") {
    const times = [...checkedTime(account), ...accessTime(account, now)];
    if (loginInUse(account, now))
      return { tone: "neutral", label: "Login in use", detail: inUseDetail(account, now) + tail, times, signIn: false };
    return { tone: "warning", label: "Login not checked", detail: uncheckedDetail(account, now) + tail, times, signIn: false };
  }
  if (loginOkUnproven(account))
    return {
      tone: "warning", label: "Login not recently checked",
      detail: `Not proven right now: ${proofGapText(account.proof_gap)}. It is not used as a switch target until a check proves it; sessions already on it carry on.${tail}`,
      times: [...checkedTime(account), ...accessTime(account, now)], signIn: false,
    };
  return {
    tone: "success", label: "Login OK",
    detail: (account.proven ? "Proven to work; running sessions may move here." : "Verified, and its access token is still valid.") + tail,
    times: [...checkedTime(account), ...accessTime(account, now)], signIn: false,
  };
}

/** The "Draining" / "Drain done" badge beside the status, or null. An ended drain is only a detail-row line. */
/** A server or provider reason as a sentence: capitalised, one closing period. */
export function sentence(text: string): string {
  const trimmed = text.trim().replace(/\.+$/, "");
  return trimmed ? `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}.` : "";
}

/** A reading's age, compact for a caption: "12 min ago", "43 h ago", "4 days ago"; "" when unknown. */
export function readingAge(at: string | null | undefined, now = Date.now()): string {
  const time = at ? Date.parse(at) : NaN;
  if (!Number.isFinite(time)) return "";
  const minutes = Math.max(0, Math.floor((now - time) / 60_000));
  if (minutes < 60) return `${Math.max(1, minutes)} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 72) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return `${days} days ago`;
}

/** The usage half of a row status: what the account is doing now. Null: idle. */
export interface UsageState {
  kind: "active" | "cooldown" | "reserve" | "draining";
  /** "Active", "Cooldown", "Reserve", "Draining", "Drain queued" or "Drain done". */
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
 * What the account is doing, in one word: Cooldown while the provider's refusal holds or while its
 * pool score is at or over the engine's hand-over ceiling (`drain_ceiling_percent`, 100 where the
 * server names none), until the windows over it reset; Draining (or Drain queued / Drain done)
 * while a drain steers it; Reserve when only its quota reserve takes it to the ceiling (the rest is
 * kept for the operator); Active with live sessions; otherwise idle (null). A provider refusal
 * outranks a drain; a drain outranks the ceiling, because a drain may run past it on purpose.
 */
export function usageState(account: ProviderAccount, hostNames: ReadonlyMap<number, string> = new Map(), now = Date.now()): UsageState | null {
  const where = sessionsText(account, hostNames);
  const tail = where ? ` ${where}.` : "";
  const exhausted = quotaExhausted(account, now);
  if (exhausted)
    return {
      kind: "cooldown", label: "Cooldown",
      detail: `The provider refused a turn at its usage limit; new sessions use other accounts until its limit resets.${tail}`,
      times: [{ label: "Resets", at: exhausted.until }],
    };
  const drain = drainBadge(account, now);
  if (drain) return { kind: "draining", label: drain.label, detail: `${drain.detail}${tail}`, times: drain.times };
  const score = poolScore(account);
  const reserved = reservedScore(account);
  const reserve = reservePercent(account);
  const ceiling = account.drain_ceiling_percent ?? 100;
  // The latest reset of the windows at the ceiling, with `extra` points (the reserve) added.
  const resetOver = (extra: number): string | undefined => {
    const cells = usageCells(account);
    const resets = [cells.short, cells.long]
      .filter((cell): cell is UsageCell => !!cell && typeof cell.used === "number" && cell.used + extra >= ceiling && !!cell.reset && Date.parse(cell.reset) > now)
      .map((cell) => cell.reset as string)
      .sort();
    return resets[resets.length - 1];
  };
  if (!account.quota_policy?.unlimited && score !== null && score >= ceiling) {
    const until = resetOver(0);
    return {
      kind: "cooldown", label: "Cooldown",
      detail: `At ${Math.round(score)}%, at or over the ${ceiling}% hand-over limit: running sessions move to other accounts and new ones start elsewhere until it resets.${tail}`,
      times: until ? [{ label: "Resets", at: until }] : [],
    };
  }
  if (!account.quota_policy?.unlimited && reserve > 0 && reserved !== null && reserved >= ceiling) {
    const until = resetOver(reserve);
    return {
      kind: "reserve", label: "Reserve",
      detail: `${reserve}% kept for your own use; sessions move to other accounts until it resets.${score === null ? "" : ` At ${Math.round(score)}% used.`}${tail}`,
      times: until ? [{ label: "Resets", at: until }] : [],
    };
  }
  if (account.sessions.length) return { kind: "active", label: "Active", detail: `In use: ${where}.`, times: [] };
  return null;
}

/** The two-part status of an account row: the login badge ("OK" when proven) and what the account is doing. */
export function rowStatus(account: ProviderAccount, engineOn: boolean, hostNames: ReadonlyMap<number, string> = new Map(), poolCovered = false, now = Date.now()): RowStatus {
  const login = accountStatus(account, engineOn, poolCovered, now, false);
  const ok = login.label === "Login OK";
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
}

/**
 * The two fixed usage columns (5-hour, Weekly) of a row. Grok's one reported period lands in the
 * long column with its own name; Kimi's monthly totals are not shown here (the detail row has them).
 */
export function usageCells(account: ProviderAccount): { short: UsageCell | null; long: UsageCell | null; note: string | null } {
  const cells = providerCells(account);
  const reserve = account.quota_policy?.unlimited ? 0 : reservePercent(account);
  if (!reserve) return cells;
  // The reserve is part of the provider's quota: marked on its windows, never on an emulated budget.
  const mark = (cell: UsageCell | null) => (cell && !cell.label?.startsWith("Emulated") ? { ...cell, reserve } : cell);
  return { ...cells, short: mark(cells.short), long: mark(cells.long) };
}

function providerCells(account: ProviderAccount): { short: UsageCell | null; long: UsageCell | null; note: string | null } {
  const usage = account.usage;
  const emulated = account.quota_snapshot?.short?.source === "emulated" ? account.quota_snapshot.short : null;
  const emulatedLabel = emulated ? `Emulated ${Math.round((emulated.limit_seconds ?? 18000) / 3600)}h` : null;
  const short: UsageCell | null = emulated ? { label: emulatedLabel, used: Math.round(emulated.used_percent), reset: emulated.resets_at } : null;
  if (account.engine === "grok") {
    const window = usage.current_window;
    const long = window ? { label: window.period === "weekly" ? null : window.period === "monthly" ? "Monthly" : "Period", used: window.used_percent, reset: window.resets_at } : null;
    return { short, long, note: long || short ? null : usage.checked_at ? "Usage unavailable" : "Waiting for usage data" };
  }
  if (account.engine === "kimi") {
    const windows = usage.windows ?? [];
    const five = windows.find((window) => window.kind === "five_hour");
    const week = windows.find((window) => window.kind === "weekly");
    return {
      short: short ?? (five ? { label: null, used: five.used_percent, reset: five.resets_at } : null),
      long: week ? { label: null, used: week.used_percent, reset: week.resets_at } : null,
      note: windows.length || short ? null : usage.checked_at ? "Usage unavailable" : "Waiting for usage data",
    };
  }
  if (usage.supported === false) return { short: null, long: null, note: "Quota not reported by this provider" };
  return {
    short: short ?? { label: null, used: usage.short_used_percent, reset: usage.short_resets_at },
    long: { label: null, used: usage.weekly_used_percent, reset: usage.weekly_resets_at },
    note: null,
  };
}

/** The Sessions cell: up to two host names, else "N hosts". */
export function sessionSummary(account: ProviderAccount, hostNames: ReadonlyMap<number, string>): { count: number; runner: boolean; hosts: Array<{ id: number; name: string }>; more: number } {
  const ids = sessionHosts(account);
  const hosts = ids.map((id) => ({ id, name: hostNames.get(id) ?? "Unknown host" }));
  return { count: account.sessions.length, runner: account.sessions.some((session) => session.host_id === 0), hosts: hosts.length <= 2 ? hosts : [], more: hosts.length > 2 ? hosts.length : 0 };
}

const ENGINE_ORDER = ["codex", "claude", "grok", "kimi"];

const accountRank = (account: ProviderAccount): number =>
  needsAttention(account) ? 0 : account.state === "paused" || loginUnchecked(account) || isNearQuota(account) ? 1 : 2;

/**
 * By engine, then by the next long reset, soonest first (2026-12-10, operator choice: by reset
 * only); accounts without a known reset (`longResetAt` null) last, then by name. Problems are not
 * moved up: their badge and "Needs you" carry them. Mirrored by `api/src/services/account-view.ts`.
 */
export function sortAccounts(accounts: ProviderAccount[], now = Date.now()): ProviderAccount[] {
  const reset = new Map(accounts.map((account) => [account.id, longResetAt(account, now) ?? Infinity]));
  return [...accounts].sort(
    (a, b) =>
      ENGINE_ORDER.indexOf(a.engine) - ENGINE_ORDER.indexOf(b.engine) ||
      (reset.get(a.id)! === reset.get(b.id)! ? 0 : reset.get(a.id)! < reset.get(b.id)! ? -1 : 1) ||
      a.label.localeCompare(b.label) ||
      a.id - b.id,
  );
}

export function matchesSearch(account: ProviderAccount, term: string): boolean {
  const needle = term.trim().toLowerCase();
  if (!needle) return true;
  return `${account.label} #${account.id} ${account.engine} ${account.plan?.name ?? ""}`.toLowerCase().includes(needle);
}

/** Distinct real host ids using the account (host 0 is the server-side runner). */
export function sessionHosts(account: ProviderAccount): number[] {
  return [...new Set(account.sessions.map((session) => session.host_id))].filter((id) => id !== 0);
}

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
 * A grant this close to its end is worth a warning tone here and a "Needs you" row on the Overview
 * (owner decision 2026-12-04: 10 days, was 72 h). The server ports it for Chatty's starters
 * (api/src/services/chatty/needs-you.ts).
 */
export const BANKED_EXPIRY_WARN_MS = 10 * 86_400_000;

/** "1 Fable reset", "2 weekly resets". */
export function kindCount(kind: BankedResetKind, count: number): string {
  return `${count} ${KIND_WORDS[kind]}${count === 1 ? "" : "s"}`;
}
export const kindDetail = (kind: BankedResetKind) => KIND_DETAIL[kind];
export const stateWords = (state: BankedResetGrant["state"]) => STATE_WORDS[state];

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

export interface BankedBadge {
  label: string;
  tone: "info" | "warning" | "outline";
  /** The tooltip: what is held, until when. */
  detail: string;
  expiresAt: string | null;
}

/**
 * The row badge: what the account holds and how soon the first one lapses ("1 reset · 3 d 4 h"),
 * warning-toned within 10 days. A never-checked account shows nothing here (its detail row says so);
 * one that likely holds a new campaign grant shows an outline "Reset not checked".
 */
export function bankedBadge(account: Pick<ProviderAccount, "banked_resets">, now = Date.now()): BankedBadge | null {
  const banked = account.banked_resets;
  if (!banked) return null;
  const live = liveGrants(banked);
  if (live.length) {
    const count = live.reduce((n, g) => n + g.resets_left, 0);
    const end = banked.next_expiry_at ? Date.parse(banked.next_expiry_at) : NaN;
    const soon = Number.isFinite(end) && end - now <= BANKED_EXPIRY_WARN_MS;
    const label = `${count} ${count === 1 ? "reset" : "resets"}${Number.isFinite(end) ? ` · ${untilPrecise(end, now)}` : ""}`;
    const detail = `Banked: ${heldText(live)}.${Number.isFinite(end) ? ` The first expires in ${untilPrecise(end, now)}.` : ""} Use it on claude.ai (Settings → Usage) or with /limit-reset in Claude Code.`;
    return { label, tone: soon ? "warning" : "info", detail, expiresAt: banked.next_expiry_at };
  }
  if (banked.likely_new_grant) {
    return {
      label: "Reset not checked",
      tone: "outline",
      detail: `Another account received "${banked.likely_new_grant.label}" after this one was last checked; it likely has it too. It is checked when a session runs on it.`,
      expiresAt: null,
    };
  }
  return null;
}

/** Beyond this the Banked column leaves out when the first reset lapses: it is not news yet. */
export const BANKED_EXPIRY_SHOW_MS = 30 * 86_400_000;

/**
 * The Banked column of a Claude row: "4 resets" with "first expires in 6 d 12 h" when that is within
 * 30 days (warning within 10 days), "Not checked" (muted) when a campaign likely reached the account
 * after its last check, nothing otherwise.
 */
export function bankedCell(
  account: Pick<ProviderAccount, "banked_resets">,
  now = Date.now(),
): { text: string; caption: string; tone: "default" | "warning" | "muted"; detail: string; expiresAt: string | null } | null {
  const badge = bankedBadge(account, now);
  if (!badge) return null;
  if (badge.tone === "outline") return { text: "Not checked", caption: "", tone: "muted", detail: badge.detail, expiresAt: null };
  const live = liveGrants(account.banked_resets);
  const count = live.reduce((n, g) => n + g.resets_left, 0);
  const end = badge.expiresAt ? Date.parse(badge.expiresAt) : NaN;
  const caption = Number.isFinite(end) && end - now <= BANKED_EXPIRY_SHOW_MS ? `first expires in ${untilPrecise(end, now)}` : "";
  return { text: `${count} ${count === 1 ? "reset" : "resets"}`, caption, tone: badge.tone === "warning" ? "warning" : "default", detail: badge.detail, expiresAt: badge.expiresAt };
}

/** The detail row's summary line for the account. */
export function bankedSummary(account: Pick<ProviderAccount, "banked_resets">): string {
  const banked = account.banked_resets;
  if (!banked || !banked.checked_at) return "Not checked yet: read when a session runs on this account.";
  if (banked.eligible === false && banked.ineligible_reason === "no_grant" && !liveGrants(banked).length)
    return "No reset offered: Anthropic lists none for this account.";
  if (banked.eligible === false && !banked.eligible_at)
    return `Not readable yet (${banked.ineligible_reason ?? "unknown reason"}).`;
  const live = liveGrants(banked);
  const parts = [live.length ? `Holds ${heldText(live)}` : "No reset to use"];
  if (banked.used) parts.push(`${banked.used} used`);
  return `${parts.join("; ")}.`;
}

/** The pool line over all accounts of an engine: "3 banked resets on 2 accounts · first expires: DLS in 2 d 4 h". */
export function poolBankedText(
  accounts: readonly ProviderAccount[],
  now = Date.now(),
): { text: string; head: string; soon: boolean; at: string | null; in: string | null; account: ProviderAccount | null } | null {
  let total = 0;
  let holders = 0;
  let first: { at: number; account: ProviderAccount } | null = null;
  for (const account of accounts) {
    const live = liveGrants(account.banked_resets);
    if (!live.length) continue;
    holders += 1;
    total += live.reduce((n, g) => n + g.resets_left, 0);
    const end = account.banked_resets?.next_expiry_at ? Date.parse(account.banked_resets.next_expiry_at) : NaN;
    if (Number.isFinite(end) && (!first || end < first.at)) first = { at: end, account };
  }
  if (!total) return null;
  const head = `${total} banked ${total === 1 ? "reset" : "resets"}${holders > 1 ? ` on ${holders} accounts` : ""}`;
  if (!first) return { text: head, head, soon: false, at: null, in: null, account: null };
  const until = untilPrecise(first.at, now);
  return {
    text: `${head} · first expires: ${displayName(first.account)} in ${until}`,
    head,
    soon: first.at - now <= BANKED_EXPIRY_WARN_MS,
    at: new Date(first.at).toISOString(),
    in: until,
    account: first.account,
  };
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
      return `${r.window === "short" ? "5-hour" : "Weekly"} limit back at ${r.after} % (was ${r.before} %)${when}.`;
    }),
  };
}

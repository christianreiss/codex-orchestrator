/**
 * What the Overview shows per engine and per fleet signal, as plain values. The rules are the
 * owning pages' own: pools from `enginePools` (Accounts), windows from `poolQuotaRows`, the
 * verdict and its words from the server's pace, agent
 * liveness from `liveness`/`isWorking` (Agents). Nothing here counts differently from them.
 *
 * Pure and import-free at runtime (relative pure modules only) so `node --test` can load it.
 */
import type { ProviderAccount } from "../../api/accounts";
import type { EnginePace, PaceChart } from "../../api/accounts-pace";
import type { AgentSessionRow } from "../../api/agentSessions";
import { displayName, loginHealthOf, notSwitchTargetsText, poolResets, resetPassed, type EnginePool } from "../accounts/account-state";
import { isWorking, liveness } from "../../agents/liveness";
import { needsOperatorListed } from "../../agents/inbox";
import { poolQuotaRows, type PoolQuotaRow } from "./account-usage";

/** One drawn window of an engine: the pool's mean over its usable accounts that report it. */
export interface EngineWindow extends PoolQuotaRow {
  /** Short column word: "5-hour", "Weekly", "Monthly", "Billing period", "Emulated 5-hour". */
  short: string;
}

/** The two columns every engine fills, plus any further windows (Kimi's monthly ones) as one caption. */
export interface EngineWindows {
  short: EngineWindow | null;
  long: EngineWindow | null;
  extra: EngineWindow[];
}

const SHORT_KEYS = new Set(["short", "five_hour"]);
const LONG_KEYS = new Set(["weekly", "current"]);

/** "Weekly window" → "Weekly", "Monthly usage" → "Monthly", "Current period" → "Billing period"; an unsized "Short window" keeps its noun. */
export function shortWindowLabel(label: string): string {
  if (label === "Current period") return "Billing period";
  if (/^short window$/i.test(label)) return "Short window";
  const trimmed = label.replace(/ (window|usage)$/i, "");
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

/**
 * The engine's windows sorted into the Overview's two columns. Codex and Claude report `short` and
 * `weekly`, Kimi Code `five_hour`, `weekly` and two monthly windows, Grok one `current` period.
 * A window no usable account reports is null: unknown, never 0 %.
 */
export function engineWindows(
  pool: Pick<EnginePool, "usable">,
  elapsedOf: Parameters<typeof poolQuotaRows>[1],
  now = Date.now(),
): EngineWindows {
  const rows = poolQuotaRows(pool.usable, elapsedOf, now).map((row) => ({ ...row, short: shortWindowLabel(row.label) }));
  return {
    short: rows.find((row) => SHORT_KEYS.has(row.key)) ?? null,
    long: rows.find((row) => LONG_KEYS.has(row.key)) ?? null,
    extra: rows.filter((row) => !SHORT_KEYS.has(row.key) && !LONG_KEYS.has(row.key)),
  };
}

/** "Monthly 18% · code 16%": the windows beyond the two columns, short enough for one line of a column. */
export function extraWindowsText(extra: readonly EngineWindow[]): string {
  // Kimi's two monthly windows, "Monthly total" and "Monthly code", share their first word; the total goes by it alone.
  const words = extra.map((row) => row.short.split(" "));
  const shared = words.length > 1 && words.every((parts) => parts.length > 1 && parts[0] === words[0]![0]) ? words[0]![0]! : "";
  const nameOf = (row: EngineWindow, index: number): string => {
    if (!shared) return row.short;
    const rest = words[index]!.slice(1).join(" ");
    return index > 0 ? rest : rest === "total" ? shared : `${shared} ${rest}`;
  };
  return extra.map((row, index) => `${nameOf(row, index)} ${Math.round(row.value)}%`).join(" · ");
}

/**
 * How a pool's figure is read: "average of 3", and the account nearest its limit, which the average
 * hides. Without a reading of every account it is "average of 2 of 3" or, with one reading, "1 of 3
 * accounts read". Null for one account and for accounts that all agree.
 */
export function coverage(window: Pick<PoolQuotaRow, "value" | "reporting" | "of" | "highest">): { text: string; highest: { percent: number; name: string } | null } | null {
  const { reporting, of } = window;
  if (of <= 1) return null;
  if (reporting === 1) return { text: `1 of ${of} accounts read`, highest: null };
  const percent = Math.round(window.highest.value);
  const apart = percent !== Math.round(window.value);
  if (!apart && reporting === of) return null;
  return { text: `average of ${reporting < of ? `${reporting} of ${of}` : of}`, highest: apart ? { percent, name: displayName(window.highest.account) } : null };
}

/** The engine's next reset: when an account gets capacity back first, and which one. */
export interface EngineReset {
  at: string;
  /** "Weekly", "Billing period", "5-hour" or the window's own word. */
  window: string;
  /** The account that resets first; null when only the pool's window says when (Kimi). */
  account: string | null;
}

const RESET_WINDOW: Record<string, string> = { weekly: "Weekly", period: "Billing period", short: "5-hour" };

/**
 * The next long reset of the engine's enabled accounts (as on Accounts: an account waiting for a
 * sign-in still gets its quota back), else the next 5-hour one. Kimi Code reports its windows in a
 * list `poolResets` does not read, so its reset comes from the pool's window, without a name.
 */
export function engineNextReset(pool: Pick<EnginePool, "accounts">, windows: EngineWindows, now = Date.now()): EngineReset | null {
  const resets = poolResets({ usable: pool.accounts.filter((account) => account.state === "enabled") }, now);
  const next = resets.find((reset) => reset.window !== "short") ?? resets[0];
  if (next) return { at: next.at, window: RESET_WINDOW[next.window] ?? next.window, account: displayName(next.account) };
  for (const window of [windows.long, windows.short]) {
    if (window?.reset && Date.parse(window.reset) > now) return { at: window.reset, window: window.short, account: null };
  }
  return null;
}

/** Readings behind the engine's means: the oldest one, and whether any is the last known (stale) one. */
export function engineReading(pool: Pick<EnginePool, "usable">): { oldest: string | null; stale: boolean } {
  const read = pool.usable.filter((account) => account.usage.fetched_at);
  const oldest = read.map((account) => account.usage.fetched_at!).sort()[0] ?? null;
  return { oldest, stale: read.some((account) => account.usage.stale) };
}

/**
 * The sign-ins of one engine in a phrase. `problem` marks the only case the row shows as a badge;
 * `href` (relative to the console base) is where its action is.
 */
export interface EngineLogins {
  text: string;
  tone: "danger" | "warning" | "default";
  problem: boolean;
  href?: string;
}

export function engineLogins(pool: EnginePool): EngineLogins {
  const total = pool.accounts.length;
  if (pool.attention.length) {
    const n = pool.attention.length;
    return { text: `${n} ${n === 1 ? "sign-in needs" : "sign-ins need"} attention`, tone: "danger", problem: true };
  }
  if (!pool.usable.length) return { text: "No usable account", tone: "warning", problem: true };
  // Only a sign-in whose renewal by the server failed warns (2026-12-15); Verify on its Accounts tab
  // proves it. A planned renewal and a login only not checked yet heal by themselves: plain "N of M OK".
  if (pool.unchecked.length) return { text: notSwitchTargetsText(pool.unchecked.length), tone: "warning", problem: true, href: `accounts?engine=${pool.engine}` };
  const ok = pool.accounts.filter((account) => account.state !== "removing" && loginHealthOf(account) === "ok").length;
  return { text: total === 1 ? (ok ? "OK" : "Not proven") : `${ok} of ${total} OK`, tone: "default", problem: false };
}

/** Why an engine has no window to draw: never shown as 0 %. */
export function noUsageText(pool: Pick<EnginePool, "usable">): string {
  if (!pool.usable.length) return "No usable account";
  if (pool.usable.every((account) => account.usage.supported === false)) return "Quota not reported";
  // A reset passed since the last reading: the pool scores it as unknown until a new one arrives.
  if (pool.usable.some((account) => resetPassed(account))) return "Not read since its reset";
  // Read, but the provider named no window (Grok without a current period, an empty Kimi list).
  if (pool.usable.some((account) => account.usage.fetched_at)) return "No quota windows reported";
  return "No reading yet";
}

/** Sessions running on the engine's accounts right now (a lease each). */
export const engineSessions = (pool: Pick<EnginePool, "accounts">): number =>
  pool.accounts.reduce((sum, account) => sum + account.sessions.length, 0);

/**
 * What the server's pace headline says after its verdict word, in the words of the bars beside it:
 * "Too hot: dry in 2 d 17 h" gives "full in 2 d 17 h", for a pool "all accounts full in 2 d 17 h"; a
 * headline that is only the verdict gives "". Unused quota is a sum over the accounts, so a pool's is
 * measured against one of them.
 */
export function paceDetail(pace: Pick<EnginePace, "text" | "accounts"> & { verdict?: EnginePace["verdict"] }, verdictLabel: string, nearQuota = false): string {
  // Near quota beside a pace that fits: the row already says "Near quota" by the bars and explains
  // it once under the verdict ("Resets before it runs out", FR-14), so the headline adds nothing (C-4).
  if (nearQuota && (pace.verdict === "on_course" || pace.verdict === "room")) return "";
  const headline = pace.text?.headline?.trim() ?? "";
  if (!headline || headline === verdictLabel) return "";
  const prefix = `${verdictLabel}:`;
  const pooled = pace.accounts.length > 1;
  return (headline.startsWith(prefix) ? headline.slice(prefix.length).trim() : headline)
    .replace(/^dry\b/, pooled ? "all accounts full" : "full")
    .replace(/^(\d+) points? expires? unused$/, pooled ? "$1% of one account will go unused" : "$1% will go unused");
}

/**
 * The pace pictures on one time axis, so "now" stands in one line through the rows. The server gives
 * every chart the same span around now; an engine without history, which alone is drawn from a day back,
 * reaches as far back as the others here.
 */
export function onOneAxis<Chart extends Pick<PaceChart, "history">>(charts: Partial<Record<string, Chart | null>> | undefined): Partial<Record<string, Chart>> {
  const shown = Object.entries(charts ?? {}).filter((entry): entry is [string, Chart] => Boolean(entry[1]));
  const history = shown.some(([, chart]) => chart.history);
  return Object.fromEntries(shown.map(([engine, chart]) => [engine, { ...chart, history }]));
}

/* ---------- fleet tier ---------- */

/** Live agents as the Agents list counts them: listed live, and of those working a turn now. */
export function agentCounts(sessions: readonly AgentSessionRow[], now = Date.now()): { live: number; working: number } {
  const live = sessions.filter((session) => liveness(session) === "live");
  return { live: live.length, working: live.filter((session) => isWorking(session, null, now)).length };
}

/**
 * Accounts of switched-on engines: how many, how many can take work, and the sign-in problems. An
 * account whose sign-in needs attention (rejected or failed) is not usable here, even while the
 * server's pool still lists it (an expired refresh token): the strip and Needs you agree (C-3).
 */
export function accountCounts(pools: readonly EnginePool[]): { total: number; usable: number; attention: number; paused: number } {
  const accounts: ProviderAccount[] = pools.flatMap((pool) => pool.accounts);
  return {
    total: accounts.length,
    usable: pools.reduce((sum, pool) => sum + pool.usable.filter((account) => !pool.attention.includes(account)).length, 0),
    attention: pools.reduce((sum, pool) => sum + pool.attention.length, 0),
    paused: accounts.filter((account) => account.state !== "enabled").length,
  };
}

/** One part of a status bar (`StackBar`): a count in words, never a made-up zero. */
export interface StatusSegment {
  id: string;
  label: string;
  count: number;
  tone: "primary" | "warning" | "muted" | "faint";
}

/**
 * Hosts by their state as the Hosts list words it (`hostStatusKind`): online, offline and not
 * installed yet. The caller passes each host's kind, so this stays import-free of the hosts API.
 */
export function hostBreakdown(kinds: readonly string[]): { total: number; online: number; segments: StatusSegment[] } {
  const count = (kind: string) => kinds.filter((k) => k === kind).length;
  const online = count("online");
  const notInstalled = count("not-installed");
  return {
    total: kinds.length,
    online,
    segments: [
      { id: "online", label: "online", count: online, tone: "primary" },
      { id: "offline", label: "offline", count: kinds.length - online - notInstalled, tone: "muted" },
      { id: "not-installed", label: "not installed yet", count: notInstalled, tone: "faint" },
    ],
  };
}

/**
 * Live agents as the Agents list counts them, split for the status bar: waiting for the operator
 * (the Needs-you rule, `needsOperatorListed`, first: an agent mid-turn that waits on an approval
 * waits on the operator), working a turn now, and ready. The three add up to `live`. A sleeping
 * agent that needs you is in Needs you but not here: the bar counts live agents only.
 */
export function agentBreakdown(sessions: readonly AgentSessionRow[], now = Date.now()): { live: number; working: number; segments: StatusSegment[] } {
  const live = sessions.filter((session) => liveness(session) === "live");
  const waiting = live.filter((session) => needsOperatorListed(session));
  const working = live.filter((session) => !waiting.includes(session) && isWorking(session, null, now));
  return {
    live: live.length,
    working: working.length,
    segments: [
      { id: "working", label: "working", count: working.length, tone: "primary" },
      { id: "needs-you", label: waiting.length === 1 ? "needs you" : "need you", count: waiting.length, tone: "warning" },
      { id: "ready", label: "ready", count: live.length - working.length - waiting.length, tone: "faint" },
    ],
  };
}

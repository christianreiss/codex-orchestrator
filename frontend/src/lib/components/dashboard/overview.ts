/**
 * What the Overview shows per engine and per fleet signal, as plain values. The rules are the
 * owning pages' own: pools from `enginePools` (Accounts), windows from `poolQuotaRows`, the
 * verdict and its words from the server's pace, runner states from `runnerToken`, agent
 * liveness from `liveness`/`isWorking` (Agents). Nothing here counts differently from them.
 *
 * Pure and import-free at runtime (relative pure modules only) so `node --test` can load it.
 */
import type { ProviderAccount } from "../../api/accounts";
import type { EnginePace } from "../../api/accounts-pace";
import type { AgentSessionRow } from "../../api/agentSessions";
import type { RunnerStatus } from "../../api/runner";
import type { Engine } from "../../constants/engines";
import { displayName, loginHealthOf, notSwitchTargetsText, poolResets, resetPassed, type EnginePool } from "../accounts/account-state";
import { isWorking, liveness } from "../../agents/liveness";
import { poolQuotaRows, type PoolQuotaRow } from "./account-usage";
import { runnerEngineStatus, runnerToken } from "./runner-state";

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

/** "Monthly: total 18% · code 16%": the windows beyond the two columns, in one line. */
export function extraWindowsText(extra: readonly EngineWindow[]): string {
  // Kimi's two monthly windows share their first word: "Monthly: total 18% · code 16%".
  const words = extra.map((row) => row.short.split(" "));
  const shared = words.length > 1 && words.every((parts) => parts.length > 1 && parts[0] === words[0]![0]) ? words[0]![0]! : "";
  const parts = extra.map((row, index) => `${shared ? words[index]!.slice(1).join(" ") : row.short} ${Math.round(row.value)}%`);
  return shared ? `${shared}: ${parts.join(" · ")}` : parts.join(" · ");
}

/** How a pool mean is read: "avg of 3", "avg of 2 of 3" (one usable account without a reading), or "" for one account. */
export function coverageText(window: Pick<PoolQuotaRow, "reporting" | "of">): string {
  if (window.of <= 1) return "";
  return window.reporting < window.of ? `avg of ${window.reporting} of ${window.of}` : `avg of ${window.of}`;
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
  // D-10: only a resting login whose access token expired warns; Verify on its Accounts tab proves it.
  // A login that is only not checked yet heals by itself and stays in the plain "N of M OK".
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
 * The part of the server's pace headline after its verdict word: "Too hot: dry in 2 d 17 h" with the
 * verdict "Too hot" gives "dry in 2 d 17 h"; a headline that is only the verdict gives "".
 */
export function paceDetail(pace: Pick<EnginePace, "text"> & { verdict?: EnginePace["verdict"] }, verdictLabel: string, nearQuota = false): string {
  // Near quota beside a pace that fits: the row already says "Near quota" by the bars and explains
  // it once under the verdict ("Resets before it runs out", FR-14), so the headline adds nothing (C-4).
  if (nearQuota && (pace.verdict === "on_course" || pace.verdict === "room")) return "";
  const headline = pace.text?.headline?.trim() ?? "";
  if (!headline || headline === verdictLabel) return "";
  const prefix = `${verdictLabel}:`;
  return headline.startsWith(prefix) ? headline.slice(prefix.length).trim() : headline;
}

/* ---------- fleet tier ---------- */

/** Live agents as the Agents list counts them: listed live, and of those working a turn now. */
export function agentCounts(sessions: readonly AgentSessionRow[], now = Date.now()): { live: number; working: number } {
  const live = sessions.filter((session) => liveness(session) === "live");
  return { live: live.length, working: live.filter((session) => isWorking(session, null, now)).length };
}

/**
 * Credential check over the switched-on engines. `state` is the shared runner's own: `none` while
 * the server reported no runner status (unknown, never "not configured"), `unconfigured` without a
 * runner URL (a setup state: existing credentials keep serving, new ones cannot be stored), `unavailable`
 * for a configured runner that cannot run (its shared secret is missing).
 */
export interface RunnerSummary {
  state: "ready" | "unavailable" | "unconfigured" | "none";
  ok: number;
  failed: number;
  /** Engines whose check is running now: neither a verdict nor "not checked yet". */
  running: number;
  of: number;
  /** The newest check of any shown engine. */
  checkedAt: string | null;
}

/**
 * The Fleet strip's credential-check figure. Only checked engines are counted: an engine that was
 * never checked has no verdict and is named beside the figure, never folded into "0 of 4" (C-1).
 */
export function credentialFigure(r: Pick<RunnerSummary, "ok" | "failed" | "of"> & { running?: number }): { value?: string; word?: string; label: string; unchecked: number } {
  const checked = r.ok + r.failed;
  const running = r.running ?? 0;
  const unchecked = Math.max(0, r.of - checked - running);
  // A check in progress is neither a verdict nor "not checked yet": it is named on its own.
  const rest = [unchecked ? `${unchecked} not checked yet` : "", running ? `${running} being checked` : ""].filter(Boolean).join(" · ");
  if (r.of === 0) return { word: "Nothing to check", label: "credential check", unchecked };
  if (checked === 0) return { word: running ? "Checking" : "Not checked yet", label: rest && running ? `credential check · ${rest}` : "credential check", unchecked };
  if (!rest) return { value: `${r.ok} of ${r.of}`, label: "engines pass the credential check", unchecked };
  return { value: `${r.ok} of ${checked}`, label: `checked ${checked === 1 ? "engine passes" : "engines pass"} the credential check · ${rest}`, unchecked };
}

export function runnerSummary(runner: RunnerStatus | null, engines: readonly Engine[]): RunnerSummary {
  const tokens = engines.map((engine) => runnerToken(runner, engine));
  const checks = engines
    .map((engine) => { const status = runnerEngineStatus(runner, engine); return status?.last_check ?? status?.last_run ?? null; })
    .filter((at): at is string => Boolean(at) && Number.isFinite(Date.parse(at!)))
    .sort();
  const state = !runner ? "none" : !runner.configured ? "unconfigured" : runner.ready ? "ready" : "unavailable";
  return {
    state,
    ok: tokens.filter((token) => token === "ok").length,
    failed: tokens.filter((token) => token === "fail").length,
    running: tokens.filter((token) => token === "running").length,
    of: engines.length,
    checkedAt: checks.at(-1) ?? null,
  };
}

/** Accounts of switched-on engines: how many, how many can take work, and the sign-in problems. */
export function accountCounts(pools: readonly EnginePool[]): { total: number; usable: number; attention: number; paused: number } {
  const accounts: ProviderAccount[] = pools.flatMap((pool) => pool.accounts);
  return {
    total: accounts.length,
    usable: pools.reduce((sum, pool) => sum + pool.usable.length, 0),
    attention: pools.reduce((sum, pool) => sum + pool.attention.length, 0),
    paused: accounts.filter((account) => account.state !== "enabled").length,
  };
}

/**
 * The account rules, shared by the API and the console. The console's
 * `frontend/src/lib/components/accounts/account-state.ts` imports this file
 * (so it must stay free of imports) and adds the words; the Android companion
 * (`GET /companion/v1/accounts`) gets the **codes** and localises them itself.
 * `test/unit/companion/accounts-parity.test.ts` maps every code to the
 * console's label and fails if a rule is written into the console again.
 *
 * Input is one `GET /admin/accounts` row (the listing plus `pool` from
 * `poolPosition` and `drain` from `withAccountDrains`). Scores come from
 * `pool.*`, which the server computes (`quotaWindowScore`); only the helpers
 * marked "raw readings" below read `usage.*` themselves.
 */

export const NEAR_QUOTA_PERCENT = 80;
/** `UsageCell.svelte`: the bar turns warning at 80 % and danger at 95 %. */
export const USAGE_WARN_PERCENT = 80;
export const USAGE_CRITICAL_PERCENT = 95;

const ENGINE_ORDER = ['codex', 'claude', 'grok', 'kimi'];

export type LoginHealth = 'ok' | 'unchecked' | 'rejected' | 'failed' | 'pending';
export type AccountTone = 'success' | 'warning' | 'danger' | 'neutral';

/**
 * The server's planned renewal of a resting Claude/Codex login (`renewal`, account-renewal.ts).
 * `failure` says why a `failed` one failed; null otherwise.
 */
export interface RenewalRow {
  state: 'scheduled' | 'overdue' | 'recovering' | 'failed';
  due_at: string;
  failure: { code: string; at: string | null; reason: string | null; attempts: number } | null;
}

/** A planned renewal is overdue once it is this far past `due_at`: one policy pass (1 min) plus 10 min. */
export const RENEWAL_OVERDUE_GRACE_MS = 11 * 60_000;

export interface DrainRow {
  state: 'active' | 'returning' | 'ended';
  phase: 'open' | 'queued' | 'waiting' | 'returning' | 'ended';
  target_percent: number;
  weekly_percent: number | null;
  until: string;
  ended_at: string | null;
  waiting_until: string | null;
  waiting_reason?: string | null;
}

export interface UsageWindowRow {
  kind: string;
  used_percent: number;
  resets_at: string | null;
}

export interface AccountRow {
  id: number;
  engine: string;
  label: string;
  email?: string | null;
  provider_email?: string | null;
  state: string;
  verification_state: string;
  verification_reason?: string | null;
  verification_checked_at?: string | null;
  refresh_state?: string | null;
  access_expires_at?: string | null;
  refresh_expires_at?: string | null;
  login_health?: LoginHealth;
  login_checked_at?: string | null;
  login_rejected_host?: string | null;
  proven?: boolean;
  proof_gap?: string | null;
  /** The server's planned renewal (absent on older servers; null when the server does not renew it). */
  renewal?: RenewalRow | null;
  usage: {
    fetched_at: string | null;
    stale: boolean;
    supported?: boolean;
    checked_at?: string | null;
    short_used_percent?: number | null;
    short_resets_at?: string | null;
    short_limit_seconds?: number | null;
    weekly_used_percent?: number | null;
    weekly_resets_at?: string | null;
    weekly_limit_seconds?: number | null;
    windows?: UsageWindowRow[];
    /** Claude: who took the newest reading, `statusline` or `server_read`. */
    source?: string | null;
    /** Claude: the server's last read after a reset, while it concerns the newest reading. */
    server_read?: { outcome: string; at: string; reason: string | null } | null;
    current_window?: { used_percent: number; period: string | null; resets_at: string | null } | null;
  };
  quota_snapshot?: { short?: { source: string; used_percent: number; limit_seconds: number | null; resets_at: string | null; observed_at?: string | null } | null } | null;
  quota_policy?: { unlimited?: boolean } | null;
  /** The provider's refusal (`account_quota_exhausted_<id>`); `window` is absent on older servers. */
  quota_exhausted?: { until: string; window?: 'short' | 'long' | null; at?: string } | null;
  /**
   * Live sessions. `since`: when the session started; `host_reported_at`: the host's last Claude usage
   * report (null: none on record). Both absent on older servers, which never reads as silent.
   */
  sessions: ReadonlyArray<{ host_id: number; since?: string | null; host_reported_at?: string | null }>;
  /** `score` carries the quota reserve; `used` is the raw figure (absent on older servers: `score`). */
  pool?: { score: number | null; used?: number | null; reserve_percent?: number; short?: number | null; weekly?: number | null; usable: boolean };
  drain?: DrainRow | null;
  drain_ceiling_percent?: number | null;
}

// ---------------------------------------------------------------------------
// Drains and refusals

/** A drain that still steers the account (running or handing back). */
export const liveDrain = (account: Pick<AccountRow, 'drain'>): DrainRow | null =>
  account.drain && account.drain.state !== 'ended' ? account.drain : null;

export const isDraining = (account: Pick<AccountRow, 'drain'>): boolean => account.drain?.state === 'active';

/** The refusal marker, while it still holds the account back; `window` null when the provider did not say which. */
export function quotaExhausted(account: Pick<AccountRow, 'quota_exhausted'>, now: number): { until: string; window: 'short' | 'long' | null } | null {
  const until = account.quota_exhausted?.until;
  return until && Date.parse(until) > now ? { until, window: account.quota_exhausted?.window ?? null } : null;
}

/**
 * A window's figure and reset as they stand now (2026-12-16). While a refusal holds a window, that
 * window is full, whatever the older reading says; a refusal without a known window marks none.
 */
export function windowNow(
  account: Pick<AccountRow, 'quota_exhausted'>,
  window: 'short' | 'long',
  used: number | null | undefined,
  reset: string | null | undefined,
  now: number,
): { used: number | null; reset: string | null; refused: boolean } {
  const marker = quotaExhausted(account, now);
  if (marker?.window !== window) return { used: used ?? null, reset: reset ?? null, refused: false };
  return { used: 100, reset: reset && Date.parse(reset) > now ? reset : marker.until, refused: true };
}

/**
 * A refused account heals by itself at the reset, so its "At limit" reads neutral (operator rule C1,
 * 2026-12-15). It warns only when no other usable account of its engine has room: no other account
 * with headroom (`hasHeadroom`) that is not refused itself, the pool rule the console's calm meters use.
 */
export function atLimitWarns(account: AccountRow, accounts: readonly AccountRow[], now: number): boolean {
  if (!quotaExhausted(account, now)) return false;
  return !accounts.some((other) => other.id !== account.id && other.engine === account.engine && hasHeadroom(other) && !quotaExhausted(other, now));
}

// ---------------------------------------------------------------------------
// Scores (re-sync with the console when a window past its reset changes meaning)

/** Raw readings: highest usage percent across the windows an account reports, or null. */
export function peakUsage(account: AccountRow): number | null {
  const { usage } = account;
  const values = [usage.short_used_percent, usage.weekly_used_percent, usage.current_window?.used_percent, ...(usage.windows ?? []).map((w) => w.used_percent)]
    .filter((value): value is number => typeof value === 'number');
  return values.length ? Math.max(...values) : null;
}

export const isNearQuota = (account: AccountRow): boolean =>
  !account.quota_policy?.unlimited && !isDraining(account) && (peakUsage(account) ?? 0) >= NEAR_QUOTA_PERCENT;

export const isUsable = (account: AccountRow): boolean =>
  account.pool?.usable ?? (account.state === 'enabled' && account.verification_state === 'verified');

/** The server's pool score as used (raw, without the quota reserve), or the highest window when it is absent. */
export function poolScore(account: AccountRow): number | null {
  if (account.pool) return account.pool.used !== undefined ? account.pool.used : account.pool.score;
  return account.quota_policy?.unlimited ? 0 : peakUsage(account);
}

/** The account's quota reserve (0 without one or from an older server). */
export const reservePercent = (account: AccountRow): number => account.pool?.reserve_percent ?? 0;

/** The pool score the rules compare: what is used plus the quota reserve (console `reservedScore`). */
export function reservedScore(account: AccountRow): number | null {
  if (account.pool) return account.pool.score;
  return poolScore(account);
}

/**
 * Raw readings: whether a window the account was read in has reset since that reading (console
 * `resetPassed`); the server then scores it as no reading until a new one arrives.
 */
export function resetPassed(account: Pick<AccountRow, 'usage'>, now: number): boolean {
  const { usage } = account;
  return ([[usage.short_used_percent, usage.short_resets_at], [usage.weekly_used_percent, usage.weekly_resets_at]] as const)
    .some(([used, reset]) => typeof used === 'number' && !!reset && Date.parse(reset) <= now);
}

/** Why an account has no pool score (console `unreadText`): read once but a reset passed since, or never read. */
export const unreadText = (account: AccountRow, now: number): 'reset_passed' | 'never_read' =>
  resetPassed(account, now) ? 'reset_passed' : 'never_read';

/**
 * The server's own read of a Claude account (console `serverReadNote`): `read_by_server` when the
 * reading came from it, else why it could not read the account after its reset; null otherwise.
 */
export function serverReadNote(account: Pick<AccountRow, 'usage'>): string | null {
  const { usage } = account;
  if (usage.source === 'server_read') return 'read_by_server';
  const read = usage.server_read;
  return !read || read.outcome === 'read' ? null : read.outcome;
}

export const hasHeadroom = (account: AccountRow): boolean => isUsable(account) && (poolScore(account) ?? 0) < NEAR_QUOTA_PERCENT;

/** One window as the pool scores it: the server's value, else the raw reading. */
function windowValue(account: AccountRow, window: 'short' | 'weekly', now: number): number | null {
  const scored = account.pool && window in account.pool ? account.pool[window] : window === 'short' ? account.usage.short_used_percent : account.usage.weekly_used_percent;
  const { used: value } = windowNow(account, window === 'short' ? 'short' : 'long', scored, null, now);
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function average(values: (number | null)[]): number | null {
  const present = values.filter((value): value is number => value !== null);
  return present.length ? Math.round(present.reduce((sum, value) => sum + value, 0) / present.length) : null;
}

// ---------------------------------------------------------------------------
// Logins

/** The server's verdict on the login; the same derivation as the console for a row without one. */
export function loginHealthOf(account: AccountRow, now: number): LoginHealth {
  if (account.login_health) return account.login_health;
  if (account.refresh_state === 'login_required') return 'rejected';
  if (account.verification_state === 'failed') return 'failed';
  if (account.verification_state !== 'verified') return 'pending';
  const expires = account.access_expires_at ? Date.parse(account.access_expires_at) : NaN;
  return Number.isFinite(expires) && expires <= now ? 'unchecked' : 'ok';
}

/**
 * A login that only a person can repair (sign in again, or fix the failed check). An account being
 * removed is not counted: renewing a login that is about to go is no task (audit OVERVIEW-12).
 */
export function needsAttention(account: AccountRow, now: number): boolean {
  if (account.state === 'removing') return false;
  const health = loginHealthOf(account, now);
  return health === 'rejected' || health === 'failed';
}

export const loginOkUnproven = (account: AccountRow, now: number): boolean =>
  account.state === 'enabled' && account.proven === false && loginHealthOf(account, now) === 'ok';

/**
 * How the server's renewal of the login stands now (account-renewal.ts), or null when it does not
 * renew it. `scheduled` turns `overdue` by the clock, so a row read a while ago still says the truth.
 */
export function renewalState(account: Pick<AccountRow, 'renewal'>, now: number): RenewalRow['state'] | null {
  const renewal = account.renewal;
  if (!renewal) return null;
  if (renewal.state === 'failed' || renewal.state === 'recovering') return renewal.state;
  const due = Date.parse(renewal.due_at);
  return renewal.state === 'overdue' || (Number.isFinite(due) && now > due + RENEWAL_OVERDUE_GRACE_MS) ? 'overdue' : 'scheduled';
}

/** The server renews or repairs the login by itself (scheduled, pending past its time, recovering): neutral words, no count. */
export const renewalPlanned = (account: Pick<AccountRow, 'renewal'>, now: number): boolean => {
  const state = renewalState(account, now);
  return state === 'scheduled' || state === 'overdue' || state === 'recovering';
};

/**
 * The one not-checked login that is the operator's to act on (operator rule, 2026-12-15, refining
 * decision D-10): an enabled account whose access token has expired (`proof_gap: access_expired`, and
 * not "Sign-in in use") and whose renewal by the server ran and failed (`renewal.state: failed`). It
 * is no switch target, nothing renews it by itself, and Verify proves it now. A sign-in becomes a
 * warning only after a check or renewal failed: a planned or pending renewal, a login no worker renews
 * (a single account, which a host renews when it uses it) and every other unproven login are neutral
 * and not counted. Console `loginUnchecked`; it counts as `pool.unchecked`.
 */
export function loginUnchecked(account: AccountRow, now: number): boolean {
  if (account.state !== 'enabled' || !accessExpiredGap(account, now)) return false;
  if (renewalState(account, now) !== 'failed') return false;
  const health = loginHealthOf(account, now);
  if (health === 'unchecked') return !loginInUse(account, now);
  return loginOkUnproven(account, now);
}

/** The proof gap is the access token (an older server sends no `proof_gap`: its expiry has passed). */
function accessExpiredGap(account: AccountRow, now: number): boolean {
  if (account.proof_gap !== undefined) return account.proof_gap === 'access_expired';
  const expires = account.access_expires_at ? Date.parse(account.access_expires_at) : NaN;
  return account.proven !== true && Number.isFinite(expires) && expires <= now;
}

/** Console `IN_USE_CHECK_MAX_AGE_MS`. */
export const IN_USE_CHECK_MAX_AGE_MS = 6 * 3_600_000 + 15 * 60_000;
/** Console `IN_USE_EXPIRED_GRACE_MS`: how long past its access expiry a login in use stays `in_use`. */
export const IN_USE_EXPIRED_GRACE_MS = 20 * 60_000;

const timeOf = (iso: string | null | undefined): number => (iso ? Date.parse(iso) : NaN);

/**
 * Console `loginInUse`: `login_health: unchecked`, but sessions on a real host
 * run on it now, it is verified and was checked within the worker's interval,
 * nothing says it needs a new sign-in, and its access token is at most 20 min
 * past expiry. Still no switch target; only the status reads neutral.
 */
export function loginInUse(account: AccountRow, now: number): boolean {
  if (account.state !== 'enabled' || loginHealthOf(account, now) !== 'unchecked') return false;
  // The provider just refused its refresh token: being repaired, not in use.
  if (renewalState(account, now) === 'recovering') return false;
  const refreshEnds = timeOf(account.refresh_expires_at);
  if (account.verification_state !== 'verified' || account.refresh_state === 'login_required' || (Number.isFinite(refreshEnds) && refreshEnds <= now)) return false;
  if (!sessionHosts(account).length) return false;
  const checked = timeOf(account.login_checked_at ?? account.verification_checked_at);
  if (!Number.isFinite(checked) || now - checked > IN_USE_CHECK_MAX_AGE_MS) return false;
  const expires = timeOf(account.access_expires_at);
  if (account.proof_gap === 'access_expired') return Number.isFinite(expires) && expires > now - IN_USE_EXPIRED_GRACE_MS;
  if (account.proof_gap === 'check_stale') return !Number.isFinite(expires) || expires > now - IN_USE_EXPIRED_GRACE_MS;
  return false;
}

/** `accountStatus` outcomes, in the console's order of evaluation. */
export type LoginCode = 'removing' | 'rejected' | 'failed' | 'paused' | 'engine_off' | 'pending' | 'limit' | 'in_use' | 'unchecked' | 'unproven' | 'ok';

export interface AccountStatus {
  code: LoginCode;
  tone: AccountTone;
  signIn: boolean;
}

/**
 * The account's one status (console `accountStatus`). `withUsage: false`
 * leaves the provider's usage-limit refusal to the usage half of a row status
 * (`rowStatus`), so the login part never reads `limit`.
 */
export function accountStatus(account: AccountRow, engineOn: boolean, now: number, withUsage = true): AccountStatus {
  const health = loginHealthOf(account, now);
  if (account.state === 'removing') return { code: 'removing', tone: 'neutral', signIn: false };
  if (health === 'rejected') return { code: 'rejected', tone: 'danger', signIn: true };
  if (health === 'failed') return { code: 'failed', tone: 'danger', signIn: true };
  if (account.state === 'paused') return { code: 'paused', tone: 'neutral', signIn: false };
  if (!engineOn) return { code: 'engine_off', tone: 'neutral', signIn: false };
  // Not verified yet, not checked and not recently checked are neutral unless the login is the one
  // case the operator acts on (`loginUnchecked`: its renewal failed); the codes stay, only the tone
  // follows it. A planned renewal keeps the code `unchecked` and reads neutral.
  const unchecked: AccountTone = loginUnchecked(account, now) ? 'warning' : 'neutral';
  if (health === 'pending') return { code: 'pending', tone: 'neutral', signIn: false };
  // A refusal heals at its reset: neutral words (C1); the pool header warns when no account has room.
  if (withUsage && quotaExhausted(account, now)) return { code: 'limit', tone: 'neutral', signIn: false };
  if (health === 'unchecked') return loginInUse(account, now) ? { code: 'in_use', tone: 'neutral', signIn: false } : { code: 'unchecked', tone: unchecked, signIn: false };
  if (loginOkUnproven(account, now)) return { code: 'unproven', tone: unchecked, signIn: false };
  // The normal state is plain words, without a tick or the success colour (contract `sign_in.ok`, C1).
  return { code: 'ok', tone: 'neutral', signIn: false };
}

// ---------------------------------------------------------------------------
// Usage half of the row status

/**
 * Wire codes (the companion parses them): `active` reads "In use · N sessions" and `cooldown_refused`
 * "At limit · back <time>" (status-terms `account_now`); several accounts can carry sessions at once.
 */
export type UsageCode = 'active' | 'cooldown_refused' | 'cooldown_ceiling' | 'reserve' | 'draining' | 'drain_waiting' | 'drain_queued' | 'drain_done';

export interface UsageState {
  code: UsageCode;
  /** When it changes: back (refusal, waiting drain), resets (ceiling), ends (drain), done (drain done). */
  until: string | null;
  target_percent: number | null;
  weekly_percent: number | null;
  waiting_reason: string | null;
}

/** The drain badge beside the status (console `drainBadge`), or null. */
export function drainBadge(account: AccountRow): UsageState | null {
  const drain = liveDrain(account);
  if (!drain) return null;
  const base = { target_percent: drain.target_percent, weekly_percent: drain.weekly_percent, waiting_reason: null };
  if (drain.state === 'returning') return { ...base, code: 'drain_done', until: drain.ended_at };
  if (drain.phase === 'waiting') return { ...base, code: 'drain_waiting', until: drain.waiting_until, waiting_reason: drain.waiting_reason ?? null };
  if (drain.phase === 'queued') return { ...base, code: 'drain_queued', until: null };
  return { ...base, code: 'draining', until: drain.until };
}

/**
 * What the account is doing (console `usageState`): a provider refusal, then a
 * drain, then the hand-over ceiling (`drain_ceiling_percent`, 100 where the
 * server names none) until the windows over it reset, then the quota reserve
 * (`reserve`: below the ceiling as used, at it with the reserve added), then
 * live sessions.
 */
export function usageState(account: AccountRow, now: number): UsageState | null {
  const exhausted = quotaExhausted(account, now);
  if (exhausted) return { code: 'cooldown_refused', until: exhausted.until, target_percent: null, weekly_percent: null, waiting_reason: null };
  const drain = drainBadge(account);
  if (drain) return drain;
  const score = poolScore(account);
  const reserved = reservedScore(account);
  const reserve = reservePercent(account);
  const ceiling = account.drain_ceiling_percent ?? 100;
  // Raw readings: the resets of the windows over the ceiling (with `extra` points added).
  const resetsOver = (extra: number) => {
    const cells = usageCells(account, now);
    const resets = [cells.short, cells.long]
      .filter((cell): cell is UsageCell => !!cell && typeof cell.used === 'number' && cell.used + extra >= ceiling && !!cell.reset && Date.parse(cell.reset) > now)
      .map((cell) => cell.reset as string)
      .sort();
    return resets[resets.length - 1] ?? null;
  };
  if (!account.quota_policy?.unlimited && score !== null && score >= ceiling)
    return { code: 'cooldown_ceiling', until: resetsOver(0), target_percent: null, weekly_percent: null, waiting_reason: null };
  if (!account.quota_policy?.unlimited && reserve > 0 && reserved !== null && reserved >= ceiling)
    return { code: 'reserve', until: resetsOver(reserve), target_percent: null, weekly_percent: null, waiting_reason: null };
  if (account.sessions.length) return { code: 'active', until: null, target_percent: null, weekly_percent: null, waiting_reason: null };
  return null;
}

/** The two-part status of an account row (console `rowStatus`): login, and usage unless removing or engine off. */
export function rowStatus(account: AccountRow, engineOn: boolean, now: number): { login: AccountStatus; usage: UsageState | null; sessions: number } {
  const login = accountStatus(account, engineOn, now, false);
  const quiet = account.state === 'removing' || !engineOn;
  return { login, usage: quiet ? null : usageState(account, now), sessions: account.sessions.length };
}

// ---------------------------------------------------------------------------
// Usage cells (the readings; a refused window reads full)

export interface UsageCell {
  /** Which reading: `five_hour`, `weekly`, `monthly`, `period` or `emulated`. */
  kind: string;
  /** The window's length in hours when known (emulated: its budget, 5 or 8). */
  hours: number | null;
  used: number | null;
  reset: string | null;
  /** The account's quota reserve on a provider window (absent: none): the console marks 100 - reserve. */
  reserve?: number;
}

export type UsageNote = 'unsupported' | 'no_reading' | 'waiting';

/** The two fixed usage columns of a row (console `usageCells`); Kimi's month totals are `extraWindows`. */
export function usageCells(account: AccountRow, now = Date.now()): { short: UsageCell | null; long: UsageCell | null; note: UsageNote | null } {
  const read = providerCells(account);
  // A refusal is about the provider's windows: an emulated budget keeps its own figure.
  const full = (window: 'short' | 'long', cell: UsageCell | null): UsageCell | null => {
    if (!cell || cell.kind === 'emulated') return cell;
    const { used, reset, refused } = windowNow(account, window, cell.used, cell.reset, now);
    return refused ? { ...cell, used, reset } : cell;
  };
  const cells = { ...read, short: full('short', read.short), long: full('long', read.long) };
  const reserve = account.quota_policy?.unlimited ? 0 : reservePercent(account);
  if (!reserve) return cells;
  // The reserve is part of the provider's quota: on its windows, never on an emulated budget (console `usageCells`).
  const mark = (cell: UsageCell | null) => (cell && cell.kind !== 'emulated' ? { ...cell, reserve } : cell);
  return { ...cells, short: mark(cells.short), long: mark(cells.long) };
}

function providerCells(account: AccountRow): { short: UsageCell | null; long: UsageCell | null; note: UsageNote | null } {
  const usage = account.usage;
  const emulated = account.quota_snapshot?.short?.source === 'emulated' ? account.quota_snapshot.short : null;
  const short: UsageCell | null = emulated
    ? { kind: 'emulated', hours: Math.round((emulated.limit_seconds ?? 18000) / 3600), used: Math.round(emulated.used_percent), reset: emulated.resets_at }
    : null;
  if (account.engine === 'grok') {
    const window = usage.current_window;
    const long = window
      ? { kind: window.period === 'weekly' ? 'weekly' : window.period === 'monthly' ? 'monthly' : 'period', hours: window.period === 'weekly' ? 168 : null, used: window.used_percent, reset: window.resets_at }
      : null;
    return { short, long, note: long || short ? null : usage.checked_at ? 'no_reading' : 'waiting' };
  }
  if (account.engine === 'kimi') {
    const windows = usage.windows ?? [];
    const five = windows.find((window) => window.kind === 'five_hour');
    const week = windows.find((window) => window.kind === 'weekly');
    return {
      short: short ?? (five ? { kind: 'five_hour', hours: 5, used: five.used_percent, reset: five.resets_at } : null),
      long: week ? { kind: 'weekly', hours: 168, used: week.used_percent, reset: week.resets_at } : null,
      note: windows.length || short ? null : usage.checked_at ? 'no_reading' : 'waiting',
    };
  }
  if (usage.supported === false) return { short: null, long: null, note: 'unsupported' };
  const hours = (seconds: number | null | undefined) => (typeof seconds === 'number' && seconds > 0 ? Math.round(seconds / 3600) : null);
  return {
    short: short ?? { kind: 'five_hour', hours: hours(usage.short_limit_seconds) ?? 5, used: usage.short_used_percent ?? null, reset: usage.short_resets_at ?? null },
    long: { kind: 'weekly', hours: hours(usage.weekly_limit_seconds) ?? 168, used: usage.weekly_used_percent ?? null, reset: usage.weekly_resets_at ?? null },
    note: null,
  };
}

/** Kimi's month totals, which the console shows in the detail row only. */
export const extraWindows = (account: AccountRow): UsageWindowRow[] =>
  account.engine === 'kimi' ? (account.usage.windows ?? []).filter((w) => w.kind === 'month_total' || w.kind === 'month_code') : [];

/** The usage bar level (`UsageCell.svelte`): none without a reading. */
export function usageLevel(used: number | null | undefined): 'ok' | 'warn' | 'critical' | 'none' {
  if (typeof used !== 'number' || !Number.isFinite(used)) return 'none';
  return used >= USAGE_CRITICAL_PERCENT ? 'critical' : used >= USAGE_WARN_PERCENT ? 'warn' : 'ok';
}

/** A reading's age for the stale caption (console `readingAge`), as numbers: 12 min, 43 h, 4 days. */
export function readingAge(at: string | null | undefined, now: number): { value: number; unit: 'min' | 'h' | 'days' } | null {
  const time = at ? Date.parse(at) : NaN;
  if (!Number.isFinite(time)) return null;
  const minutes = Math.max(0, Math.floor((now - time) / 60_000));
  if (minutes < 60) return { value: Math.max(1, minutes), unit: 'min' };
  const hours = Math.floor(minutes / 60);
  if (hours < 72) return { value: hours, unit: 'h' };
  return { value: Math.floor(hours / 24), unit: 'days' };
}

// ---------------------------------------------------------------------------
// Pools

export interface EnginePool {
  engine: string;
  accounts: AccountRow[];
  usable: AccountRow[];
  pooled: boolean;
  headroom: AccountRow[];
  high: AccountRow[];
  /** Lowest score among usable accounts whose login is OK and that have a reading. */
  best: AccountRow | null;
  /** Usable accounts whose login is OK but whose usage is unknown now (never read, or a reset passed since). */
  unread: AccountRow[];
  nearQuota: boolean;
  attention: AccountRow[];
  /** Accounts whose access token expired and whose renewal by the server failed: no switch target until Verify proves them (`loginUnchecked`). */
  unchecked: AccountRow[];
  /**
   * Accounts with room whose sign-in is not proven when no proven account has room: the pool is
   * stranded until the operator checks one (agents are told to pause). Counted in `unchecked`.
   * Only when every such account needs the operator: a planned renewal, a sign-in in use or a stale check mends itself.
   */
  stranded: AccountRow[];
  draining: AccountRow[];
  avgShort: number | null;
  avgWeekly: number | null;
  reporting: number;
  shortReporting: number;
  weeklyReporting: number;
}

/** An unproven login that heals without the operator: a rejected one needs a new sign-in instead (attention), a planned renewal, a login in use and a stale check mend themselves (D-10). */
const mendsItself = (account: AccountRow, now: number): boolean =>
  needsAttention(account, now) || renewalPlanned(account, now) || loginInUse(account, now) || !accessExpiredGap(account, now);

export function enginePools(accounts: readonly AccountRow[], now: number): EnginePool[] {
  const engines = [...new Set(accounts.map((account) => account.engine))].sort((a, b) => ENGINE_ORDER.indexOf(a) - ENGINE_ORDER.indexOf(b));
  return engines.map((engine) => {
    const mine = accounts.filter((account) => account.engine === engine);
    const usable = mine.filter(isUsable);
    const headroom = usable.filter(hasHeadroom);
    const high = mine.filter((account) => !isDraining(account) && (isNearQuota(account) || (isUsable(account) && !hasHeadroom(account))));
    const pooled = usable.length > 1;
    // Least used is a measured claim: an account without a current reading is unknown, not 0 %.
    const ok = usable.filter((account) => loginHealthOf(account, now) === 'ok');
    const best = ok.filter((account) => poolScore(account) !== null).sort((a, b) => poolScore(a)! - poolScore(b)! || a.id - b.id)[0] ?? null;
    const unread = ok.filter((account) => poolScore(account) === null);
    const stranded =
      pooled && headroom.length > 0 && headroom.every((account) => account.proven === false && !mendsItself(account, now)) ? headroom : [];
    const unchecked = mine.filter((account) => loginUnchecked(account, now) || stranded.includes(account));
    return {
      engine, accounts: mine, usable, pooled, headroom, high, best, unread,
      nearQuota: pooled ? headroom.length === 0 : high.length > 0,
      attention: mine.filter((account) => needsAttention(account, now)),
      unchecked, stranded,
      draining: mine.filter(isDraining),
      avgShort: average(usable.map((account) => windowValue(account, 'short', now))),
      avgWeekly: average(usable.map((account) => windowValue(account, 'weekly', now))),
      reporting: usable.filter((account) => poolScore(account) !== null).length,
      shortReporting: usable.filter((account) => windowValue(account, 'short', now) !== null).length,
      weeklyReporting: usable.filter((account) => windowValue(account, 'weekly', now) !== null).length,
    };
  });
}

export type PoolCode = 'ok' | 'near_quota' | 'pool_near_quota' | 'no_usable' | 'logins_attention' | 'logins_unchecked';

/**
 * The engine header's one badge (console `poolState`): logins first, then the pool rule.
 * `logins_unchecked` counts only `pool.unchecked`: accounts whose renewal failed, or the stranded ones that hold the pool's only room; no switch target until checked.
 */
export function poolState(pool: EnginePool): { code: PoolCode; tone: 'ok' | 'warning' | 'danger'; count: number } {
  if (pool.attention.length) return { code: 'logins_attention', tone: 'danger', count: pool.attention.length };
  if (!pool.usable.length) return { code: 'no_usable', tone: 'warning', count: 0 };
  if (pool.unchecked.length) return { code: 'logins_unchecked', tone: 'warning', count: pool.unchecked.length };
  if (pool.nearQuota) return { code: pool.pooled ? 'pool_near_quota' : 'near_quota', tone: 'warning', count: pool.high.length };
  return { code: 'ok', tone: 'ok', count: 0 };
}

export interface PoolUsageLine {
  /** Which average leads: weekly, else 5-hour; null: "No usage reported yet". */
  window: 'weekly' | 'short' | null;
  percent: number | null;
  /** Usable accounts behind the average, of all usable accounts. */
  reporting: number;
  of: number;
  /** The least-used read account whose login is OK, named only when there is a choice. */
  least_used: { account_id: number; percent: number } | null;
  /** Usable accounts with an OK login but no current reading, with why ("Private: not read since its reset"). */
  unread: Array<{ account_id: number; reason: 'reset_passed' | 'never_read' }>;
}

/** The header's muted summary (console `poolUsageText`) as numbers; null where the console shows nothing. */
export function poolUsageText(pool: EnginePool, now: number): PoolUsageLine | null {
  if (!pool.usable.length) return null;
  // Grok and Kimi Code report other windows (period, monthly); their rows show them, the pool score does not.
  if (!pool.reporting && pool.usable.some((account) => peakUsage(account) !== null)) return null;
  const of = pool.usable.length;
  const lead =
    pool.avgWeekly !== null ? { window: 'weekly' as const, percent: pool.avgWeekly, reporting: pool.weeklyReporting }
      : pool.avgShort !== null ? { window: 'short' as const, percent: pool.avgShort, reporting: pool.shortReporting }
        : { window: null, percent: null, reporting: 0 };
  const read = pool.usable.filter((account) => loginHealthOf(account, now) === 'ok' && poolScore(account) !== null).length;
  const named = pool.best && (read > 1 || !pool.unread.length) ? pool.best : null;
  // Grouped by reason in the console's order: reset passed first, then never read.
  const unread = (['reset_passed', 'never_read'] as const).flatMap((reason) =>
    pool.unread.filter((account) => unreadText(account, now) === reason).map((account) => ({ account_id: account.id, reason })),
  );
  return { ...lead, of, least_used: named ? { account_id: named.id, percent: Math.round(poolScore(named)!) } : null, unread };
}

/** Ids of high accounts whose engine pool has headroom elsewhere (console `poolCoveredIds`). */
export function poolCoveredIds(accounts: readonly AccountRow[], now: number): Set<number> {
  return new Set(enginePools(accounts, now).flatMap((pool) => (pool.pooled && !pool.nearQuota ? pool.high.map((account) => account.id) : [])));
}

// ---------------------------------------------------------------------------
// Names and order

/** The server's untouched default label ("Claude", "Claude account", "Claude 1"). */
export const isDefaultLabel = (label: string): boolean => /^(Claude|ChatGPT|Grok|Kimi Code)( account| \d+)?$/.test(label.trim());

export function displayName(account: Pick<AccountRow, 'id' | 'label' | 'email'>): string {
  if (!isDefaultLabel(account.label)) return account.label;
  return account.email || `${account.label.trim().replace(/( account| \d+)$/, '')} account #${account.id}`;
}

/** Problems first: attention 0, paused, a login whose renewal failed (`loginUnchecked`) or near quota 1, the rest 2. */
export const accountRank = (account: AccountRow, now: number): 0 | 1 | 2 =>
  needsAttention(account, now) ? 0 : account.state === 'paused' || loginUnchecked(account, now) || isNearQuota(account) ? 1 : 2;

/**
 * When the account gets its long window back (weekly reset, Grok's billing period); null when
 * paused, being removed, unlimited, unsupported, unread or already past. Mirrors the console's
 * `longResetAt`.
 */
export function longResetAt(account: AccountRow, now: number): number | null {
  if (account.state === 'paused' || account.state === 'removing') return null;
  if (account.quota_policy?.unlimited || account.usage.supported === false) return null;
  const grok = account.engine === 'grok' ? account.usage.current_window : null;
  const used = grok ? grok.used_percent : account.usage.weekly_used_percent;
  const at = grok ? grok.resets_at : account.usage.weekly_resets_at;
  const time = at ? Date.parse(at) : NaN;
  return typeof used === 'number' && Number.isFinite(used) && Number.isFinite(time) && time > now ? time : null;
}

/** By engine, then the next long reset (soonest first, unknown last), then by name (2026-12-10). */
export function sortAccounts<T extends AccountRow>(accounts: readonly T[], now: number): T[] {
  const reset = new Map(accounts.map((account) => [account.id, longResetAt(account, now) ?? Infinity]));
  return [...accounts].sort(
    (a, b) =>
      ENGINE_ORDER.indexOf(a.engine) - ENGINE_ORDER.indexOf(b.engine) ||
      (reset.get(a.id)! === reset.get(b.id)! ? 0 : reset.get(a.id)! < reset.get(b.id)! ? -1 : 1) ||
      a.label.localeCompare(b.label) ||
      a.id - b.id,
  );
}

// ---------------------------------------------------------------------------
// Usage reports (Claude)

/**
 * Claude usage reaches the server only from a host's statusline (`cxx claude-quota-statusline`,
 * `POST /claude/usage/report`) or a server read after a reset; the server never polls it. A host
 * whose sessions do not render or send the statusline (print-mode `-p` agents, a project
 * `statusLine` that overrides the fleet's, a closed insecure window) uses the account blind: on
 * 2026-12-15 a reading stayed at 95 % for two days until the provider refused at the weekly limit.
 * A session that has run this long on a host that sent no report since it started, while no
 * reading of the account arrived in that time, says so. A host that reported since (an idle
 * session after its last turn) is not silent.
 */
export const USAGE_SILENCE_MS = 2 * 3_600_000;

/**
 * Whether a session that started at `since` has run for USAGE_SILENCE_MS on a host whose last
 * usage report (`hostReportedAt`, null: none on record) is older than the session, without any
 * reading of the account in that time (`fetchedAt`: its newest reading). `hostReportedAt`
 * undefined (an older server) is unknown and never silent. Claude only; the other engines'
 * readings come from the server. The host page applies the same rule (`hostUsageSilence`).
 */
export function usageSilent(
  engine: string,
  since: string | null | undefined,
  fetchedAt: string | null | undefined,
  hostReportedAt: string | null | undefined,
  now: number,
): boolean {
  if (engine !== 'claude' || hostReportedAt === undefined) return false;
  const started = since ? Date.parse(since) : NaN;
  if (!Number.isFinite(started) || now - started < USAGE_SILENCE_MS) return false;
  const reported = hostReportedAt ? Date.parse(hostReportedAt) : NaN;
  if (Number.isFinite(reported) && reported >= started) return false;
  const read = fetchedAt ? Date.parse(fetchedAt) : NaN;
  return !Number.isFinite(read) || now - read >= USAGE_SILENCE_MS;
}

/** Real hosts (not the runner) whose sessions use the account without usage reports (`usageSilent`), in order. */
export function silentUsageHosts(account: AccountRow, now: number): number[] {
  if (account.quota_policy?.unlimited || account.usage.supported === false || account.state === 'removing') return [];
  const ids = account.sessions
    .filter((s) => s.host_id !== 0 && usageSilent(account.engine, s.since, account.usage.fetched_at, s.host_reported_at, now))
    .map((s) => s.host_id);
  return [...new Set(ids)];
}

/**
 * The silence warns only when the pool's decisions lean on the stale reading (C1): the account is
 * the target of a running drain, or no other usable account of its engine has headroom (it is the
 * only candidate). Otherwise it is muted words.
 */
export function usageSilenceWarns(account: AccountRow, accounts: readonly AccountRow[], now: number): boolean {
  if (!silentUsageHosts(account, now).length) return false;
  if (isDraining(account)) return true;
  return !accounts.some((other) => other.id !== account.id && other.engine === account.engine && hasHeadroom(other) && !quotaExhausted(other, now));
}

/** Distinct real host ids using the account (host 0 is the server-side runner). */
export function sessionHosts(account: Pick<AccountRow, 'sessions'>): number[] {
  return [...new Set(account.sessions.map((session) => session.host_id))].filter((id) => id !== 0);
}

/**
 * Quota pace: at the pool's current burn rate, routed expiring-first, how much
 * quota expires unused at each account's reset, and when does the pool run
 * dry? Pure functions only; `quota-pace/inputs.ts` gathers the readings and
 * `ops/quota-pace-worker.ts` caches the result for every reader
 * (`quota-pace/cache.ts`). There is no pacing math in Svelte or Go: they
 * render the strings below.
 *
 * Units are percentage points of an account's long window: weekly for Codex,
 * Claude and Kimi, the reported period (weekly or monthly) for Grok. Every
 * account weighs 1 (unweighted points): plans of different sizes only lower
 * the confidence (`mixed_plans`), the plan name is never used to infer a size.
 */
import type { Engine } from '../util/engine.js';
import type {
  PaceVerdict,
  PaceFreshness,
  PaceMark,
  WindowRateBasis,
  DemandBasis,
  PaceReason,
  PaceExclusion,
  WindowPace,
  PaceAccount,
  PaceBand,
  PaceText,
  EnginePace,
} from '../contracts/quota-pace.js';
import { reservePercentOf } from './account-selection.js';

// The wire types live in the import-free contract the console imports; their names stay here.
export type {
  PaceVerdict,
  PaceFreshness,
  PaceMark,
  WindowRateBasis,
  DemandBasis,
  PaceReason,
  PaceExclusion,
  WindowPace,
  PaceAccount,
  PaceBand,
  PaceText,
  EnginePace,
} from '../contracts/quota-pace.js';

export const HOUR_MS = 3_600_000;
/** A reading within this age is `fresh`; older ones are a lower bound (`aged`). */
export const PACE_FRESH_MS = 10 * 60_000;
/** An aged reading on an account with sessions lowers the confidence past this age. */
export const PACE_AGED_SESSIONS_MS = HOUR_MS;
/** Two resets this close are the same window (`claude-usage.ts` RESET_SLACK_MS). */
export const PACE_RESET_SLACK_MS = 10 * 60_000;
/**
 * The long window's rate reads three days and weighs each gain by its age:
 * half as much every PACE_HALF_LIFE_MS (operator decision 2026-12-01: the
 * forecast follows what happens now and lately, so a burst after quiet days
 * shows within hours and a burst days ago fades). Three half-lives hold
 * 87.5 % of the weight, six 98.4 %; older gains no longer matter.
 */
export const PACE_HALF_LIFE_MS = 12 * HOUR_MS;
export const LONG_LOOKBACK_MS = 72 * HOUR_MS;
export const SHORT_LOOKBACK_MS = 60 * 60_000;
/** Without a reading at the lookback start, the covered span must be this long. */
export const MIN_PARTIAL_COVERAGE_MS = 2 * HOUR_MS;
/** Grok monthly windows stretch the horizon; never simulate further than this. */
export const MAX_HORIZON_MS = 35 * 86_400_000;
/** Mark thresholds against linear pace, in points. */
export const MARK_BAND_POINTS = 5;
/** The floor is the smallest rate that leaves at most this many points to expire. */
export const FLOOR_WASTE_TOLERANCE = 0.5;
/** A displayed verdict holds at least this long, except a move to hot or unknown. */
export const VERDICT_DWELL_MS = 15 * 60_000;
/**
 * A dry span that starts within this time is Too hot whatever the resets (operator decision
 * D-17, 2026-12-14); one that starts later and after the engine's next weekly reset is Tight.
 */
export const HOT_WITHIN_MS = 24 * HOUR_MS;

/** One stored reading of a window: when, how much, and which window (its reset). */
export interface UsageRow {
  at: number;
  used: number;
  resetsAt: number | null;
}

export interface HistoryRate {
  /** Points per hour over the covered span (weighted by age when a half-life is given). */
  rate: number;
  basis: 'history' | 'history_partial';
  covered_ms: number;
}

const sameResetWindow = (a: number | null, b: number | null) => a === null || b === null || Math.abs(a - b) <= PACE_RESET_SLACK_MS;

/**
 * Readings filed under the wrong account (statusline reports right after a
 * switch carry the previous account's window): a reading of an older window
 * after a newer one, and a reading of another window between two readings of
 * the same window. Both would otherwise count another account's whole usage
 * as a gain, or end the window on the chart. A real reset keeps its rows: the
 * new window's readings follow it. `rows` must be sorted by time.
 */
export function withoutStrays<T extends UsageRow>(rows: readonly T[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    const prev = out[out.length - 1];
    const next = rows[i + 1];
    if (prev && prev.resetsAt !== null && row.resetsAt !== null && !sameResetWindow(prev.resetsAt, row.resetsAt)) {
      if (row.resetsAt < prev.resetsAt) continue;
      // Sandwiched, unless its own window comes back later (a real reset followed by a late reading of the old one).
      const returns = rows.slice(i + 1).some((r) => r.resetsAt !== null && sameResetWindow(r.resetsAt, row.resetsAt));
      if (!returns && next && next.resetsAt !== null && sameResetWindow(prev.resetsAt, next.resetsAt)) continue;
    }
    out.push(row);
  }
  return out;
}

/**
 * Burn rate of one window from change-point history (section 2.2). Rows are
 * the account's stored readings: the newest one at or before the lookback
 * start (the anchor) plus every reading inside it, strays removed
 * (`withoutStrays`). Each window adds its signed steps, at least 0: unweighted
 * that is max(0, last - its value at the lookback start), which absorbs a
 * held reading that later stepped down; a window that began inside the
 * lookback starts from 0. Storage keeps change points only, so no new row since the anchor
 * means the account gained nothing, and a gain is dated at the reading that
 * showed it. With `halfLifeMs` each gain weighs 2^(-age / half-life) and the
 * sum is divided by the weight of the covered span, so a steady burn reads
 * the same and an idle stretch counts as idle, weighted by when it was.
 * Returns null when the covered span is too short; the caller falls back to
 * the window average.
 */
export function historyRate(
  rows: readonly UsageRow[],
  now: number,
  lookbackMs: number,
  minPartialMs: number = Math.min(MIN_PARTIAL_COVERAGE_MS, lookbackMs),
  halfLifeMs: number | null = null,
): HistoryRate | null {
  const start = now - lookbackMs;
  const sorted = withoutStrays(
    rows.filter((r) => Number.isFinite(r.at) && Number.isFinite(r.used) && r.at <= now).sort((a, b) => a.at - b.at),
  );
  let anchor: UsageRow | undefined;
  for (const row of sorted) if (row.at <= start) anchor = row;
  const inside = sorted.filter((r) => r.at > start);
  if (!anchor && !inside.length) return null;
  const covered = anchor ? lookbackMs : now - inside[0]!.at;
  if (!anchor && covered < minPartialMs) return null;
  const weight = (at: number) => (halfLifeMs ? 2 ** (-(now - at) / halfLifeMs) : 1);
  let gained = 0;
  // Per window the signed steps, each weighted when it showed: unweighted that is
  // max(0, last - start), so a held reading corrected downwards counts once.
  let windowGain = 0;
  let value = anchor ? anchor.used : inside[0]!.used;
  let reset = anchor ? anchor.resetsAt : inside[0]!.resetsAt;
  for (const row of inside) {
    if (!sameResetWindow(reset, row.resetsAt)) {
      gained += Math.max(0, windowGain);
      windowGain = 0;
      // A new window began inside the lookback: it started from nothing.
      value = 0;
    }
    if (row.resetsAt !== null) reset = row.resetsAt;
    windowGain += (row.used - value) * weight(row.at);
    value = row.used;
  }
  gained += Math.max(0, windowGain);
  // The covered span in weighted hours: its length for a flat rate.
  const hours = halfLifeMs
    ? ((halfLifeMs / Math.LN2) * (1 - 2 ** (-covered / halfLifeMs))) / HOUR_MS
    : covered / HOUR_MS;
  return { rate: gained / hours, basis: anchor ? 'history' : 'history_partial', covered_ms: covered };
}

/** One window as gathered by `quota-pace/inputs.ts`. */
export interface PaceWindowInput {
  used_percent: number | null;
  resets_at: string | null;
  /** Window length; for Grok monthly windows the period start gives it. */
  limit_seconds: number | null;
  starts_at?: string | null;
  observed_at: string | null;
  /** Stored readings (null: the engine keeps no history, use the window average). */
  history?: readonly UsageRow[] | null;
}

export interface PaceAccountInput {
  id: number;
  label: string;
  state: string;
  verification_state: string;
  refresh_state?: string | null;
  unlimited: boolean;
  plan: string | null;
  sessions: number;
  /** Provider usage-limit refusal on record (`quota-exhaustion.ts`). */
  exhausted_until: string | null;
  /**
   * The account's quota reserve (0-50; absent: 0). Its target is T - reserve:
   * the reserve is neither capacity nor points that expire unused.
   */
  reserve_percent?: number;
  long: PaceWindowInput | null;
  short: PaceWindowInput | null;
}

/** An account's own pace target: the pool target less its quota reserve. */
export const accountTarget = (T: number, a: Pick<PaceAccountInput, 'reserve_percent'>): number => Math.max(0, T - reservePercentOf(a.reserve_percent));

export interface PaceInput {
  engine: Engine;
  now: number;
  /** `policyCeiling`: the routing ceiling, not 100. */
  target_percent: number;
  mode: string;
  strategy: string;
  accounts: readonly PaceAccountInput[];
  /** How the long window's rate is measured; absent: `WEIGHTED_RATE`. */
  rate_basis?: RateBasis;
}

/** Lookback and half-life of the long window's rate (null: every gain weighs the same). */
export interface RateBasis {
  lookback_ms: number;
  half_life_ms: number | null;
}
/** The production basis: three days, half the weight every 12 h back. */
export const WEIGHTED_RATE: RateBasis = { lookback_ms: LONG_LOOKBACK_MS, half_life_ms: PACE_HALF_LIFE_MS };

// ---------------------------------------------------------------------------
// Per account and window (section 2.1)

const parse = (iso: string | null | undefined) => {
  const at = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(at) ? at : null;
};
const iso = (ms: number) => new Date(ms).toISOString();
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

export function windowLengthMs(window: PaceWindowInput): number | null {
  if (window.limit_seconds && window.limit_seconds > 0) return window.limit_seconds * 1000;
  const reset = parse(window.resets_at);
  const start = parse(window.starts_at);
  return reset !== null && start !== null && reset > start ? reset - start : null;
}

export function windowFreshness(window: PaceWindowInput | null, now: number): PaceFreshness {
  if (!window || window.used_percent === null || !Number.isFinite(window.used_percent)) return 'unavailable';
  const reset = parse(window.resets_at);
  if (reset !== null && reset <= now) return 'reset_passed';
  const observed = parse(window.observed_at);
  return observed !== null && now - observed <= PACE_FRESH_MS ? 'fresh' : 'aged';
}

/**
 * The window that runs now, assumed, for a reading whose reset has passed with
 * no newer reading: the window reset, so it is taken as empty (0 %) until the
 * next reset of the same length. The forecast may assume this; moving work may
 * not (the switch policy scores the same window as no reading,
 * `quotaWindowScore`). Null when the window length is unknown, so the next
 * reset cannot be placed. It adds no demand: what the account burned before
 * its reset either stopped or moved to the measured accounts (a full account's
 * sessions are switched away), so counting that history again would double it.
 */
export function assumedResetWindow(window: PaceWindowInput | null, now: number): PaceWindowInput | null {
  if (!window || windowFreshness(window, now) !== 'reset_passed') return null;
  const length = windowLengthMs(window);
  const reset = parse(window.resets_at);
  if (length === null || reset === null) return null;
  const next = reset + (Math.floor((now - reset) / length) + 1) * length;
  return {
    used_percent: 0,
    resets_at: iso(next),
    limit_seconds: length / 1000,
    starts_at: iso(next - length),
    observed_at: null,
    history: null,
  };
}

/**
 * Window-average rate u / hours since the window start, with the readiness gate
 * of the wrapper's `terminalui.ProjectionReady`: at least max(5 min, 1 % of
 * the window) must have elapsed, so the two forecasts cannot disagree.
 */
export function windowAverageRate(used: number, startMs: number | null, lengthMs: number | null, now: number): number | null {
  if (startMs === null || lengthMs === null) return null;
  const elapsed = now - startMs;
  if (elapsed < Math.max(5 * 60_000, lengthMs / 100)) return null;
  return used / (elapsed / HOUR_MS);
}

export function windowPace(
  window: PaceWindowInput,
  target: number,
  now: number,
  lookbackMs: number,
  halfLifeMs: number | null = null,
): WindowPace {
  const used = window.used_percent ?? 0;
  const length = windowLengthMs(window);
  const reset = parse(window.resets_at);
  const start = parse(window.starts_at) ?? (reset !== null && length !== null ? reset - length : null);
  const elapsed = start !== null && length !== null ? clamp((now - start) / length, 0, 1) : null;
  const expected = elapsed === null ? null : target * elapsed;
  const history = window.history ? historyRate(window.history, now, lookbackMs, undefined, halfLifeMs) : null;
  const average = history ? null : windowAverageRate(used, start, length, now);
  const rate = history?.rate ?? average;
  const basis: WindowRateBasis = history ? history.basis : average !== null ? 'window_average' : null;
  const hoursLeft = reset !== null ? Math.max(0, (reset - now) / HOUR_MS) : null;
  const required = hoursLeft !== null && hoursLeft > 0 ? Math.max(0, target - used) / hoursLeft : null;
  const projected = rate !== null && hoursLeft !== null ? used + rate * hoursLeft : null;
  let reaches: string | null = null;
  if (used >= target) reaches = iso(now);
  else if (rate !== null && rate > 0 && reset !== null) {
    const at = now + ((target - used) / rate) * HOUR_MS;
    if (at < reset) reaches = iso(at);
  }
  return {
    used_percent: used,
    observed_at: window.observed_at,
    freshness: windowFreshness(window, now),
    resets_at: window.resets_at,
    starts_at: start === null ? null : iso(start),
    elapsed,
    expected,
    delta: expected === null ? null : used - expected,
    rate_per_hour: rate,
    rate_basis: basis,
    required_per_hour: required,
    projected_own: projected,
    reaches_target_at: reaches,
  };
}

export function paceMark(delta: number | null): PaceMark | null {
  if (delta === null) return null;
  return delta > MARK_BAND_POINTS ? 'ahead' : delta < -MARK_BAND_POINTS ? 'behind' : 'on_pace';
}

// ---------------------------------------------------------------------------
// Pool simulation (section 2.3): event-driven fluid earliest-deadline-first

export interface SimAccount {
  id: number;
  /** Points left below the target in the current window (w·(T - u)). */
  capacity: number;
  /** Current reset (ms). */
  resetAt: number;
  /** Window length (ms); the account refills to `refill` at every reset. */
  lengthMs: number;
  refill: number;
  /** No work lands here before this time (an exhaustion marker). */
  blockedUntil?: number | null;
  /**
   * Banked resets spent at these times (ms): the account refills to `refill`
   * there and keeps its reset schedule (`banked-resets/advice.ts`).
   */
  bonuses?: readonly number[];
}

export interface SimResult {
  waste: Array<{ id: number; points: number; at: number }>;
  totalWaste: number;
  dry: Array<{ from: number; until: number }>;
  dryHours: number;
  /**
   * Capacity per account as a polyline: linear between consecutive points, a
   * reset as two points at the same instant (level held, then the refill).
   * `quota-pace/chart.ts` draws it.
   */
  trajectories: Map<number, Array<{ t: number; capacity: number }>>;
}

const EPS = 1e-9;

/**
 * Spends `demand` points per hour on the account with the earliest deadline
 * that still has capacity and is not blocked, from `now` to `horizon`. At each
 * reset what is left of the window is waste, and the account refills with the
 * next deadline. Any time with no capacity anywhere is dry. Exact and
 * deterministic: time only advances to the next event.
 */
export function simulatePool(accounts: readonly SimAccount[], demand: number, now: number, horizon: number): SimResult {
  const state = accounts.map((a) => {
    const bonuses = (a.bonuses ?? []).filter((at) => at < horizon);
    // A reset spent now starts the run full.
    const spentNow = bonuses.some((at) => at <= now + EPS);
    return {
      ...a,
      blockedUntil: a.blockedUntil ?? null,
      capacity: spentNow ? a.refill : Math.max(0, a.capacity),
      deadline: a.resetAt,
      bonuses: bonuses.filter((at) => at > now + EPS).sort((x, y) => x - y),
    };
  });
  const perMs = Math.max(0, demand) / HOUR_MS;
  const waste: SimResult['waste'] = [];
  const dry: SimResult['dry'] = [];
  const trajectories = new Map<number, Array<{ t: number; capacity: number }>>();
  for (const a of state) trajectories.set(a.id, [{ t: now, capacity: a.capacity }]);
  let t = now;
  // Resets at or before `now` were refilled by the caller; guard anyway.
  for (let guard = 0; t < horizon && guard < 100_000; guard++) {
    let next = horizon;
    for (const a of state) {
      if (a.deadline > t + EPS) next = Math.min(next, a.deadline);
      if (a.blockedUntil !== null && a.blockedUntil > t + EPS) next = Math.min(next, a.blockedUntil);
      if (a.bonuses.length && a.bonuses[0]! > t + EPS) next = Math.min(next, a.bonuses[0]!);
    }
    const open = state
      .filter((a) => a.capacity > EPS && (a.blockedUntil === null || a.blockedUntil <= t + EPS))
      .sort((a, b) => a.deadline - b.deadline || a.id - b.id);
    const current = open[0];
    if (perMs > 0 && current) {
      // An account that idled since its last point starts spending now: mark
      // the start, so the change points read as a polyline (the chart).
      const path = trajectories.get(current.id)!;
      if (path[path.length - 1]!.t < t - EPS) path.push({ t, capacity: current.capacity });
      const empty = t + current.capacity / perMs;
      const until = Math.min(next, empty);
      current.capacity = until === empty ? 0 : Math.max(0, current.capacity - perMs * (until - t));
      trajectories.get(current.id)!.push({ t: until, capacity: current.capacity });
      t = until;
    } else {
      if (perMs > 0 && next > t + EPS) {
        const previous = dry[dry.length - 1];
        if (previous && Math.abs(previous.until - t) <= EPS) previous.until = next;
        else dry.push({ from: t, until: next });
      }
      t = next;
    }
    for (const a of state) {
      while (a.bonuses.length && a.bonuses[0]! <= t + EPS) {
        a.bonuses.shift();
        const path = trajectories.get(a.id)!;
        if (path[path.length - 1]!.t < t - EPS) path.push({ t, capacity: a.capacity });
        a.capacity = a.refill;
        path.push({ t, capacity: a.capacity });
      }
      if (a.deadline <= t + EPS && a.deadline <= horizon + EPS) {
        if (a.capacity > EPS) waste.push({ id: a.id, points: a.capacity, at: a.deadline });
        const path = trajectories.get(a.id)!;
        // The level held up to the reset, then the refill at the same instant.
        if (path[path.length - 1]!.t < t - EPS) path.push({ t, capacity: a.capacity });
        a.capacity = a.refill;
        a.deadline += a.lengthMs;
        path.push({ t, capacity: a.capacity });
      }
    }
  }
  const totalWaste = waste.reduce((sum, w) => sum + w.points, 0);
  const dryHours = dry.reduce((sum, d) => sum + (d.until - d.from), 0) / HOUR_MS;
  return { waste, totalWaste, dry, dryHours, trajectories };
}

/**
 * The band: the smallest demand that wastes at most `FLOOR_WASTE_TOLERANCE`
 * points (floor) and the largest that never runs dry (ceiling), both by
 * bisection on the simulation, which is monotone in demand.
 */
export function paceBand(
  accounts: readonly SimAccount[],
  now: number,
  horizon: number,
): { floor: number; ceiling: number } {
  const waste = (d: number) => simulatePool(accounts, d, now, horizon).totalWaste;
  const dryAt = (d: number) => simulatePool(accounts, d, now, horizon).dryHours > 1e-6;
  const ITER = 60;
  let floor = 0;
  if (waste(0) > FLOOR_WASTE_TOLERANCE) {
    let lo = 0;
    let hi = 1;
    while (waste(hi) > FLOOR_WASTE_TOLERANCE && hi < 1e6) hi *= 2;
    for (let i = 0; i < ITER; i++) {
      const mid = (lo + hi) / 2;
      if (waste(mid) > FLOOR_WASTE_TOLERANCE) lo = mid;
      else hi = mid;
    }
    floor = hi;
  }
  let ceiling = 0;
  const tiny = 1e-9;
  if (!dryAt(tiny)) {
    let lo = 0;
    let hi = 1;
    while (!dryAt(hi) && hi < 1e6) {
      lo = hi;
      hi *= 2;
    }
    for (let i = 0; i < ITER; i++) {
      const mid = (lo + hi) / 2;
      if (dryAt(mid)) hi = mid;
      else lo = mid;
    }
    ceiling = lo;
  }
  return { floor, ceiling };
}

// ---------------------------------------------------------------------------
// Verdict (section 2.4)

export interface PaceMetrics {
  counted: number;
  demand: number | null;
  waste: number;
  capacity: number;
  dryHours: number;
  ceiling: number | null;
}

export interface PreviousVerdict {
  verdict: PaceVerdict;
  since: string;
}

export function rawPaceVerdict(m: PaceMetrics): PaceVerdict {
  if (m.counted === 0 || m.demand === null) return 'unknown';
  if (m.dryHours >= 1) return 'hot';
  if (m.waste >= Math.max(10, 0.1 * m.capacity)) return 'room';
  return 'on_course';
}

/**
 * Too hot or Tight (operator decision D-17, 2026-12-14). The hysteresis decides whether the pool
 * runs dry at all (`hot` in `paceVerdict`); this decides whether the operator has to act on it.
 * Too hot: the first dry span starts within 24 h, or before the engine's next weekly reset (the
 * earliest current reset of a counted account, so no account has refilled before the pool runs
 * out). Tight: it starts later, after at least one account has refilled; the next readings may
 * still dissolve it. A hot verdict held by the hysteresis with no dry span left is Tight.
 */
export function splitHot(verdict: PaceVerdict, firstDryFrom: number | null, nextResetAt: number | null, now: number): PaceVerdict {
  if (verdict !== 'hot' && verdict !== 'tight') return verdict;
  if (firstDryFrom === null) return 'tight';
  if (firstDryFrom - now <= HOT_WITHIN_MS) return 'hot';
  return nextResetAt !== null && firstDryFrom < nextResetAt ? 'hot' : 'tight';
}

/**
 * The displayed verdict with hysteresis. Escalation to hot is immediate and
 * hot is left only once nothing runs dry and demand is back below 95 % of the
 * ceiling; room is entered at max(10 points, 10 % of capacity) and left below
 * half of that. A displayed verdict holds `VERDICT_DWELL_MS`, except a move to
 * hot or unknown (and a move away from unknown, which carried no information).
 */
export function paceVerdict(
  m: PaceMetrics,
  previous: PreviousVerdict | null,
  now: number,
): { verdict: PaceVerdict; raw_verdict: PaceVerdict; since: string } {
  const raw = rawPaceVerdict(m);
  let candidate = raw;
  // Tight is hot that is not urgent yet: the same hysteresis holds it.
  if (previous?.verdict === 'tight') previous = { ...previous, verdict: 'hot' };
  if (previous && raw !== 'unknown' && raw !== 'hot') {
    if (previous.verdict === 'hot') {
      const cooled = m.dryHours <= 1e-6 && m.demand !== null && m.ceiling !== null && m.demand <= 0.95 * m.ceiling;
      if (!cooled) candidate = 'hot';
    } else if (previous.verdict === 'room' && raw === 'on_course') {
      if (m.waste >= Math.max(5, 0.05 * m.capacity)) candidate = 'room';
    }
  }
  if (!previous) return { verdict: candidate, raw_verdict: raw, since: iso(now) };
  if (candidate === previous.verdict) return { verdict: candidate, raw_verdict: raw, since: previous.since };
  const held = now - (parse(previous.since) ?? now) < VERDICT_DWELL_MS;
  if (held && candidate !== 'hot' && candidate !== 'unknown' && previous.verdict !== 'unknown')
    return { verdict: previous.verdict, raw_verdict: raw, since: previous.since };
  return { verdict: candidate, raw_verdict: raw, since: iso(now) };
}

// ---------------------------------------------------------------------------
// Text (English, as in the CLI)

/** "40 min", "9 h" or "2 d 3 h" for a span in ms (`account-policy.ts` untilText). */
export function spanText(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 90) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return hours % 24 ? `${Math.floor(hours / 24)} d ${hours % 24} h` : `${hours / 24} d`;
}

/** Points per hour: two decimals below 1, one below 10, none above. */
export function rateText(x: number): string {
  const a = Math.abs(x);
  const digits = a < 1 ? 2 : a < 10 ? 1 : 0;
  return (x < 0 ? '-' : '') + a.toFixed(digits);
}
const signedRate = (x: number) => (x >= 0 ? '+' : '') + rateText(x);
/** One decimal for the statusline token. */
const compactRate = (x: number) => (x >= 0 ? '+' : '-') + Math.abs(x).toFixed(Math.abs(x) < 10 ? 1 : 0);

function listText(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

const VERDICT_WORDS: Record<PaceVerdict, string> = {
  room: 'Room to spare',
  on_course: 'On course',
  tight: 'Tight',
  hot: 'Too hot',
  unknown: 'Usage unavailable',
};

export const EXCLUSION_WORDS: Record<PaceExclusion, string> = {
  paused: 'paused',
  removing: 'being removed',
  unverified: 'not verified',
  login_required: 'sign-in needed',
  unlimited: 'unlimited',
  no_reading: 'no reading',
  reset_passed: 'reset passed, no new reading',
};

/** How an assumed-reset account is named in the sentences. */
export const ASSUMED_RESET_WORDS = 'assumed reset, not yet read';

function cellText(a: Pick<PaceAccount, 'mark' | 'long' | 'expiring_points'>): string {
  if (a.long.freshness === 'assumed_reset') return 'assumed reset';
  const expiring = Math.round(a.expiring_points);
  if (expiring >= 1) return `expires ${expiring}`;
  const delta = a.long.delta === null ? null : Math.round(a.long.delta);
  if (a.mark === 'ahead' && delta !== null) return `ahead +${delta}`;
  if (a.mark === 'behind' && delta !== null) return `behind ${delta}`;
  return a.mark === 'on_pace' ? 'on pace' : '-';
}

function markText(a: Pick<PaceAccount, 'mark' | 'long' | 'short' | 'expiring_points'>, now: number): string {
  const parts: string[] = [];
  if (a.long.freshness === 'assumed_reset') parts.push('Weekly reset passed, not yet read: assumed empty for the forecast');
  const delta = a.long.delta === null ? null : Math.round(Math.abs(a.long.delta));
  if (a.mark === 'ahead') parts.push(`Ahead of linear pace by ${delta} points`);
  else if (a.mark === 'behind') parts.push(`Behind linear pace by ${delta} points`);
  else if (a.mark === 'on_pace') parts.push('On linear pace');
  const expiring = Math.round(a.expiring_points);
  if (expiring >= 1) parts.push(`${expiring} points expire at reset`);
  const observed = parse(a.long.observed_at);
  if (a.long.freshness === 'aged' && observed !== null) parts.push(`reported ${spanText(now - observed)} ago`);
  const short = a.short?.reaches_target_at ? parse(a.short.reaches_target_at) : null;
  if (short !== null && short > now) parts.push(`5 h limit in about ${spanText(short - now)}`);
  return parts.join(' · ');
}

// ---------------------------------------------------------------------------
// Engine pace (the cached result)

function exclusion(a: PaceAccountInput, now: number): PaceExclusion | null {
  if (a.state === 'removing' || a.state === 'removed') return 'removing';
  if (a.state !== 'enabled') return 'paused';
  if (a.verification_state !== 'verified') return 'unverified';
  if (a.refresh_state === 'login_required') return 'login_required';
  if (a.unlimited) return 'unlimited';
  const freshness = windowFreshness(a.long, now);
  if (freshness === 'unavailable') return 'no_reading';
  if (freshness === 'reset_passed') return 'reset_passed';
  if (!a.long || windowLengthMs(a.long) === null || parse(a.long.resets_at) === null) return 'no_reading';
  return null;
}

/**
 * The simulation's accounts: capacity below the target, current reset, window
 * length and exhaustion markers. Shared by the pace and its chart
 * (`quota-pace/chart.ts`), which runs the same pool further.
 */
export function paceSimAccounts(
  counted: ReadonlyArray<{ input: PaceAccountInput; long: Pick<WindowPace, 'used_percent' | 'resets_at'> }>,
  T: number,
  now: number,
): SimAccount[] {
  return counted.map((c) => {
    const reset = parse(c.long.resets_at)!;
    const length = windowLengthMs(c.input.long!)!;
    const until = parse(c.input.exhausted_until);
    // A refusal that holds to the reset says the window is spent, whatever the
    // last reading showed; a shorter one only blocks until it ends.
    const spent = until !== null && until >= reset - PACE_RESET_SLACK_MS;
    // The account's own target: its quota reserve is no capacity, and refills without it.
    const target = accountTarget(T, c.input);
    return {
      id: c.input.id,
      capacity: spent ? 0 : Math.max(0, target - c.long.used_percent),
      resetAt: reset,
      lengthMs: length,
      refill: target,
      blockedUntil: !spent && until !== null && until > now ? until : null,
    };
  });
}

/** Strategy flag: the model assumes expiring-first routing. */
export const assumesExpiringFirst = (mode: string, strategy: string) => !(mode === 'auto' && strategy === 'reset_aware');

export function buildEnginePace(input: PaceInput, previous: PreviousVerdict | null): EnginePace {
  const { now, target_percent: T } = input;
  const rateBasis = input.rate_basis ?? WEIGHTED_RATE;
  const excluded: EnginePace['excluded'] = [];
  const counted: Array<{ input: PaceAccountInput; long: WindowPace; short: WindowPace | null }> = [];
  const assumed = new Set<number>();
  for (const original of input.accounts) {
    // A passed reset with no newer reading counts as reset (0 %, flagged), not as missing capacity.
    const reset = exclusion(original, now) === 'reset_passed' ? assumedResetWindow(original.long, now) : null;
    const account = reset ? { ...original, long: reset } : original;
    const reason = exclusion(account, now);
    if (reason) {
      excluded.push({ account_id: account.id, label: account.label, reason });
      continue;
    }
    if (reset) assumed.add(account.id);
    const target = accountTarget(T, account);
    const computed = windowPace(account.long!, target, now, rateBasis.lookback_ms, rateBasis.half_life_ms);
    const long: WindowPace = reset ? { ...computed, freshness: 'assumed_reset' } : computed;
    const shortFresh = windowFreshness(account.short, now);
    const short =
      account.short && (shortFresh === 'fresh' || shortFresh === 'aged')
        ? windowPace(account.short, target, now, SHORT_LOOKBACK_MS)
        : null;
    counted.push({ input: account, long, short });
  }

  const reasons = new Set<PaceReason>();
  if (excluded.some((e) => e.reason === 'no_reading' || e.reason === 'reset_passed')) reasons.add('partial_coverage');
  if (assumed.size) reasons.add('assumed_reset');
  const plans = new Set(counted.map((c) => c.input.plan).filter((p): p is string => !!p));
  if (plans.size > 1) reasons.add('mixed_plans');
  for (const c of counted) {
    const observed = parse(c.long.observed_at);
    if (c.long.freshness === 'aged' && c.input.sessions > 0 && observed !== null && now - observed > PACE_AGED_SESSIONS_MS)
      reasons.add('aged_with_sessions');
  }

  // Demand: the long windows' rates (three days, recent gains weigh more, nights included).
  const rated = counted.filter((c) => c.long.rate_per_hour !== null);
  const demand = rated.length ? rated.reduce((s, c) => s + (c.long.rate_per_hour ?? 0), 0) : null;
  let basis: DemandBasis = null;
  if (rated.length) {
    // An assumed window's rate (0 since the reset, or the history before it) does not decide the basis.
    const measured = counted.filter((c) => !assumed.has(c.input.id));
    if (measured.some((c) => c.long.rate_basis !== 'history' && c.long.rate_basis !== 'history_partial'))
      basis = 'window_average';
    else if (measured.some((c) => c.long.rate_basis === 'history_partial')) basis = 'history_partial';
    else basis = rateBasis.half_life_ms ? 'history_weighted' : 'history_24h';
  }
  if (basis === 'window_average') reasons.add('window_average');
  // "Right now": the long windows over the last 60 minutes, for the agents figure.
  const recentRates = counted
    .map((c) => (c.input.long?.history ? historyRate(c.input.long.history, now, SHORT_LOOKBACK_MS) : null))
    .filter((r): r is HistoryRate => r !== null);
  const recent = recentRates.length ? recentRates.reduce((s, r) => s + r.rate, 0) : null;
  const sessions = input.accounts.reduce((s, a) => s + (a.state === 'removed' ? 0 : a.sessions), 0);
  const perAgent = recent !== null && recent > 0 && sessions >= 1 ? recent / sessions : null;
  const agentsShown = perAgent !== null && !reasons.has('mixed_plans');

  // Simulation inputs.
  const sim = paceSimAccounts(counted, T, now);
  const horizon = sim.length ? Math.min(now + MAX_HORIZON_MS, Math.max(...sim.map((s) => s.resetAt))) : null;
  const capacity = sim.reduce((s, a) => s + a.capacity, 0);
  const result = horizon !== null && demand !== null ? simulatePool(sim, demand, now, horizon) : null;
  const band = horizon !== null ? paceBand(sim, now, horizon) : null;
  const labels = new Map(input.accounts.map((a) => [a.id, a.label]));

  const wasteByAccount = (result?.waste ?? []).filter((w) => w.points >= 0.05);
  const firstWaste = new Map<number, number>();
  for (const c of counted) {
    const reset = parse(c.long.resets_at)!;
    const w = wasteByAccount.find((x) => x.id === c.input.id && Math.abs(x.at - reset) <= EPS + 1);
    firstWaste.set(c.input.id, w?.points ?? 0);
  }
  const metrics: PaceMetrics = {
    counted: counted.length,
    demand,
    waste: result?.totalWaste ?? 0,
    capacity,
    dryHours: result?.dryHours ?? 0,
    ceiling: band?.ceiling ?? null,
  };
  const held = paceVerdict(metrics, previous, now);
  // Too hot or Tight: when the first dry span starts, against the engine's next weekly reset.
  const firstDry = result?.dry[0]?.from ?? null;
  const nextReset = sim.length ? Math.min(...sim.map((s) => s.resetAt)) : null;
  let shown = splitHot(held.verdict, firstDry, nextReset, now);
  // Too hot steps down to Tight only after the dwell, as every other step down does.
  if (shown === 'tight' && previous?.verdict === 'hot' && now - (parse(previous.since) ?? now) < VERDICT_DWELL_MS) shown = 'hot';
  const verdict = {
    verdict: shown,
    raw_verdict: splitHot(held.raw_verdict, firstDry, nextReset, now),
    since: previous && previous.verdict === shown ? previous.since : iso(now),
  };

  const accounts: PaceAccount[] = counted.map((c) => {
    const base = {
      // 0 % by assumption is not "behind pace".
      mark: assumed.has(c.input.id) ? null : paceMark(c.long.delta),
      long: c.long,
      short: c.short,
      expiring_points: firstWaste.get(c.input.id) ?? 0,
    };
    return {
      account_id: c.input.id,
      label: c.input.label,
      ...base,
      mark_text: markText(base, now),
      cell: cellText(base),
      required_per_hour: c.long.required_per_hour,
      reserve_percent: reservePercentOf(c.input.reserve_percent),
    };
  });

  // Right now (5 h): counted accounts with both windows below the target.
  const withRoom = counted.filter((c) => c.long.used_percent < accountTarget(T, c.input) && (!c.short || c.short.used_percent < accountTarget(T, c.input)));
  const blockedShort = counted
    .filter((c) => c.short && c.short.used_percent >= accountTarget(T, c.input))
    .map((c) => parse(c.short!.resets_at))
    .filter((x): x is number => x !== null && x > now);
  const nextShortReset = blockedShort.length ? Math.min(...blockedShort) : null;

  const bandOut: PaceBand | null =
    band && demand !== null
      ? {
          floor_per_hour: band.floor,
          ceiling_per_hour: band.ceiling,
          add_to_floor: band.floor - demand,
          add_to_ceiling: band.ceiling - demand,
          agents_to_floor: agentsShown ? (demand < band.floor ? Math.ceil((band.floor - demand) / perAgent!) : 0) : null,
          agents_to_ceiling: agentsShown ? Math.floor((band.ceiling - demand) / perAgent!) : null,
        }
      : band
        ? {
            floor_per_hour: band.floor,
            ceiling_per_hour: band.ceiling,
            add_to_floor: null,
            add_to_ceiling: null,
            agents_to_floor: null,
            agents_to_ceiling: null,
          }
        : null;

  const pace: Omit<EnginePace, 'text'> = {
    engine: input.engine,
    computed_at: iso(now),
    horizon_until: horizon === null ? null : iso(horizon),
    target_percent: T,
    strategy: input.mode === 'auto' ? input.strategy : 'manual',
    assumes_expiring_first: assumesExpiringFirst(input.mode, input.strategy),
    verdict: verdict.verdict,
    raw_verdict: verdict.raw_verdict,
    verdict_since: verdict.since,
    confidence: reasons.size ? 'low' : 'normal',
    reasons: [...reasons],
    demand: {
      per_hour: demand,
      basis,
      recent_per_hour: recent,
      active_sessions: sessions,
      per_agent_per_hour: perAgent,
    },
    band: bandOut,
    waste: {
      total: result?.totalWaste ?? 0,
      by_account: wasteByAccount.map((w) => ({ account_id: w.id, points: w.points, at: iso(w.at) })),
    },
    dry: (result?.dry ?? []).map((d) => ({ from: iso(d.from), until: iso(d.until) })),
    now: { with_room: withRoom.length, counted: counted.length, next_short_reset_at: nextShortReset === null ? null : iso(nextShortReset) },
    accounts,
    excluded,
  };
  const ceilingProbe =
    band && horizon !== null && band.ceiling > 0 ? simulatePool(sim, band.ceiling * 1.001 + 1e-6, now, horizon) : null;
  return {
    ...pace,
    text: paceText(pace, {
      labels,
      perAgent: agentsShown ? perAgent : null,
      ceilingDryEnd: ceilingProbe?.dry[0]?.until ?? null,
      resetOwner: (at: number) => {
        const owner = counted.find((c) => {
          const reset = parse(c.long.resets_at)!;
          const length = windowLengthMs(c.input.long!)!;
          // The current reset or a later one of the same account.
          return at >= reset - 1 && Math.abs(((at - reset) % length + length) % length) <= 1000;
        });
        return owner?.input.label ?? null;
      },
    }),
  };
}

interface TextContext {
  labels: Map<number, string>;
  perAgent: number | null;
  /** End of the first dry interval just above the ceiling: what ends it names the constraint. */
  ceilingDryEnd: number | null;
  resetOwner(at: number): string | null;
}

function agentsText(delta: number, perAgent: number | null, more: boolean, long: boolean): string {
  if (perAgent === null) return '';
  const x = delta / perAgent;
  if (more) {
    const n = Math.ceil(x);
    if (n < 1) return '';
    return long ? `, about ${n} more agent${n === 1 ? '' : 's'} running continuously` : `, about ${n} more`;
  }
  const n = Math.floor(x);
  return n >= 1 ? `, about ${n} more` : '';
}

function fewerText(over: number, perAgent: number | null): string {
  if (perAgent === null) return '';
  const x = over / perAgent;
  const lo = Math.floor(x);
  const hi = Math.ceil(x);
  if (hi < 1) return '';
  const span = lo >= 1 && lo !== hi ? `${lo}-${hi}` : `${hi}`;
  return `, about ${span} fewer agent${hi === 1 ? '' : 's'}`;
}

/**
 * The always-visible line of a dry forecast. Too hot carries its action (D-17): the agents to stop
 * when the per-agent rate is known, else "add an account". Tight is plain words (C1): the same
 * figures said as a fact, no imperative, because the pool refills before it runs dry.
 * `withBankedAction` puts a banked-reset advice first.
 */
function actionText(verdict: 'hot' | 'tight', over: number, ceiling: number, perAgent: number | null): string {
  const hot = verdict === 'hot';
  if (perAgent !== null && over > 0) {
    const x = over / perAgent;
    const lo = Math.floor(x);
    const hi = Math.ceil(x);
    const span = `${lo >= 1 && lo !== hi ? `${lo}-${hi}` : hi} fewer agent${hi === 1 ? '' : 's'}`;
    if (hi >= 1) return hot ? `Run about ${span}.` : `The pool lasts with about ${span}.`;
  }
  if (over > 0 || ceiling <= 0) return hot ? 'Add an account or run fewer agents.' : 'The pool does not last at this pace.';
  return hot ? `Stay below ${rateText(ceiling)} points/h.` : `The pool lasts below ${rateText(ceiling)} points/h.`;
}

/** A banked reset worth spending now or in a window is the first action of a dry forecast (D-17). */
export function withBankedAction(pace: EnginePace, bankedLine: string | null | undefined): EnginePace {
  if (!bankedLine || (pace.verdict !== 'hot' && pace.verdict !== 'tight')) return pace;
  return { ...pace, text: { ...pace.text, action: `Banked reset: ${bankedLine}` } };
}

export function paceText(p: Omit<EnginePace, 'text'>, ctx: TextContext): PaceText {
  const now = Date.parse(p.computed_at);
  const word = VERDICT_WORDS[p.verdict];
  const D = p.demand.per_hour;
  const partial = p.reasons.includes('partial_coverage');
  const unmeasured = p.excluded.filter((e) => e.reason === 'no_reading' || e.reason === 'reset_passed' || e.reason === 'login_required');
  const assumedLabels = p.accounts.filter((a) => a.long.freshness === 'assumed_reset').map((a) => a.label);
  const notCounted =
    (unmeasured.length
      ? ` Not counted: ${unmeasured.map((e) => `${e.label} (${EXCLUSION_WORDS[e.reason]})`).join(', ')}.`
      : '') + (assumedLabels.length ? ` ${listText(assumedLabels)}: ${ASSUMED_RESET_WORDS}.` : '');
  const basisText =
    p.demand.basis === 'history_weighted'
      ? 'recent hours weighted most'
      : p.demand.basis === 'history_24h'
        ? 'last 24 h'
        : p.demand.basis === 'history_partial'
          ? 'since the first reading'
          : 'window average';
  const horizon = p.horizon_until ? Date.parse(p.horizon_until) : null;
  const horizonOwner = horizon !== null ? ctx.resetOwner(horizon) : null;
  const ceilingOwner = ctx.ceilingDryEnd !== null ? ctx.resetOwner(ctx.ceilingDryEnd) : horizonOwner;

  // Right now (5 h).
  const shortRoom: string[] = [];
  const shortFull: string[] = [];
  const shortNone: string[] = [];
  for (const a of p.accounts) {
    if (!a.short) shortNone.push(a.label);
    else if (a.short.used_percent < p.target_percent - (a.reserve_percent ?? 0)) shortRoom.push(`${a.label} ${Math.round(a.short.used_percent)} %`);
    else shortFull.push(`${a.label} ${Math.round(a.short.used_percent)} %`);
  }
  const nowParts: string[] = [];
  if (shortRoom.length) nowParts.push(`${listText(shortRoom)} ${shortRoom.length === 1 ? 'has' : 'have'} room`);
  if (shortFull.length) nowParts.push(`${listText(shortFull)} at the 5-hour limit`);
  if (shortNone.length)
    nowParts.push(
      `${listText(shortNone)} ${shortNone.length === 1 ? 'has' : 'have'} no 5-hour reading (not counted for right now)`,
    );
  const right_now = p.accounts.length ? `5 h: ${nowParts.join('; ')}.` : '5 h: no counted account.';
  const allShortFull = p.accounts.length > 0 && shortFull.length === p.accounts.length;
  const shortStall =
    allShortFull && p.now.next_short_reset_at
      ? ` But every counted account is at its 5-hour limit for the next ${spanText(Date.parse(p.now.next_short_reset_at) - now)}.`
      : '';

  if (p.verdict === 'unknown' || D === null || !p.band) {
    const why = !p.accounts.length
      ? p.excluded.length
        ? `no account is counted (${p.excluded.map((e) => `${e.label}: ${EXCLUSION_WORDS[e.reason]}`).join(', ')})`
        : 'no account is counted'
      : 'no usage rate yet';
    return {
      headline: word,
      sentence: `${word}: ${why}.`,
      line: `${word}: ${why}`,
      statusline: 'pool ?',
      right_now,
      action: null,
    };
  }
  const band = p.band;
  const W = Math.round(p.waste.total);
  const wasteList = p.waste.by_account
    .filter((w) => Math.round(w.points) >= 1)
    .map((w) => `${Math.round(w.points)} on ${ctx.labels.get(w.account_id) ?? `#${w.account_id}`} in ${spanText(Date.parse(w.at) - now)}`);
  const ceilingPart = (lead: string) =>
    `${lead} ${rateText(band.ceiling_per_hour)} points/h (${signedRate(band.ceiling_per_hour - D)}${agentsText(band.ceiling_per_hour - D, ctx.perAgent, false, false)})`;

  if (p.verdict === 'hot' || p.verdict === 'tight') {
    const first = p.dry[0];
    const over = D - band.ceiling_per_hour;
    // Too hot advises; Tight states the same limit as a fact (C1).
    const advice =
      band.ceiling_per_hour > 0
        ? ` ${p.verdict === 'hot' ? 'Stay below' : 'It lasts below'} ${rateText(band.ceiling_per_hour)} points/h (${signedRate(-over)}${fewerText(over, ctx.perAgent)}).`
        : '';
    const statusline = `pool ${p.verdict} ${compactRate(band.ceiling_per_hour - D)}/h`;
    const action = actionText(p.verdict, over, band.ceiling_per_hour, ctx.perAgent);
    const limitWord = p.verdict === 'hot' ? 'stay below' : 'lasts below';
    if (!first) {
      // Held by the hysteresis: nothing runs dry now, but demand is not yet back below the ceiling.
      return {
        headline: word,
        sentence: `${word}${partial ? ' on the counted accounts' : ''}: at ${rateText(D)} points/h the pool only just lasts.${advice}${notCounted}`,
        line: `${word} at ${rateText(D)}/h; ${limitWord} ${rateText(band.ceiling_per_hour)}/h`,
        statusline,
        right_now,
        action,
      };
    }
    const from = Date.parse(first.from);
    const until = Date.parse(first.until);
    const owner = ctx.resetOwner(until) ?? horizonOwner ?? 'the next account';
    const when =
      from <= now + 60_000
        ? `the pool is dry now, until ${owner} resets in ${spanText(until - now)}`
        : `the pool runs dry in ${spanText(from - now)}, until ${owner} resets ${spanText(until - from)} later`;
    return {
      headline: `${word}: dry in ${from <= now + 60_000 ? 'now' : spanText(from - now)}`,
      sentence: `${word}${partial ? ' on the counted accounts' : ''}: at ${rateText(D)} points/h ${when}.${advice}${notCounted}`,
      line: `${word} at ${rateText(D)}/h: dry in ${from <= now + 60_000 ? 'now' : spanText(from - now)}; ${limitWord} ${rateText(band.ceiling_per_hour)}/h`,
      statusline,
      right_now,
      action,
    };
  }

  const fits = band.floor_per_hour <= band.ceiling_per_hour + 1e-9;
  if (p.verdict === 'room') {
    const head = `${word}: at ${rateText(D)} points/h (${basisText}) ${W} points expire unused${wasteList.length ? `, ${listText(wasteList)}` : ''}.`;
    const floorPart = `At least ${rateText(band.floor_per_hour)} points/h (${signedRate(band.floor_per_hour - D)}${agentsText(band.floor_per_hour - D, ctx.perAgent, true, true)}) uses them`;
    const tail = fits
      ? ` ${floorPart}; ${ceilingPart('above')} the pool runs dry${ceilingOwner ? ` before ${ceilingOwner} resets` : ''}.`
      : ` Using all of it would run the pool dry: above ${rateText(band.ceiling_per_hour)} points/h it runs dry${ceilingOwner ? ` before ${ceilingOwner} resets` : ''}, and only ${rateText(band.floor_per_hour)} points/h would use everything.`;
    return {
      headline: `${word}: ${W} points expire unused`,
      sentence: `${head}${tail}${shortStall}${notCounted}`,
      line: `${word}: ${W} points expire unused at ${rateText(D)}/h; ${rateText(band.floor_per_hour)}-${rateText(band.ceiling_per_hour)}/h uses them`,
      statusline: `pool room ${compactRate(band.floor_per_hour - D)}/h`,
      right_now,
      action: null,
    };
  }
  // On course.
  const small = W >= 1 ? `${W} points expire unused` : 'nothing expires unused';
  const lasts = horizonOwner && horizon !== null ? ` until ${horizonOwner} resets in ${spanText(horizon - now)}` : '';
  return {
    headline: word,
    sentence: `${word}: at ${rateText(D)} points/h (${basisText}) ${small} and the pool lasts${lasts}. ${ceilingPart('Up to')} still fits.${shortStall}${notCounted}`,
    line: `${word} at ${rateText(D)}/h; up to ${rateText(band.ceiling_per_hour)}/h fits`,
    statusline: 'pool on course',
    right_now,
    action: null,
  };
}

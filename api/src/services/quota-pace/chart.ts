/**
 * The quota pace chart: one engine's long windows from 7 days back to 7 days
 * ahead, one line per account, the pool average and every reset in between.
 * Pure functions only, built by the pace worker from the same inputs as the
 * pace (`computeEnginePace`) and cached with it, so the hot paths never read
 * it; `GET /admin/accounts/pace/chart` serves it. The console scales these
 * points and formats the numbers; it does no pacing.
 *
 * Every series is a polyline in used percent of the account's long window
 * (weekly for Codex, Claude and Kimi; Grok's reported period): linear between
 * consecutive points, a reset as two points at the same instant (the level
 * held up to it, then 0). Left of now it is measured from the stored change
 * points (Codex and Claude; Grok and Kimi keep only the newest reading), right
 * of now it is the pace simulation at the current pool rate, run on to the end
 * of the chart. Expiring points are measured to the routing target, like the
 * pace's `waste`, not to 100.
 */
import {
  ASSUMED_RESET_WORDS,
  EXCLUSION_WORDS,
  HOUR_MS,
  PACE_FRESH_MS,
  PACE_RESET_SLACK_MS,
  withoutStrays,
  paceSimAccounts,
  accountTarget,
  rateText,
  simulatePool,
  spanText,
  windowLengthMs,
  type EnginePace,
  type PaceExclusion,
  type PaceFreshness,
  type PaceInput,
  type UsageRow,
} from '../quota-pace.js';

/** The chart spans this far back and ahead of now. */
export const CHART_SPAN_MS = 7 * 24 * HOUR_MS;
/**
 * Storage keeps change points only, so a long stretch between two readings is
 * normal for an account that was read but did not move. A rise of at least
 * `CHART_JUMP_POINTS` over more than `CHART_GAP_MS`, though, had readings
 * missing (a read account steps one point at a time): that stretch is an
 * estimate.
 */
export const CHART_GAP_MS = 30 * 60_000;
export const CHART_JUMP_POINTS = 5;
/** At most this many measured points per account; more are thinned to the last point of each hour. */
export const CHART_MAX_POINTS = 400;

export interface ChartPoint {
  at: string;
  used: number;
  /** The stretch from the previous point to this one had no reading (drawn as an estimate). */
  unobserved?: true;
}

export interface ChartReset {
  at: string;
  when: 'past' | 'future';
  /**
   * Used share at the reset: the last reading before it (past), the forecast
   * (future), null when nothing was read in that window or there is no rate.
   */
  used_percent: number | null;
  /** Past: the last reading was older than 10 min at the reset, so the share is a lower bound. */
  lower_bound: boolean;
  /** Points left below the target at the reset: expired (past) or expiring at the current pace (future). */
  expiring_points: number | null;
  /** Past: no reading since this reset; the line after it is assumed to start from 0 %. */
  assumed: boolean;
}

export interface ChartAccount {
  account_id: number;
  label: string;
  /** Stable colour slot: the account's place among the engine's accounts by id. */
  slot: number;
  counted: boolean;
  excluded_reason: PaceExclusion | null;
  freshness: PaceFreshness | null;
  observed_at: string | null;
  measured: ChartPoint[];
  forecast: ChartPoint[];
  resets: ChartReset[];
}

export type ChartSummaryPart = { text: string } | { at: string };

export interface PaceChart {
  engine: EnginePace['engine'];
  computed_at: string;
  from: string;
  until: string;
  target_percent: number;
  /** The pace's own horizon (its latest current reset); the forecast past it runs the same pool on. */
  horizon_until: string | null;
  /** False for engines that keep only the newest reading (Grok, Kimi): no measured line, only that reading. */
  history: boolean;
  demand_per_hour: number | null;
  accounts: ChartAccount[];
  /** Pool average of the counted accounts. */
  average: { measured: ChartPoint[]; forecast: ChartPoint[]; measured_accounts: number; counted: number };
  /** Times with no quota on any counted account, within the chart. */
  dry: Array<{ from: string; until: string; beyond_horizon: boolean }>;
  /** One sentence for the operator, with instants for the console to render in local time. */
  summary: ChartSummaryPart[];
}

const parse = (iso: string | null | undefined) => {
  const at = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(at) ? at : null;
};
const iso = (ms: number) => new Date(ms).toISOString();
const round = (x: number) => Math.round(x * 100) / 100;
const EPS = 1e-6;

function point(at: number, used: number, unobserved = false): ChartPoint {
  return unobserved ? { at: iso(at), used: round(used), unobserved: true } : { at: iso(at), used: round(used) };
}

interface Measured {
  points: ChartPoint[];
  resets: ChartReset[];
}

/**
 * The measured line of one long window from its change points. Rows inside a
 * window are joined linearly; a rise with readings missing (`CHART_JUMP_POINTS`)
 * is marked unobserved. At a reset the last reading is held up to it, then the
 * line drops to 0 and grows to the first reading of the new window. A reading
 * of an older window arriving later (filed under the wrong account right after
 * a switch) is skipped. From the last reading to now the level is held, marked
 * unobserved once the reading is older than 10 min. Only resets the rows prove
 * (or the row in force crossed) are listed; each one's share is the last
 * reading, a lower bound when that reading is older than 10 min.
 */
export function measuredSeries(
  rows: readonly UsageRow[],
  opts: { from: number; now: number; lengthMs: number | null; target: number },
): Measured {
  const { from, now, lengthMs, target } = opts;
  // Another account's reading filed under this one would end the window on the chart (`withoutStrays`).
  const sorted = withoutStrays(rows.filter((r) => Number.isFinite(r.at) && Number.isFinite(r.used) && r.at <= now).sort((a, b) => a.at - b.at));
  let anchor: UsageRow | undefined;
  for (const r of sorted) if (r.at <= from) anchor = r;
  const inside = sorted.filter((r) => r.at > from);
  const points: ChartPoint[] = [];
  const resets: ChartReset[] = [];
  if (!anchor && !inside.length) return { points, resets };
  const sameWindow = (a: number | null, b: number | null) => a === null || b === null || Math.abs(a - b) <= PACE_RESET_SLACK_MS;

  let value = 0;
  let reset: number | null = null;
  let lastRead = from;
  let read = false; // a reading was taken in the current window
  const crossReset = (at: number) => {
    resets.push({
      at: iso(at),
      when: 'past',
      used_percent: read ? round(value) : null,
      lower_bound: read && at - lastRead > PACE_FRESH_MS,
      expiring_points: read ? round(Math.max(0, target - value)) : null,
      assumed: false,
    });
    if (at > from) {
      points.push(point(at, value));
      points.push(point(at, 0));
    }
    value = 0;
    lastRead = at;
    read = false;
  };
  /** Resets of the window in force that passed before `at`, one window length apart. */
  const passResets = (at: number, next: number | null) => {
    while (reset !== null && reset <= at && (next === null || !sameWindow(reset, next))) {
      crossReset(reset);
      reset = lengthMs ? reset + lengthMs : null;
    }
  };

  if (anchor) {
    value = anchor.used;
    reset = anchor.resetsAt;
    lastRead = anchor.at;
    read = true;
    if (reset !== null && reset <= from) {
      // The anchor's window ended before the chart: its reset is listed only if it is in range.
      passResets(from, null);
      lastRead = from;
    }
    points.push(point(from, value));
  }
  for (const row of inside) {
    if (reset !== null && row.resetsAt !== null && row.resetsAt < reset - PACE_RESET_SLACK_MS) continue;
    passResets(row.at, row.resetsAt);
    if (reset !== null && row.resetsAt !== null && !sameWindow(reset, row.resetsAt)) {
      // A new window that began before the reset on record (the provider moved it).
      crossReset(row.at);
    }
    if (row.resetsAt !== null) reset = row.resetsAt;
    const last = points[points.length - 1];
    if (!last) points.push(point(row.at, row.used));
    else if (Math.abs(row.used - value) > EPS)
      points.push(point(row.at, row.used, row.used - value >= CHART_JUMP_POINTS && row.at - lastRead > CHART_GAP_MS));
    value = row.used;
    lastRead = row.at;
    read = true;
  }
  passResets(now, null);
  const last = points[points.length - 1];
  if (last && Date.parse(last.at) < now) points.push(point(now, value, now - lastRead > PACE_FRESH_MS));
  // No reading since the latest reset: the line after it is assumed.
  if (resets.length && !read) resets[resets.length - 1]!.assumed = true;
  return { points: thin(points), resets: resets.filter((r) => Date.parse(r.at) >= from) };
}

/** Past `CHART_MAX_POINTS`, keep the last point of each hour and both points of every reset. */
function thin(points: ChartPoint[]): ChartPoint[] {
  if (points.length <= CHART_MAX_POINTS) return points;
  const out: ChartPoint[] = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!;
    const next = points[i + 1];
    const at = Date.parse(p.at);
    const jump = (next && next.at === p.at) || (i > 0 && points[i - 1]!.at === p.at);
    const lastOfHour = !next || Math.floor(Date.parse(next.at) / HOUR_MS) !== Math.floor(at / HOUR_MS);
    if (i === 0 || jump || lastOfHour) {
      // A dropped point's unobserved stretch carries over to the next kept one.
      const skipped = out.length ? points.slice(points.indexOf(out[out.length - 1]!) + 1, i) : [];
      out.push(skipped.some((s) => s.unobserved) && !p.unobserved ? { ...p, unobserved: true } : p);
    }
  }
  return out;
}

/** Left and right value of a polyline at `t` (they differ at a reset), or null outside it. */
export function valueAt(points: readonly ChartPoint[], t: number): { left: number; right: number } | null {
  if (!points.length) return null;
  const first = Date.parse(points[0]!.at);
  const last = Date.parse(points[points.length - 1]!.at);
  if (t < first - 1 || t > last + 1) return null;
  let left: number | null = null;
  let right: number | null = null;
  for (let i = 0; i < points.length; i++) {
    const at = Date.parse(points[i]!.at);
    if (Math.abs(at - t) <= 1) {
      if (left === null) left = points[i]!.used;
      right = points[i]!.used;
    } else if (at > t && i > 0 && left === null) {
      const a = points[i - 1]!;
      const ta = Date.parse(a.at);
      const v = a.used + ((points[i]!.used - a.used) * (t - ta)) / (at - ta);
      return { left: v, right: v };
    } else if (at > t) break;
  }
  return left === null || right === null ? null : { left, right };
}

/** Mean of several polylines over the span they all cover, at the union of their points. */
export function averageSeries(series: ReadonlyArray<readonly ChartPoint[]>): ChartPoint[] {
  const lines = series.filter((s) => s.length);
  if (!lines.length) return [];
  const start = Math.max(...lines.map((s) => Date.parse(s[0]!.at)));
  const end = Math.min(...lines.map((s) => Date.parse(s[s.length - 1]!.at)));
  if (end < start) return [];
  const times = [...new Set(lines.flatMap((s) => s.map((p) => Date.parse(p.at))))].filter((t) => t >= start && t <= end);
  times.push(start, end);
  const out: ChartPoint[] = [];
  for (const t of [...new Set(times)].sort((a, b) => a - b)) {
    const values = lines.map((s) => valueAt(s, t));
    if (values.some((v) => v === null)) continue;
    const left = values.reduce((sum, v) => sum + v!.left, 0) / lines.length;
    const right = values.reduce((sum, v) => sum + v!.right, 0) / lines.length;
    out.push(point(t, left));
    if (Math.abs(right - left) > EPS) out.push(point(t, right));
  }
  return out;
}

function listText(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/**
 * Builds the chart of one engine from the pace's inputs and result. Counted
 * accounts get a measured line, a forecast and their resets; accounts the pace
 * does not count keep their measured line and past resets, nothing ahead.
 */
export function buildPaceChart(input: PaceInput, pace: EnginePace): PaceChart {
  const now = input.now;
  const from = now - CHART_SPAN_MS;
  const until = now + CHART_SPAN_MS;
  const T = pace.target_percent;
  const byId = new Map(input.accounts.map((a) => [a.id, a]));
  const counted = pace.accounts.map((a) => ({ input: byId.get(a.account_id)!, long: a.long, label: a.label })).filter((c) => c.input);
  const history = input.engine === 'claude' || input.engine === 'codex';
  const ids = [...new Set([...pace.accounts.map((a) => a.account_id), ...pace.excluded.map((e) => e.account_id)])].sort((a, b) => a - b);

  // Forecast: the pace's pool, run on to the end of the chart.
  const demand = pace.demand.per_hour;
  const sim = paceSimAccounts(counted, T, now);
  const result = demand !== null && sim.length ? simulatePool(sim, demand, now, until) : null;
  const horizon = parse(pace.horizon_until);

  const accounts: ChartAccount[] = ids.map((id, slot) => {
    const source = byId.get(id);
    const paced = pace.accounts.find((a) => a.account_id === id);
    const excluded = pace.excluded.find((e) => e.account_id === id);
    const label = paced?.label ?? excluded?.label ?? source?.label ?? `#${id}`;
    const long = source?.long ?? null;
    const lengthMs = long ? windowLengthMs(long) : null;
    let measured: Measured = { points: [], resets: [] };
    // The account's own target (pool target less its quota reserve), as the pace counts it.
    const target = source ? accountTarget(T, source) : T;
    if (long && long.history) measured = measuredSeries(long.history, { from, now, lengthMs, target });
    else if (long && long.used_percent !== null) {
      // No history kept: the newest reading alone, and the start of its window.
      const observed = parse(long.observed_at);
      if (observed !== null && observed >= from && observed <= now)
        measured.points = [point(observed, long.used_percent), point(now, long.used_percent, now - observed > PACE_FRESH_MS)];
      const reset = parse(long.resets_at);
      const start = parse(long.starts_at) ?? (reset !== null && lengthMs !== null ? reset - lengthMs : null);
      if (start !== null && start >= from && start <= now)
        measured.resets.push({ at: iso(start), when: 'past', used_percent: null, lower_bound: false, expiring_points: null, assumed: false });
    }
    if (paced?.long.freshness === 'assumed_reset' && measured.resets.length) measured.resets[measured.resets.length - 1]!.assumed = true;

    const forecast: ChartPoint[] = [];
    const future: ChartReset[] = [];
    if (paced) {
      const first = parse(paced.long.resets_at);
      const length = lengthMs;
      const path = result?.trajectories.get(id) ?? [];
      const u0 = paced.long.used_percent;
      const cap0 = path[0]?.capacity ?? 0;
      let refilled = false;
      for (let i = 0; i < path.length; i++) {
        const p = path[i]!;
        const prev = path[i - 1];
        if (prev && Math.abs(prev.t - p.t) <= EPS && p.capacity > prev.capacity + EPS) refilled = true;
        // Before the first reset the reading itself, plus what the pool spends here.
        forecast.push(point(p.t, refilled ? target - p.capacity : u0 + (cap0 - p.capacity)));
      }
      if (forecast.length && Date.parse(forecast[forecast.length - 1]!.at) < until) {
        const lastValue = forecast[forecast.length - 1]!.used;
        forecast.push(point(until, lastValue));
      }
      if (first !== null) {
        for (let at = first; at <= until && future.length < 64; at = length ? at + length : Infinity) {
          const before = valueAt(forecast, at);
          const waste = result?.waste.find((w) => w.id === id && Math.abs(w.at - at) <= 1000);
          future.push({
            at: iso(at),
            when: 'future',
            used_percent: before ? round(before.left) : null,
            lower_bound: false,
            expiring_points: result ? round(waste && waste.points >= 0.05 ? waste.points : 0) : null,
            assumed: false,
          });
          if (!length) break;
        }
      }
    }
    return {
      account_id: id,
      label,
      slot,
      counted: Boolean(paced),
      excluded_reason: excluded?.reason ?? null,
      freshness: paced?.long.freshness ?? null,
      observed_at: long?.observed_at ?? null,
      measured: measured.points,
      forecast,
      resets: [...measured.resets.filter((r) => Date.parse(r.at) <= now), ...future],
    };
  });

  const countedLines = accounts.filter((a) => a.counted);
  const measuredLines = countedLines.map((a) => a.measured).filter((m) => m.length);
  const dry = (result?.dry ?? []).map((d) => ({
    from: iso(d.from),
    until: iso(d.until),
    beyond_horizon: horizon === null || d.from >= horizon - 1000,
  }));
  return {
    engine: input.engine,
    computed_at: pace.computed_at,
    from: iso(from),
    until: iso(until),
    target_percent: T,
    horizon_until: pace.horizon_until,
    history,
    demand_per_hour: demand,
    accounts,
    average: {
      measured: averageSeries(measuredLines),
      forecast: averageSeries(countedLines.map((a) => a.forecast)),
      measured_accounts: measuredLines.length,
      counted: countedLines.length,
    },
    dry,
    summary: chartSummary(pace, accounts, dry),
  };
}

/** The account whose (current or a later) reset falls at `at`, from the chart's future resets. */
function resetOwnerAt(accounts: readonly ChartAccount[], at: number): string | null {
  const owner = accounts.find((a) => a.counted && a.resets.some((r) => r.when === 'future' && Math.abs(Date.parse(r.at) - at) <= 1000));
  return owner?.label ?? null;
}

/**
 * One sentence in place of the verdict words: how long the pool lasts at the
 * current pace, and which rate lasts through or uses what expires. Built from
 * the pace's own fields (dry, band, waste, horizon) so it never disagrees with
 * them; a dry span only the longer chart run finds is added as a note.
 */
export function chartSummary(pace: EnginePace, accounts: readonly ChartAccount[], dry: PaceChart['dry']): ChartSummaryPart[] {
  const now = Date.parse(pace.computed_at);
  const D = pace.demand.per_hour;
  const band = pace.band;
  if (pace.verdict === 'unknown' || D === null || !band) return [{ text: pace.text.sentence }];
  const parts: ChartSummaryPart[] = [];
  const text = (t: string) => parts.push({ text: t });
  const at = (ms: number) => parts.push({ at: iso(ms) });
  const first = pace.dry[0];
  if (first) {
    const fromMs = Date.parse(first.from);
    const untilMs = Date.parse(first.until);
    const owner = resetOwnerAt(accounts, untilMs) ?? 'the next account';
    if (fromMs <= now + 60_000) {
      text(`Empty now: no counted account has quota left until ${owner} resets `);
      at(untilMs);
      text('.');
    } else {
      text('Lasts until ');
      at(fromMs);
      text(`, ${spanText(untilMs - fromMs)} before ${owner} resets.`);
    }
    if (band.ceiling_per_hour > 0)
      text(` At up to ${rateText(band.ceiling_per_hour)} points/h it lasts through; the pool now uses ${rateText(D)} points/h.`);
  } else {
    const wasted = pace.waste.by_account.filter((w) => Math.round(w.points) >= 1).sort((a, b) => a.at.localeCompare(b.at));
    const total = Math.round(pace.waste.total);
    if (wasted.length && total >= 1) {
      const w = wasted[0]!;
      const label = accounts.find((a) => a.account_id === w.account_id)?.label ?? `#${w.account_id}`;
      text(`Lasts through. At ${rateText(D)} points/h ${total} points expire unused, the first ${Math.round(w.points)} on ${label} at its reset `);
      at(Date.parse(w.at));
      text('.');
      if (band.floor_per_hour <= band.ceiling_per_hour + 1e-9)
        text(` At least ${rateText(band.floor_per_hour)} points/h would use them.`);
    } else {
      const horizon = parse(pace.horizon_until);
      const owner = horizon !== null ? resetOwnerAt(accounts, horizon) : null;
      if (owner && horizon !== null) {
        text(`Lasts through to ${owner}'s reset `);
        at(horizon);
        text(' with nothing expiring unused.');
      } else text('Lasts through with nothing expiring unused.');
      text(` Up to ${rateText(band.ceiling_per_hour)} points/h still fits; the pool now uses ${rateText(D)} points/h.`);
    }
    const later = dry.find((d) => d.beyond_horizon);
    if (later) {
      text(' Kept up past the next resets, the pool would run empty ');
      at(Date.parse(later.from));
      text('.');
    }
  }
  const unmeasured = pace.excluded.filter((e) => e.reason === 'no_reading' || e.reason === 'reset_passed' || e.reason === 'login_required');
  if (unmeasured.length) text(` Not counted: ${unmeasured.map((e) => `${e.label} (${EXCLUSION_WORDS[e.reason]})`).join(', ')}.`);
  const assumed = pace.accounts.filter((a) => a.long.freshness === 'assumed_reset').map((a) => a.label);
  if (assumed.length) text(` ${listText(assumed)}: ${ASSUMED_RESET_WORDS}.`);
  return parts;
}

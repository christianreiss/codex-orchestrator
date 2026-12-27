import { describe, expect, it } from 'vitest';
import { HOUR_MS, buildEnginePace, simulatePool, type PaceAccountInput, type PaceInput, type UsageRow } from '../../../src/services/quota-pace.js';
import {
  CHART_SPAN_MS,
  averageSeries,
  buildPaceChart,
  measuredSeries,
  valueAt,
  type ChartPoint,
  type PaceChart,
} from '../../../src/services/quota-pace/chart.js';
import { FLAT_24H_RATE, productionPool } from '../../helpers/quota-pace-scenarios.js';

// Monday 2026-11-30 09:00 UTC, the operator's production pool of that morning.
const NOW = Date.parse('2026-11-30T09:00:00Z');
const WEEK = 168 * HOUR_MS;
const FROM = NOW - CHART_SPAN_MS;
const h = (hours: number) => NOW + hours * HOUR_MS;
const iso = (ms: number) => new Date(ms).toISOString();
const row = (at: string, used: number, reset: string): UsageRow => ({ at: Date.parse(at), used, resetsAt: Date.parse(reset) });
const used = (points: readonly ChartPoint[]) => points.map((p) => [p.at, p.used, p.unobserved ?? false]);

function account(id: number, label: string, usedPercent: number, reset: string, history: UsageRow[] | null, extra: Partial<PaceAccountInput> = {}): PaceAccountInput {
  return {
    id,
    label,
    state: 'enabled',
    verification_state: 'verified',
    refresh_state: null,
    unlimited: false,
    plan: 'Max',
    sessions: 1,
    exhausted_until: null,
    long: { used_percent: usedPercent, resets_at: reset, limit_seconds: 604800, observed_at: iso(NOW - 2 * 60_000), history },
    short: null,
    ...extra,
  };
}

const production = () => productionPool();

const chartOf = (input: PaceInput): { chart: PaceChart; pace: ReturnType<typeof buildEnginePace> } => {
  const pace = buildEnginePace(input, null);
  return { pace, chart: buildPaceChart(input, pace) };
};
const accountOf = (chart: PaceChart, label: string) => chart.accounts.find((a) => a.label === label)!;
const text = (chart: PaceChart) => chart.summary.map((p) => ('text' in p ? p.text : `{${p.at}}`)).join('');

describe('quota pace chart: measured lines', () => {
  it('holds the last reading up to a reset, drops to 0 and marks a rise with readings missing', () => {
    const m = measuredSeries(
      [
        row('2026-11-23T00:00:00Z', 70, '2026-11-24T03:00:00Z'),
        row('2026-11-24T10:00:00Z', 5, '2026-12-01T03:00:00Z'),
        row('2026-11-24T11:00:00Z', 6, '2026-12-01T03:00:00Z'),
      ],
      { from: FROM, now: NOW, lengthMs: WEEK, target: 100 },
    );
    // 0 to 5 % with no reading in between was not observed; 5 to 6 % one point at a time was.
    expect(used(m.points)).toEqual([
      [iso(FROM), 70, false],
      ['2026-11-24T03:00:00.000Z', 70, false],
      ['2026-11-24T03:00:00.000Z', 0, false],
      ['2026-11-24T10:00:00.000Z', 5, true],
      ['2026-11-24T11:00:00.000Z', 6, false],
      [iso(NOW), 6, true],
    ]);
    // The last reading was 27 h before the reset: a lower bound; 30 points below the target expired.
    expect(m.resets).toEqual([
      { at: '2026-11-24T03:00:00.000Z', when: 'past', used_percent: 70, lower_bound: true, expiring_points: 30, assumed: false },
    ]);
  });

  it('skips a reading of an older window filed after a switch and collapses unchanged readings', () => {
    const m = measuredSeries(
      [
        row('2026-11-29T10:00:00Z', 10, '2026-12-04T11:00:00Z'),
        row('2026-11-29T10:30:00Z', 90, '2026-11-24T03:00:00Z'),
        row('2026-11-29T11:00:00Z', 10, '2026-12-04T11:00:00Z'),
        row('2026-11-29T12:00:00Z', 12, '2026-12-04T11:00:00Z'),
        row('2026-11-30T08:59:00Z', 12, '2026-12-04T11:00:00Z'),
      ],
      { from: FROM, now: NOW, lengthMs: WEEK, target: 100 },
    );
    expect(used(m.points)).toEqual([
      ['2026-11-29T10:00:00.000Z', 10, false],
      ['2026-11-29T12:00:00.000Z', 12, false],
      [iso(NOW), 12, false],
    ]);
    expect(m.resets).toEqual([]);
  });

  it('marks the newest reset as assumed when nothing was read after it', () => {
    // Read last on 23.11. in the window ending 24.11.; nothing read since.
    const m = measuredSeries([row('2026-11-23T10:00:00Z', 80, '2026-11-24T03:00:00Z')], { from: FROM, now: NOW, lengthMs: WEEK, target: 95 });
    expect(m.resets).toEqual([
      { at: '2026-11-24T03:00:00.000Z', when: 'past', used_percent: 80, lower_bound: true, expiring_points: 15, assumed: true },
    ]);
    expect(used(m.points).at(-1)).toEqual([iso(NOW), 0, true]);
  });

  it('starts at 0 when the reading in force at the chart start belongs to a window that already reset', () => {
    const m = measuredSeries(
      [row('2026-11-15T10:00:00Z', 80, '2026-11-20T03:00:00Z'), row('2026-11-28T10:00:00Z', 30, '2026-12-04T03:00:00Z')],
      { from: FROM, now: NOW, lengthMs: WEEK, target: 100 },
    );
    expect(used(m.points)[0]).toEqual([iso(FROM), 0, false]);
    // 27.11. 03:00 is inside the chart: nothing was read in that window, so its level is unknown.
    expect(m.resets.map((r) => [r.at, r.used_percent])).toEqual([['2026-11-27T03:00:00.000Z', null]]);
  });

  it('has nothing to draw without readings', () => {
    expect(measuredSeries([], { from: FROM, now: NOW, lengthMs: WEEK, target: 100 })).toEqual({ points: [], resets: [] });
  });
});

describe('quota pace chart: polylines', () => {
  const p = (hours: number, value: number): ChartPoint => ({ at: iso(h(hours)), used: value });

  it('reads both sides of a reset and interpolates between points', () => {
    const line = [p(0, 10), p(10, 50), p(10, 0), p(20, 40)];
    expect(valueAt(line, h(5))).toEqual({ left: 30, right: 30 });
    expect(valueAt(line, h(10))).toEqual({ left: 50, right: 0 });
    expect(valueAt(line, h(21))).toBeNull();
  });

  it('averages over the span every line covers, with both sides of each reset', () => {
    const avg = averageSeries([
      [p(0, 10), p(10, 50), p(10, 0), p(20, 40)],
      [p(5, 20), p(20, 20)],
    ]);
    expect(avg.map((x) => [x.at, x.used])).toEqual([
      [iso(h(5)), 25],
      [iso(h(10)), 35],
      [iso(h(10)), 10],
      [iso(h(20)), 30],
    ]);
  });

  it('marks where a simulated account starts spending after it idled', () => {
    const r = simulatePool(
      [
        { id: 1, capacity: 10, resetAt: h(100), lengthMs: WEEK, refill: 100 },
        { id: 2, capacity: 50, resetAt: h(200), lengthMs: WEEK, refill: 100 },
      ],
      1,
      NOW,
      h(150),
    );
    // Account 2 holds 50 until account 1 is empty at +10 h, then spends.
    expect(r.trajectories.get(2)!.slice(0, 3).map((x) => [(x.t - NOW) / HOUR_MS, x.capacity])).toEqual([
      [0, 50],
      [10, 50],
      [60, 0],
    ]);
    // Account 1's reset: the level held up to it, then the refill at the same instant.
    expect(r.trajectories.get(1)!.map((x) => [(x.t - NOW) / HOUR_MS, x.capacity])).toEqual([
      [0, 10],
      [10, 0],
      [100, 0],
      [100, 100],
      [150, 50],
    ]);
  });
});

describe('quota pace chart: the operator pool of 30.11.', () => {
  const { chart, pace } = chartOf(production());

  it('spans seven days back and ahead, with stable colour slots by account id', () => {
    expect([chart.from, chart.until]).toEqual([iso(NOW - 7 * 24 * HOUR_MS), iso(NOW + 7 * 24 * HOUR_MS)]);
    expect(chart.accounts.map((a) => [a.account_id, a.label, a.slot, a.counted])).toEqual([
      [1, 'Private', 0, true],
      [2, 'Cod', 1, true],
      [3, 'Bay', 2, true],
    ]);
    expect(chart.history).toBe(true);
    expect(chart.demand_per_hour).toBeCloseTo(pace.demand.per_hour!, 9);
  });

  it('starts every forecast at the reading and drops it to 0 at each reset', () => {
    const ics = accountOf(chart, 'Cod');
    expect(ics.forecast[0]).toEqual({ at: iso(NOW), used: 95 });
    const reset = '2026-12-01T03:00:00.000Z';
    const at = ics.forecast.filter((p) => p.at === reset).map((p) => p.used);
    expect(at).toEqual([100, 0]);
    expect(ics.forecast.at(-1)!.at).toBe(chart.until);
    // The measured line ends at now on the reading.
    expect(ics.measured.at(-1)).toEqual({ at: iso(NOW), used: 95 });
  });

  it('lists past and future resets with the level and what expires', () => {
    const ics = accountOf(chart, 'Cod');
    expect(ics.resets.map((r) => [r.at, r.when, r.used_percent, r.expiring_points])).toEqual([
      ['2026-11-24T03:00:00.000Z', 'past', 70, 30],
      ['2026-12-01T03:00:00.000Z', 'future', 100, 0],
    ]);
    const priv = accountOf(chart, 'Private');
    expect(priv.resets[0]).toMatchObject({ at: '2026-11-29T15:00:00.000Z', when: 'past', used_percent: 40, lower_bound: true, expiring_points: 60 });
  });

  it('agrees with the pace up to its horizon: waste and the dry span', () => {
    const horizon = Date.parse(pace.horizon_until!);
    for (const w of pace.waste.by_account) {
      const reset = chart.accounts.find((a) => a.account_id === w.account_id)!.resets.find((r) => r.when === 'future' && r.at === w.at)!;
      expect(reset.expiring_points).toBeCloseTo(w.points, 1);
    }
    for (const a of chart.accounts)
      for (const r of a.resets.filter((x) => x.when === 'future' && Date.parse(x.at) <= horizon && !pace.waste.by_account.some((w) => w.account_id === a.account_id && w.at === x.at)))
        expect(r.expiring_points).toBe(0);
    expect(pace.verdict).toBe('tight');
    expect(chart.dry[0]).toMatchObject({ from: pace.dry[0]!.from, until: pace.dry[0]!.until, beyond_horizon: false });
  });

  it('averages the counted accounts, measured and forecast', () => {
    expect(chart.average.counted).toBe(3);
    expect(chart.average.measured_accounts).toBe(3);
    // At now the forecast average is the mean of the three readings.
    expect(chart.average.forecast[0]).toEqual({ at: iso(NOW), used: Math.round(((0 + 95 + 53) / 3) * 100) / 100 });
    expect(chart.average.measured.at(-1)!.used).toBeCloseTo((0 + 95 + 53) / 3, 2);
    // Every account has a reading in force at the chart start, so the measured average starts there.
    expect(chart.average.measured[0]!.at).toBe(iso(FROM));
  });

  it('says how long the pool lasts instead of the verdict word', () => {
    expect(chart.summary[0]).toEqual({ text: 'Lasts until ' });
    expect(chart.summary[1]).toEqual({ at: pace.dry[0]!.from });
    expect(pace.demand.per_hour).toBeCloseTo(2.5, 6);
    // The rates stand beside the chart as figures of their own, so the sentence leaves them out.
    expect(text(chart)).toBe(`Lasts until {${pace.dry[0]!.from}}, 9 h before Private resets.`);
    expect(pace.dry[0]!.from.slice(0, 16)).toBe('2026-12-06T05:48');
  });

  it('says what goes unused, where first, and when every account is full already', () => {
    const slow = chartOf(productionPool({ icsGain: 4, dlsGain: 3 }));
    expect(text(slow.chart)).toBe('Lasts through. 108% of one account will go unused, the first 23% on Bay at its reset {2026-12-04T11:00:00.000Z}.');
    const one: PaceInput = {
      engine: 'codex', now: NOW, target_percent: 100, mode: 'auto', strategy: 'reset_aware', rate_basis: FLAT_24H_RATE,
      accounts: [account(1, 'Solo', 20, iso(h(24)), [row(iso(h(-30)), 10, iso(h(24))), row(iso(h(-1)), 20, iso(h(24)))])],
    };
    expect(text(chartOf(one).chart)).toMatch(/^Lasts through\. \d+% will go unused on Solo at its reset \{2026-12-01T09:00:00\.000Z\}\./);
    const full = (accounts: PaceAccountInput[]) => text(chartOf({ ...one, accounts }).chart);
    const spent = (id: number, label: string, hours: number) => account(id, label, 100, iso(h(hours)), [row(iso(h(-30)), 60, iso(h(hours))), row(iso(h(-1)), 100, iso(h(hours)))]);
    expect(full([spent(1, 'Solo', 24)])).toMatch(/^Full until Solo resets \{2026-12-01T09:00:00\.000Z\}\./);
    expect(full([spent(1, 'Solo', 24), spent(2, 'Duo', 48)])).toMatch(/^All accounts are full until Solo resets \{2026-12-01T09:00:00\.000Z\}\./);
  });

  it('keeps the pace numbers whether the history covers 24 hours or seven days', () => {
    const full = production();
    const short: PaceInput = {
      ...full,
      accounts: full.accounts.map((a) => ({
        ...a,
        long: a.long && { ...a.long, history: (() => {
          const rows = a.long!.history!;
          const start = NOW - 24 * HOUR_MS;
          const anchor = rows.filter((r) => r.at <= start).at(-1);
          return [...(anchor ? [anchor] : []), ...rows.filter((r) => r.at > start)];
        })() },
      })),
    };
    expect(buildEnginePace(short, null)).toEqual(buildEnginePace(full, null));
  });
});

describe('quota pace chart: honest states', () => {
  it('names accounts it does not count, keeps their measured line and leaves them out of the average', () => {
    const input = production();
    input.accounts = [
      ...input.accounts.slice(1),
      { ...input.accounts[0]!, state: 'paused' },
      account(4, 'Spare', 0, '2026-12-06T15:00:00Z', null, { long: null }),
    ];
    const { chart } = chartOf(input);
    const paused = accountOf(chart, 'Private');
    expect(paused).toMatchObject({ counted: false, excluded_reason: 'paused', forecast: [], slot: 0 });
    expect(paused.measured.length).toBeGreaterThan(0);
    expect(paused.resets.every((r) => r.when === 'past')).toBe(true);
    expect(accountOf(chart, 'Spare')).toMatchObject({ counted: false, excluded_reason: 'no_reading', measured: [], forecast: [], resets: [], slot: 3 });
    expect(chart.average.counted).toBe(2);
    expect(chart.average.forecast[0]!.used).toBe(74);
    expect(text(chart)).toContain('Not counted: Spare (no reading).');
  });

  it('draws an account whose reset passed unread as assumed from 0 %', () => {
    const base = production();
    const input = { ...base, accounts: [...base.accounts] };
    input.accounts[0] = account(1, 'Private', 40, '2026-11-29T15:00:00Z', [row('2026-11-28T10:00:00Z', 40, '2026-11-29T15:00:00Z')], {
      long: { used_percent: 40, resets_at: '2026-11-29T15:00:00Z', limit_seconds: 604800, observed_at: '2026-11-28T10:00:00Z', history: [row('2026-11-28T10:00:00Z', 40, '2026-11-29T15:00:00Z')] },
    });
    const { chart } = chartOf(input);
    const priv = accountOf(chart, 'Private');
    expect(priv).toMatchObject({ counted: true, freshness: 'assumed_reset' });
    expect(priv.resets[0]).toMatchObject({ at: '2026-11-29T15:00:00.000Z', when: 'past', used_percent: 40, assumed: true });
    expect(priv.measured.at(-1)).toEqual({ at: iso(NOW), used: 0, unobserved: true });
    expect(priv.forecast[0]).toEqual({ at: iso(NOW), used: 0 });
    expect(priv.resets.find((r) => r.when === 'future')!.at).toBe('2026-12-06T15:00:00.000Z');
    expect(text(chart)).toContain('Private: assumed reset, not yet read.');
  });

  it.each(['grok', 'kimi'] as const)('%s keeps no history: the newest reading and the start of its window only', (engine) => {
    const input = production();
    input.engine = engine;
    input.accounts = input.accounts.map((a) => ({ ...a, long: a.long && { ...a.long, history: null } }));
    const { chart } = chartOf(input);
    expect(chart.history).toBe(false);
    const dls = accountOf(chart, 'Bay');
    expect(dls.measured).toEqual([
      { at: iso(NOW - 2 * 60_000), used: 53 },
      { at: iso(NOW), used: 53 },
    ]);
    expect(dls.resets[0]).toEqual({ at: '2026-11-27T11:00:00.000Z', when: 'past', used_percent: null, lower_bound: false, expiring_points: null, assumed: false });
    expect(dls.forecast.length).toBeGreaterThan(1);
  });

  it('forecasts nothing without a rate, but still places the resets', () => {
    const input = production();
    input.accounts = input.accounts.map((a) => ({ ...a, long: a.long && { ...a.long, history: null, limit_seconds: 604800 } }));
    input.now = Date.parse('2026-11-23T03:00:30Z');
    // Too early in every window for a window average: no rate at all.
    input.accounts = input.accounts.map((a) => ({
      ...a,
      long: a.long && { ...a.long, resets_at: '2026-11-30T03:00:00Z', observed_at: '2026-11-23T03:00:00Z' },
    }));
    const pace = buildEnginePace(input, null);
    expect(pace.demand.per_hour).toBeNull();
    const chart = buildPaceChart(input, pace);
    for (const a of chart.accounts) {
      expect(a.forecast).toEqual([]);
      expect(a.resets.filter((r) => r.when === 'future').every((r) => r.used_percent === null && r.expiring_points === null)).toBe(true);
    }
    expect(chart.average.forecast).toEqual([]);
    expect(chart.dry).toEqual([]);
    expect(chart.summary).toEqual([{ text: pace.text.sentence }]);
  });

  it('notes a dry span past the pace horizon without changing the pace sentence', () => {
    // One account, plenty now, reset tomorrow; at a fast pace the refilled week runs out later.
    const input: PaceInput = {
      engine: 'codex',
      now: NOW,
      target_percent: 100,
      mode: 'auto',
      strategy: 'reset_aware',
      rate_basis: FLAT_24H_RATE,
      accounts: [account(1, 'Solo', 20, iso(h(24)), [row(iso(h(-30)), 0, iso(h(24))), row(iso(h(-1)), 20, iso(h(24)))])],
    };
    const { chart, pace } = chartOf(input);
    expect(pace.dry).toEqual([]);
    expect(chart.dry[0]).toMatchObject({ beyond_horizon: true });
    expect(text(chart)).toContain('Kept up past the next resets, the account would be full {');
  });
});

describe('quota pace chart: an average needs every counted account', () => {
  it('starts the measured average at the latest first reading among them', () => {
    const input = productionPool();
    // Private read for the first time on 28.11.
    input.accounts[0]!.long!.history = input.accounts[0]!.long!.history!.filter((r) => r.at >= Date.parse('2026-11-28T10:00:00Z'));
    const chart = buildPaceChart(input, buildEnginePace(input, null));
    expect(chart.average.measured[0]!.at).toBe('2026-11-28T10:00:00.000Z');
  });
});

describe('quota pace chart: a reading filed under the wrong account', () => {
  it('draws one continuous line and lists no reset for a stray of a newer window', () => {
    const own = iso(h(48));
    const other = iso(h(100));
    const input: PaceInput = {
      engine: 'claude', now: NOW, target_percent: 100, mode: 'auto', strategy: 'reset_aware', rate_basis: FLAT_24H_RATE,
      accounts: [account(1, 'Bay', 40, own, [row(iso(h(-60)), 0, own), row(iso(h(-30)), 20, own), row(iso(h(-29)), 91, other), row(iso(h(-28)), 21, own), row(iso(h(-1)), 40, own)])],
    };
    const { chart } = chartOf(input);
    const dls = chart.accounts.find((a) => a.label === 'Bay')!;
    expect(dls.measured.map((p) => p.used)).not.toContain(91);
    expect(dls.measured.map((p) => p.used)).toContain(21);
    expect(dls.resets.filter((r) => r.when === 'past')).toEqual([]);
  });
});

describe('quota pace chart: an account quota reserve', () => {
  it('agrees with the pace on what expires when an account keeps a reserve', () => {
    const input = production();
    input.accounts = input.accounts.map((a) => ({ ...a, reserve_percent: 20 }));
    const { chart, pace } = chartOf(input);
    const plain = chartOf(production());
    expect(pace.accounts.every((a) => a.reserve_percent === 20)).toBe(true);
    // The reserve is not capacity: less can expire unused.
    expect(pace.waste.total).toBeLessThanOrEqual(plain.pace.waste.total);
    for (const w of pace.waste.by_account) {
      const reset = chart.accounts.find((a) => a.account_id === w.account_id)!.resets.find((r) => r.when === 'future' && r.at === w.at)!;
      expect(reset.expiring_points).toBeCloseTo(w.points, 1);
    }
  });
});

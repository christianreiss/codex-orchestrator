/**
 * Pace inputs for the chart tests and the console fixtures
 * (`frontend/e2e/quota-pace-chart-examples.json`): the operator's Claude pool
 * of Monday 2026-11-30 09:00 UTC and variations of it.
 */
import { HOUR_MS, type PaceAccountInput, type PaceInput, type RateBasis, type UsageRow } from '../../src/services/quota-pace.js';
import type { Engine } from '../../src/util/engine.js';

/**
 * The flat 24 h rate of the worked examples in docs/reports/quota-pace-design.md.
 * Production always measures on the weighted basis; the examples pin this one.
 */
export const FLAT_24H_RATE: RateBasis = { lookback_ms: 24 * HOUR_MS, half_life_ms: null };

export const SCENARIO_NOW = Date.parse('2026-11-30T09:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
export const usageRow = (at: string, used: number, reset: string): UsageRow => ({ at: Date.parse(at), used, resetsAt: Date.parse(reset) });

export function scenarioAccount(
  id: number,
  label: string,
  usedPercent: number,
  reset: string,
  history: UsageRow[] | null,
  extra: Partial<PaceAccountInput> = {},
): PaceAccountInput {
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
    long: { used_percent: usedPercent, resets_at: reset, limit_seconds: 604800, observed_at: iso(SCENARIO_NOW - 2 * 60_000), history },
    short: null,
    ...extra,
  };
}

/**
 * Change points of a window read while it was used: one row per point gained
 * between consecutive key points (at, used), as storage keeps them. Key points
 * are made non-decreasing first (usage only grows within a window).
 */
export function rampRows(reset: string, ...keys: Array<[at: string, used: number]>): UsageRow[] {
  const levels = keys.map(([, used]) => used);
  for (let i = levels.length - 2; i >= 0; i--) levels[i] = Math.min(levels[i]!, levels[i + 1]!);
  const rows: UsageRow[] = [usageRow(keys[0]![0], levels[0]!, reset)];
  for (let i = 1; i < keys.length; i++) {
    const [t1, t2] = [Date.parse(keys[i - 1]![0]), Date.parse(keys[i]![0])];
    const [v1, v2] = [levels[i - 1]!, levels[i]!];
    for (let k = Math.floor(v1) + 1; k <= v2; k++) rows.push(usageRow(iso(t1 + ((k - v1) / (v2 - v1)) * (t2 - t1)), k, reset));
  }
  return rows;
}

/**
 * Cod 95 % (reset 01.12. 03:00), Bay 53 % (reset 04.12. 11:00, 18 % the day
 * before), Private 0 % (reset 06.12. 15:00), routing target 100. Over the last
 * 24 h Cod gained `icsGain` and Bay `dlsGain` points: 25 + 35 is the 2.5
 * points/h measured that morning.
 */
export function productionPool(options: { icsGain?: number; dlsGain?: number; engine?: Engine } = {}): PaceInput {
  const icsGain = options.icsGain ?? 25;
  const dlsGain = options.dlsGain ?? 35;
  return {
    engine: options.engine ?? 'claude',
    now: SCENARIO_NOW,
    target_percent: 100,
    mode: 'auto',
    strategy: 'reset_aware',
    // The console fixtures and worked numbers were measured on the flat 24 h basis.
    rate_basis: FLAT_24H_RATE,
    accounts: [
      scenarioAccount(1, 'Private', 0, '2026-12-06T15:00:00Z', [
        ...rampRows('2026-11-29T15:00:00Z', ['2026-11-22T12:00:00Z', 10], ['2026-11-24T08:00:00Z', 12], ['2026-11-28T10:00:00Z', 40]),
        usageRow('2026-11-29T16:00:00Z', 0, '2026-12-06T15:00:00Z'),
        // The newest reading, unchanged, kept in owner RAM (merged in by inputs.ts).
        usageRow('2026-11-30T08:58:00Z', 0, '2026-12-06T15:00:00Z'),
      ]),
      scenarioAccount(2, 'Cod', 95, '2026-12-01T03:00:00Z', [
        usageRow('2026-11-23T00:00:00Z', 70, '2026-11-24T03:00:00Z'),
        ...rampRows(
          '2026-12-01T03:00:00Z',
          ['2026-11-24T10:00:00Z', 1],
          ['2026-11-26T14:00:00Z', 31],
          ['2026-11-28T09:00:00Z', 31],
          ['2026-11-28T18:00:00Z', 52],
          ['2026-11-29T09:00:00Z', 95 - icsGain],
          ['2026-11-30T08:58:00Z', 95],
        ),
      ]),
      scenarioAccount(3, 'Bay', 53, '2026-12-04T11:00:00Z', [
        ...rampRows('2026-11-27T11:00:00Z', ['2026-11-22T20:00:00Z', 60], ['2026-11-26T20:00:00Z', 88]),
        ...rampRows(
          '2026-12-04T11:00:00Z',
          ['2026-11-27T13:00:00Z', 1],
          ['2026-11-28T15:00:00Z', 9],
          ['2026-11-29T08:00:00Z', 53 - dlsGain],
          ['2026-11-29T12:00:00Z', 53 - dlsGain + 1],
          ['2026-11-30T08:00:00Z', 53],
        ),
        usageRow('2026-11-30T08:58:00Z', 53, '2026-12-04T11:00:00Z'),
      ]),
    ],
  };
}

export const hoursFrom = (hours: number) => SCENARIO_NOW + hours * HOUR_MS;

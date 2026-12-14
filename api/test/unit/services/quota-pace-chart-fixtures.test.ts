/**
 * The console's quota pace chart fixtures (`frontend/e2e/quota-pace-chart-examples.json`) are
 * this builder's output for fixed scenarios, so the console is tested against what the server
 * really sends. Regenerate with `WRITE_PACE_CHART_FIXTURES=1 npx vitest run <this file>`.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildEnginePace, type PaceInput } from '../../../src/services/quota-pace.js';
import { buildPaceChart } from '../../../src/services/quota-pace/chart.js';
import { productionPool, scenarioAccount } from '../../helpers/quota-pace-scenarios.js';

const FIXTURE = fileURLToPath(new URL('../../../../frontend/e2e/quota-pace-chart-examples.json', import.meta.url));

function scenarios(): Record<string, PaceInput> {
  const noReading = productionPool();
  noReading.accounts = [...noReading.accounts, scenarioAccount(4, 'Spare', 0, '2026-12-06T15:00:00Z', null, { long: null })];
  const newestOnly = (engine: 'grok' | 'kimi') => {
    const input = productionPool({ engine });
    input.accounts = input.accounts.map((a) => ({ ...a, long: a.long && { ...a.long, history: null } }));
    return input;
  };
  // The operator's pool as the console shows it: each account also has a 5-hour reading.
  const normal = productionPool();
  const short = (used: number) => ({ used_percent: used, resets_at: '2026-11-30T11:00:00Z', limit_seconds: 18_000, observed_at: '2026-11-30T08:58:00Z', history: null });
  normal.accounts = normal.accounts.map((a) => ({ ...a, short: short(a.label === 'Cod' ? 40 : a.label === 'Bay' ? 20 : 0) }));
  return {
    // Runs dry on 06.12., 9 h before Private resets. The other scenarios have no 5-hour reading.
    normal,
    no_reading: noReading,
    // Twice the pace: the pool runs dry within days.
    empty: productionPool({ icsGain: 45, dlsGain: 53 }),
    // A slow day: most of the quota expires unused.
    room: productionPool({ icsGain: 4, dlsGain: 3 }),
    // Grok and Kimi keep only the newest reading.
    no_history: newestOnly('grok'),
    no_history_kimi: newestOnly('kimi'),
  };
}

function build() {
  return Object.fromEntries(
    Object.entries(scenarios()).map(([name, input]) => {
      const { chart: _none, ...pace } = buildEnginePace(input, null);
      return [name, { pace, chart: buildPaceChart(input, pace) }];
    }),
  );
}

describe('quota pace chart console fixtures', () => {
  it('match the builder', () => {
    const built = JSON.parse(JSON.stringify(build()));
    if (process.env.WRITE_PACE_CHART_FIXTURES === '1') writeFileSync(FIXTURE, `${JSON.stringify(built)}\n`);
    expect(JSON.parse(readFileSync(FIXTURE, 'utf8'))).toEqual(built);
  });

  it('cover the states the console shows', () => {
    const built = build();
    // Dry on 06.12., days out and after Cod has refilled: Tight, not Too hot (D-17).
    expect(built.normal!.pace.verdict).toBe('tight');
    expect(built.normal!.pace.text.action).not.toBeNull();
    expect(built.normal!.pace.text.right_now).toBe('5 h: Private 0 %, Cod 40 % and Bay 20 % have room.');
    expect(built.room!.pace.text.right_now).toMatch(/have no 5-hour reading/);
    expect(built.no_reading!.pace.excluded).toEqual([{ account_id: 4, label: 'Spare', reason: 'no_reading' }]);
    expect(built.empty!.pace.dry.length).toBeGreaterThan(0);
    expect(built.room!.pace.verdict).toBe('room');
    expect(built.no_history!.chart.history).toBe(false);
    expect(built.no_history_kimi!.chart.history).toBe(false);
  });
});

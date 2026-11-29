import { describe, expect, it } from 'vitest';
import { HOUR_MS, LONG_LOOKBACK_MS, SHORT_LOOKBACK_MS, historyRate, type UsageRow } from '../../../src/services/quota-pace.js';
import { claudeWindowRows, codexWindowRows, mergeRamRows } from '../../../src/services/quota-pace/inputs.js';

const NOW = Date.parse('2026-11-28T12:00:00Z');
const RESET = NOW + 50 * HOUR_MS;
const row = (hours: number, used: number, reset: number | null = RESET): UsageRow => ({ at: NOW + hours * HOUR_MS, used, resetsAt: reset });

describe('historyRate: burn rate from change points', () => {
  it('measures one window over the full lookback from the reading at its start', () => {
    expect(historyRate([row(-30, 40), row(-10, 46), row(-1, 52)], NOW, LONG_LOOKBACK_MS)).toEqual({
      rate: 12 / 24,
      basis: 'history',
      covered_ms: LONG_LOOKBACK_MS,
    });
  });

  it('an idle account with an old reading gained nothing (change points only)', () => {
    expect(historyRate([row(-30, 15)], NOW, LONG_LOOKBACK_MS)).toMatchObject({ rate: 0, basis: 'history' });
  });

  it('segments by reset: a window that began inside the lookback starts from zero', () => {
    // The previous window reset 6 h ago.
    const rows = [row(-30, 80, NOW - 6 * HOUR_MS), row(-12, 90, NOW - 6 * HOUR_MS), row(-3, 7, RESET), row(-1, 9, RESET)];
    // Old window +10 (80 → 90), new window +9 from 0.
    expect(historyRate(rows, NOW, LONG_LOOKBACK_MS)!.rate).toBeCloseTo(19 / 24, 9);
  });

  it('treats resets within ten minutes as the same window', () => {
    const rows = [row(-30, 20, RESET), row(-5, 30, RESET + 5 * 60_000), row(-1, 34, RESET - 4 * 60_000)];
    expect(historyRate(rows, NOW, LONG_LOOKBACK_MS)!.rate).toBeCloseTo(14 / 24, 9);
  });

  it('absorbs a held reading that later stepped down: max(0, last - start) per window', () => {
    // A held 60 (the statusline repeated a higher figure), then the true 50.
    const rows = [row(-30, 40), row(-8, 60), row(-2, 50)];
    expect(historyRate(rows, NOW, LONG_LOOKBACK_MS)!.rate).toBeCloseTo(10 / 24, 9);
    // A reading filed under the wrong account right after a switch never makes the rate negative.
    expect(historyRate([row(-30, 70), row(-3, 20)], NOW, LONG_LOOKBACK_MS)!.rate).toBe(0);
  });

  it('without a reading at the lookback start, covers from the first reading, at least 2 h', () => {
    expect(historyRate([row(-6, 10), row(-1, 16)], NOW, LONG_LOOKBACK_MS)).toEqual({
      rate: 6 / 6,
      basis: 'history_partial',
      covered_ms: 6 * HOUR_MS,
    });
    // Too short: the caller falls back to the window average.
    expect(historyRate([row(-1.5, 10), row(-0.5, 16)], NOW, LONG_LOOKBACK_MS)).toBeNull();
    expect(historyRate([], NOW, LONG_LOOKBACK_MS)).toBeNull();
  });

  it('the 60-minute lookback needs a reading at its start', () => {
    expect(historyRate([row(-2, 10), row(-0.5, 11.2)], NOW, SHORT_LOOKBACK_MS)!.rate).toBeCloseTo(1.2, 9);
    expect(historyRate([row(-0.9, 10), row(-0.5, 12)], NOW, SHORT_LOOKBACK_MS)).toBeNull();
  });

  it('ignores readings from the future', () => {
    expect(historyRate([row(-30, 10), row(1, 90)], NOW, LONG_LOOKBACK_MS)!.rate).toBe(0);
  });
});

describe('pace inputs: stored rows', () => {
  it('merges the RAM row without moving the stored change point', () => {
    const cold = [
      { id: 1, fetchedAt: '2026-11-27T10:00:00.000Z', v: 40 },
      { id: 2, fetchedAt: '2026-11-28T09:00:00.000Z', v: 52 },
    ];
    // Same id, same reading, newer fetchedAt: a same-day unchanged report kept in RAM only.
    const ram = [{ id: 2, fetchedAt: '2026-11-28T11:59:00.000Z', v: 52 }, { id: 2, fetchedAt: '2026-11-28T09:00:00.000Z', v: 52 }];
    expect(mergeRamRows(cold, ram).map((r) => [r.id, r.fetchedAt])).toEqual([
      [1, '2026-11-27T10:00:00.000Z'],
      [2, '2026-11-28T09:00:00.000Z'],
      [2, '2026-11-28T11:59:00.000Z'],
    ]);
    // A RAM row the database has not seen yet is added.
    expect(mergeRamRows(cold, [{ id: 3, fetchedAt: '2026-11-28T11:00:00.000Z', v: 55 }])).toHaveLength(3);
  });

  it('reads Claude weekly and five-hour rows, skipping empty windows', () => {
    const rows = [
      { id: 1, fetchedAt: '2026-11-28T10:00:00Z', fiveHourUsedPercent: 12, fiveHourResetsAt: '2026-11-28T14:00:00Z', sevenDayUsedPercent: null, sevenDayResetsAt: null },
      { id: 2, fetchedAt: '2026-11-28T11:00:00Z', fiveHourUsedPercent: 20, fiveHourResetsAt: '2026-11-28T14:00:00Z', sevenDayUsedPercent: 51, sevenDayResetsAt: '2026-12-01T12:00:00Z' },
    ];
    expect(claudeWindowRows(rows, 'long')).toEqual([{ at: Date.parse('2026-11-28T11:00:00Z'), used: 51, resetsAt: Date.parse('2026-12-01T12:00:00Z') }]);
    expect(claudeWindowRows(rows, 'short').map((r) => r.used)).toEqual([12, 20]);
  });

  it('picks the Codex weekly slot by its length and skips failed polls', () => {
    const base = { primaryResetAt: '2026-11-28T14:00:00Z', secondaryResetAt: '2026-12-01T12:00:00Z' };
    const rows = [
      { id: 1, fetchedAt: '2026-11-28T10:00:00Z', status: 'ok', primaryUsedPercent: 10, primaryLimitSeconds: 18000, secondaryUsedPercent: 40, secondaryLimitSeconds: 604800, ...base },
      { id: 2, fetchedAt: '2026-11-28T10:30:00Z', status: 'error', primaryUsedPercent: 99, primaryLimitSeconds: 18000, secondaryUsedPercent: 99, secondaryLimitSeconds: 604800, ...base },
      // The slots swapped meaning.
      { id: 3, fetchedAt: '2026-11-28T11:00:00Z', status: 'rate_limited', primaryUsedPercent: 45, primaryLimitSeconds: 604800, secondaryUsedPercent: 15, secondaryLimitSeconds: 18000, primaryResetAt: base.secondaryResetAt, secondaryResetAt: base.primaryResetAt },
    ];
    expect(codexWindowRows(rows, 'long').map((r) => r.used)).toEqual([40, 45]);
    expect(codexWindowRows(rows, 'short').map((r) => r.used)).toEqual([10, 15]);
  });
});

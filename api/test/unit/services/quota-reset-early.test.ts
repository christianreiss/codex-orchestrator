import { describe, expect, it } from 'vitest';
import { detectEarlyResets, parseEarlyReset, EARLY_RESET_SHOW_MS, type UsageReading } from '../../../src/services/quota-reset-early.js';
import { earlyResetSummary, parseEarlyResetSourceKey, earlyResetSourceKey } from '../../../src/services/companion/early-reset-push.js';

const H = 3_600_000;
const t0 = Date.parse('2026-12-01T22:00:00Z');
const at = (h: number) => new Date(t0 + h * H).toISOString();
const reading = (h: number, short: [number | null, number | null], long: [number | null, number | null]): UsageReading => ({
  at: at(h),
  short: { used: short[0], resetsAt: short[1] === null ? null : at(short[1]) },
  long: { used: long[0], resetsAt: long[1] === null ? null : at(long[1]) },
});

describe('off-schedule resets', () => {
  it('sees a free reset that starts a new window (the reset time moves)', () => {
    const prev = reading(0, [40, 3], [62, 80]);
    const next = reading(0.5, [0, 5.5], [0, 168.5]);
    expect(detectEarlyResets(prev, next)).toEqual([
      { window: 'short', before: 40, after: 0, scheduled_reset_at: at(3), new_reset_at: at(5.5) },
      { window: 'long', before: 62, after: 0, scheduled_reset_at: at(80), new_reset_at: at(168.5) },
    ]);
  });

  it('sees a reset that keeps the schedule (a spent banked reset)', () => {
    expect(detectEarlyResets(reading(0, [null, null], [88, 50]), reading(1, [null, null], [3, 50]))).toEqual([
      { window: 'long', before: 88, after: 3, scheduled_reset_at: at(50), new_reset_at: null },
    ]);
  });

  it('ignores the scheduled reset, small drops, little use and missing figures', () => {
    // The window ended on time (the reading came after, or within 5 min of, the stated reset).
    expect(detectEarlyResets(reading(0, [90, 2], [10, 80]), reading(2, [0, 7], [10, 80]))).toEqual([]);
    expect(detectEarlyResets(reading(0, [90, 2], [10, 80]), reading(1.95, [0, 7], [10, 80]))).toEqual([]);
    // A drop of a few points (rounding, a merged reading) is no reset.
    expect(detectEarlyResets(reading(0, [40, 3], [62, 80]), reading(1, [35, 3], [55, 80]))).toEqual([]);
    // Too little use before to tell.
    expect(detectEarlyResets(reading(0, [8, 3], [5, 80]), reading(1, [0, 3], [0, 80]))).toEqual([]);
    // Half or more is left of the old figure.
    expect(detectEarlyResets(reading(0, [60, 3], [62, 80]), reading(1, [40, 3], [62, 80]))).toEqual([]);
    expect(detectEarlyResets(reading(0, [null, null], [62, null]), reading(1, [null, null], [0, 80]))).toEqual([]);
    expect(detectEarlyResets(null, reading(1, [0, 3], [0, 80]))).toEqual([]);
    // Out of order readings prove nothing.
    expect(detectEarlyResets(reading(1, [40, 3], [62, 80]), reading(0, [0, 3], [0, 80]))).toEqual([]);
  });

  it('keeps a record for a day and words it for the push', () => {
    const record = { engine: 'codex' as const, account_id: 2, detected_at: at(0.5), observed_at: at(0.5), resets: detectEarlyResets(reading(0, [40, 3], [62, 80]), reading(0.5, [0, 5.5], [0, 168.5])) };
    expect(parseEarlyReset(JSON.stringify(record), t0 + H)).toEqual(record);
    expect(parseEarlyReset(JSON.stringify(record), t0 + 0.5 * H + EARLY_RESET_SHOW_MS + 1)).toBeNull();
    expect(parseEarlyReset('{', t0)).toBeNull();
    expect(earlyResetSummary('Work', 'codex', record)).toBe(
      'Work (Codex): the 5-hour limit is back at 0 % (was 40 %), 3 h before its scheduled reset; the weekly limit is back at 0 % (was 62 %), 3 d 8 h before its scheduled reset.',
    );
    const key = earlyResetSourceKey({ accountId: 2, detectedAt: Date.parse(record.detected_at) });
    expect(parseEarlyResetSourceKey(key)).toEqual({ accountId: 2, detectedAt: Date.parse(record.detected_at) });
  });
});

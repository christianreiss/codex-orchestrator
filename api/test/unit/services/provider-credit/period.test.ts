import { describe, expect, it } from 'vitest';
import { billingPeriod } from '../../../../src/services/provider-credit/period.js';

describe('billingPeriod', () => {
  const at = (iso: string, day: number) => billingPeriod(new Date(iso), day);

  it('uses the calendar month for cycle day 1', () => {
    expect(at('2026-12-04T06:00:00Z', 1)).toEqual({ start: '2026-12-01T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z' });
    expect(at('2026-12-01T00:00:00Z', 1).start).toBe('2026-12-01T00:00:00.000Z');
  });

  it('starts in the previous month before the cycle day and crosses the year', () => {
    expect(at('2026-12-04T06:00:00Z', 15)).toEqual({ start: '2026-11-15T00:00:00.000Z', end: '2026-12-15T00:00:00.000Z' });
    expect(at('2027-01-10T00:00:00Z', 20)).toEqual({ start: '2026-12-20T00:00:00.000Z', end: '2027-01-20T00:00:00.000Z' });
  });

  it('clamps a cycle day past the month end', () => {
    expect(at('2026-02-28T12:00:00Z', 31)).toEqual({ start: '2026-02-28T00:00:00.000Z', end: '2026-03-31T00:00:00.000Z' });
    expect(at('2026-02-27T12:00:00Z', 31)).toEqual({ start: '2026-01-31T00:00:00.000Z', end: '2026-02-28T00:00:00.000Z' });
    expect(at('2028-02-29T01:00:00Z', 30)).toEqual({ start: '2028-02-29T00:00:00.000Z', end: '2028-03-30T00:00:00.000Z' });
    expect(at('2026-04-30T00:00:00Z', 31)).toEqual({ start: '2026-04-30T00:00:00.000Z', end: '2026-05-31T00:00:00.000Z' });
  });
});

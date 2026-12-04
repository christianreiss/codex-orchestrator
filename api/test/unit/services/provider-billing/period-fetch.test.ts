import { describe, expect, it } from 'vitest';
import { billingPeriod } from '../../../../src/services/provider-billing/period.js';
import {
  BillingFetchError,
  fetchOrgSpend,
  type BillingHttp,
} from '../../../../src/services/provider-billing/fetch.js';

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

function scripted(pages: Array<{ status: number; json: unknown }>) {
  const calls: Array<{ url: URL; headers: Record<string, string> }> = [];
  const http: BillingHttp = async (url, headers) => {
    calls.push({ url: new URL(url), headers });
    const next = pages.shift();
    if (!next) throw new Error('unexpected request');
    return next;
  };
  return { http, calls };
}

const PERIOD = { start: '2026-12-01T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z' };
const NOW = new Date('2026-12-04T06:30:00Z');
const day = (iso: string) => Date.parse(iso) / 1000;

describe('fetchOrgSpend (OpenAI)', () => {
  it('sums USD amounts across buckets and pages', async () => {
    const { http, calls } = scripted([
      {
        status: 200,
        json: {
          object: 'page',
          data: [
            { object: 'bucket', start_time: day('2026-12-01T00:00:00Z'), end_time: day('2026-12-02T00:00:00Z'), results: [{ amount: { value: 1.25, currency: 'usd' } }, { amount: { value: '0.5', currency: 'usd' } }] },
            { object: 'bucket', start_time: day('2026-12-02T00:00:00Z'), end_time: day('2026-12-03T00:00:00Z'), results: [] },
          ],
          has_more: true,
          next_page: 'page_2',
        },
      },
      {
        status: 200,
        json: { object: 'page', data: [{ start_time: day('2026-12-03T00:00:00Z'), results: [{ amount: { value: 10.000001, currency: 'usd' } }] }], has_more: false, next_page: null },
      },
    ]);
    const spend = await fetchOrgSpend('openai', 'sk-admin-test', PERIOD, { http, now: NOW });
    expect(spend).toEqual({
      spentMicros: 11_750_001,
      daily: [
        { date: '2026-12-01', micros: 1_750_000 },
        { date: '2026-12-02', micros: 0 },
        { date: '2026-12-03', micros: 10_000_001 },
      ],
    });
    expect(calls[0]!.url.origin + calls[0]!.url.pathname).toBe('https://api.openai.com/v1/organization/costs');
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toEqual({
      start_time: String(day('2026-12-01T00:00:00Z')),
      end_time: String(NOW.getTime() / 1000),
      bucket_width: '1d',
      limit: '31',
    });
    expect(calls[0]!.headers).toEqual({ authorization: 'Bearer sk-admin-test' });
    expect(calls[1]!.url.searchParams.get('page')).toBe('page_2');
  });

  it('maps refusals and unreadable answers to a fixed reason', async () => {
    for (const [status, reason] of [[401, 'unauthorized'], [403, 'forbidden'], [429, 'rate_limited'], [400, 'bad_request'], [503, 'upstream_error']] as const) {
      const { http } = scripted([{ status, json: null }]);
      await expect(fetchOrgSpend('openai', 'k', PERIOD, { http, now: NOW })).rejects.toMatchObject({ reason, status });
    }
    const { http } = scripted([{ status: 200, json: { data: [{ start_time: 1, results: [{ amount: { value: 'abc' } }] }] } }]);
    await expect(fetchOrgSpend('openai', 'k', PERIOD, { http, now: NOW })).rejects.toBeInstanceOf(BillingFetchError);
  });
});

describe('fetchOrgSpend (Anthropic)', () => {
  it('reads cents with six decimals per day and sends the analytics headers', async () => {
    const { http, calls } = scripted([
      {
        status: 200,
        json: {
          data: [
            { starting_at: '2026-12-01T00:00:00Z', ending_at: '2026-12-02T00:00:00Z', group: {}, cost: { currency: 'USD', amount: '41280.000000', list_amount: '51600.000000', requests: 3 } },
            { starting_at: '2026-12-02T00:00:00Z', ending_at: '2026-12-03T00:00:00Z', group: {}, cost: { currency: 'USD', amount: '0.500000' } },
          ],
          has_more: false,
          next_page: null,
        },
      },
    ]);
    const spend = await fetchOrgSpend('anthropic', 'sk-ant-admin01-x', PERIOD, { http, now: NOW });
    expect(spend).toEqual({
      spentMicros: 412_805_000,
      daily: [
        { date: '2026-12-01', micros: 412_800_000 },
        { date: '2026-12-02', micros: 5_000 },
      ],
    });
    expect(calls[0]!.url.origin + calls[0]!.url.pathname).toBe('https://api.anthropic.com/v1/organizations/analytics/cost');
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toEqual({
      starting_at: '2026-12-01T00:00:00Z',
      ending_at: '2026-12-04T06:30:00Z',
      time_bucket_width: '1d',
      order_by: 'time',
      order: 'asc',
      limit: '1000',
    });
    expect(calls[0]!.headers).toEqual({
      'x-api-key': 'sk-ant-admin01-x',
      'anthropic-version': '2026-10-21',
      'anthropic-beta': 'analytics-usage-cost-2026-08-24',
    });
  });

  it('asks nothing for a period that has not started', async () => {
    const { http, calls } = scripted([]);
    expect(await fetchOrgSpend('anthropic', 'k', { start: '2027-01-01T00:00:00.000Z', end: '2027-02-01T00:00:00.000Z' }, { http, now: NOW })).toEqual({ spentMicros: 0, daily: [] });
    expect(calls).toHaveLength(0);
  });
});

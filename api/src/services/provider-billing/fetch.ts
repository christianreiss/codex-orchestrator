/**
 * Read an organisation's spend in one billing period through the provider's
 * Admin API. The base URLs are fixed (no admin-chosen URL, so no SSRF path).
 *
 * - OpenAI `GET /v1/organization/costs` with an `sk-admin-…` key: daily
 *   buckets, `results[].amount.value` in USD. The reference does not say
 *   whether the amount is before or after credits.
 * - Anthropic `GET /v1/organizations/analytics/cost` (beta
 *   `analytics-usage-cost-2026-08-24`) with an `sk-ant-admin…` key: one row per
 *   day with `cost.amount`, a decimal string in cents, after discounts and
 *   before credits.
 *
 * Both report the whole organisation, not only this orchestrator's traffic.
 * A failure is a fixed reason; the provider's body is never kept, logged or
 * returned.
 */
import { request } from 'undici';
import type { BillingPeriod } from './period.js';
import { isoOffsetSeconds } from '../../util/timestamp.js';

export type BillingProvider = 'openai' | 'anthropic';
export const BILLING_PROVIDERS: readonly BillingProvider[] = ['openai', 'anthropic'];

export const BILLING_BASE_URL: Record<BillingProvider, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
};
export const ANTHROPIC_ANALYTICS_VERSION = '2026-10-21';
export const ANTHROPIC_ANALYTICS_BETA = 'analytics-usage-cost-2026-08-24';

export type BillingErrorReason =
  | 'unauthorized'
  | 'forbidden'
  | 'rate_limited'
  | 'upstream_error'
  | 'bad_request'
  | 'timeout'
  | 'unreachable'
  | 'bad_response';

export class BillingFetchError extends Error {
  constructor(
    readonly reason: BillingErrorReason,
    readonly status: number | null = null,
  ) {
    super(`provider billing read failed: ${reason}${status ? ` (HTTP ${status})` : ''}`);
    this.name = 'BillingFetchError';
  }
}

export interface DailySpend {
  /** UTC day, YYYY-MM-DD. */
  date: string;
  micros: number;
}

export interface OrgSpend {
  spentMicros: number;
  daily: DailySpend[];
}

/** A JSON GET. Injected in tests; the default goes through undici. */
export type BillingHttp = (url: string, headers: Record<string, string>) => Promise<{ status: number; json: unknown }>;

export const BILLING_TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
/** One cycle is at most 31 days; this only stops a provider that never ends its pages. */
const MAX_PAGES = 40;

export const defaultBillingHttp: BillingHttp = async (url, headers) => {
  let response;
  try {
    response = await request(url, {
      method: 'GET',
      headers: { accept: 'application/json', ...headers },
      headersTimeout: BILLING_TIMEOUT_MS,
      bodyTimeout: BILLING_TIMEOUT_MS,
      signal: AbortSignal.timeout(BILLING_TIMEOUT_MS),
    });
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    const name = (err as { name?: unknown } | null)?.name;
    const timeout =
      name === 'TimeoutError' ||
      code === 'UND_ERR_CONNECT_TIMEOUT' ||
      code === 'UND_ERR_HEADERS_TIMEOUT' ||
      code === 'ETIMEDOUT';
    throw new BillingFetchError(timeout ? 'timeout' : 'unreachable');
  }
  const status = response.statusCode;
  if (status < 200 || status >= 300) {
    await response.body.dump().catch(() => undefined);
    return { status, json: null };
  }
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of response.body) {
      const bytes = Buffer.from(chunk as Uint8Array);
      size += bytes.length;
      if (size > MAX_BODY_BYTES) throw new BillingFetchError('bad_response', status);
      chunks.push(bytes);
    }
  } catch (err) {
    response.body.destroy();
    if (err instanceof BillingFetchError) throw err;
    throw new BillingFetchError('timeout', status);
  }
  try {
    return { status, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown };
  } catch {
    throw new BillingFetchError('bad_response', status);
  }
};

function reasonForStatus(status: number): BillingErrorReason {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 429) return 'rate_limited';
  if (status >= 400 && status < 500) return 'bad_request';
  return 'upstream_error';
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function finiteNumber(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** Sum per UTC day; days come back sorted. */
function addDaily(days: Map<string, number>, at: unknown, micros: number): void {
  const ms = typeof at === 'number' ? at * 1000 : typeof at === 'string' ? Date.parse(at) : NaN;
  if (!Number.isFinite(ms)) throw new BillingFetchError('bad_response');
  const date = new Date(ms).toISOString().slice(0, 10);
  days.set(date, (days.get(date) ?? 0) + micros);
}

function result(days: Map<string, number>): OrgSpend {
  const daily = [...days.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, micros]) => ({ date, micros: Math.max(0, Math.round(micros)) }));
  return { spentMicros: daily.reduce((sum, day) => sum + day.micros, 0), daily };
}

/** One page of `/organization/costs`: buckets with `results[].amount.value` (USD). */
export function parseOpenAiCostsPage(json: unknown, days: Map<string, number>): string | null {
  const page = record(json);
  if (!page || !Array.isArray(page.data)) throw new BillingFetchError('bad_response');
  for (const raw of page.data) {
    const bucket = record(raw);
    if (!bucket || !Array.isArray(bucket.results)) throw new BillingFetchError('bad_response');
    let micros = 0;
    for (const entry of bucket.results) {
      const amount = record(record(entry)?.amount);
      const value = finiteNumber(amount?.value);
      if (value === null) throw new BillingFetchError('bad_response');
      const currency = typeof amount?.currency === 'string' ? amount.currency.toLowerCase() : 'usd';
      if (currency !== 'usd') throw new BillingFetchError('bad_response');
      micros += value * 1_000_000;
    }
    addDaily(days, bucket.start_time, micros);
  }
  return page.has_more === true && typeof page.next_page === 'string' && page.next_page ? page.next_page : null;
}

/** One page of `/organizations/analytics/cost`: rows with `cost.amount` in cents. */
export function parseAnthropicCostPage(json: unknown, days: Map<string, number>): string | null {
  const page = record(json);
  if (!page || !Array.isArray(page.data)) throw new BillingFetchError('bad_response');
  for (const raw of page.data) {
    const row = record(raw);
    const cost = record(row?.cost);
    const cents = finiteNumber(cost?.amount);
    if (!row || cents === null) throw new BillingFetchError('bad_response');
    if (typeof cost?.currency === 'string' && cost.currency.toUpperCase() !== 'USD') throw new BillingFetchError('bad_response');
    // Cents with six decimals: 1 cent = 10 000 micro-dollars.
    addDaily(days, row.starting_at, cents * 10_000);
  }
  return page.has_more === true && typeof page.next_page === 'string' && page.next_page ? page.next_page : null;
}

function pageUrl(provider: BillingProvider, period: BillingPeriod, now: Date, page: string | null): string {
  const end = Math.min(Date.parse(period.end), now.getTime());
  if (provider === 'openai') {
    const params = new URLSearchParams({
      start_time: String(Math.floor(Date.parse(period.start) / 1000)),
      end_time: String(Math.ceil(end / 1000)),
      bucket_width: '1d',
      limit: '31',
    });
    if (page) params.set('page', page);
    return `${BILLING_BASE_URL.openai}/organization/costs?${params}`;
  }
  const params = new URLSearchParams({
    starting_at: isoOffsetSeconds(0, new Date(period.start)),
    ending_at: isoOffsetSeconds(0, new Date(end)),
    time_bucket_width: '1d',
    order_by: 'time',
    order: 'asc',
    limit: '1000',
  });
  if (page) params.set('page', page);
  return `${BILLING_BASE_URL.anthropic}/organizations/analytics/cost?${params}`;
}

function authHeaders(provider: BillingProvider, key: string): Record<string, string> {
  return provider === 'openai'
    ? { authorization: `Bearer ${key}` }
    : { 'x-api-key': key, 'anthropic-version': ANTHROPIC_ANALYTICS_VERSION, 'anthropic-beta': ANTHROPIC_ANALYTICS_BETA };
}

/** The organisation's spend from the period start until now (or the period end). */
export async function fetchOrgSpend(
  provider: BillingProvider,
  key: string,
  period: BillingPeriod,
  options: { now?: Date; http?: BillingHttp } = {},
): Promise<OrgSpend> {
  const now = options.now ?? new Date();
  const http = options.http ?? defaultBillingHttp;
  const days = new Map<string, number>();
  if (Date.parse(period.start) >= now.getTime()) return result(days);
  const parse = provider === 'openai' ? parseOpenAiCostsPage : parseAnthropicCostPage;
  let page: string | null = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const { status, json } = await http(pageUrl(provider, period, now, page), authHeaders(provider, key));
    if (status < 200 || status >= 300) throw new BillingFetchError(reasonForStatus(status), status);
    page = parse(json, days);
    if (!page) return result(days);
  }
  throw new BillingFetchError('bad_response');
}

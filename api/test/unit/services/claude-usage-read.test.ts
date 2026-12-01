import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLAUDE_USAGE_READ_MAX_RETRY_MS,
  CLAUDE_USAGE_URL,
  claudeUsageReadDueAt,
  claudeUsageWindow,
  fetchClaudeUsage,
  parseClaudeUsageReadState,
  setClaudeUsageFetch,
  type ClaudeUsageReadRow,
  type ClaudeUsageReadState,
} from '../../../src/services/claude-usage-read.js';
import { RESET_READ_GRACE_MS } from '../../../src/services/account-selection.js';

const NOW = Date.parse('2026-11-29T12:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const row = (patch: Partial<ClaudeUsageReadRow> = {}): ClaudeUsageReadRow => ({
  id: 7,
  fiveHourUsedPercent: 58,
  fiveHourResetsAt: iso(NOW - 3 * 3_600_000),
  sevenDayUsedPercent: 40,
  sevenDayResetsAt: iso(NOW + 3 * 86_400_000),
  ...patch,
});
const state = (patch: Partial<ClaudeUsageReadState>): ClaudeUsageReadState => ({
  attempted_at: iso(NOW - 60_000),
  outcome: 'unavailable',
  reason: null,
  row_id: 7,
  payload_id: 11,
  failures: 1,
  next_at: iso(NOW + 300_000),
  ...patch,
});

describe('Claude server read: when it is due', () => {
  it('is due at the earliest reset of a window with a figure, plus the grace', () => {
    expect(claudeUsageReadDueAt({ row: row(), payloadId: 11, state: null })).toBe(NOW - 3 * 3_600_000 + RESET_READ_GRACE_MS);
    // A running window is a deadline too: the read is armed for its reset.
    const ahead = row({ fiveHourUsedPercent: null });
    expect(claudeUsageReadDueAt({ row: ahead, payloadId: 11, state: null })).toBe(NOW + 3 * 86_400_000 + RESET_READ_GRACE_MS);
  });

  it('never reads an account without a reading or without a known reset', () => {
    expect(claudeUsageReadDueAt({ row: null, payloadId: 11, state: null })).toBeNull();
    expect(
      claudeUsageReadDueAt({ row: row({ fiveHourResetsAt: null, sevenDayResetsAt: null }), payloadId: 11, state: null }),
    ).toBeNull();
  });

  it('waits for the backoff of a failed read of the same reading', () => {
    expect(claudeUsageReadDueAt({ row: row(), payloadId: 11, state: state({}) })).toBe(NOW + 300_000);
    // A newer reading (another row) makes the old record irrelevant.
    expect(claudeUsageReadDueAt({ row: row({ id: 8 }), payloadId: 11, state: state({}) })).toBe(
      NOW - 3 * 3_600_000 + RESET_READ_GRACE_MS,
    );
  });

  it('does not ask again on the same login after an expired token, a refusal or no login', () => {
    for (const outcome of ['access_expired', 'rejected', 'no_credentials'] as const) {
      expect(claudeUsageReadDueAt({ row: row(), payloadId: 11, state: state({ outcome }) })).toBeNull();
      // A new login (another canonical head) lifts it at once.
      expect(claudeUsageReadDueAt({ row: row(), payloadId: 12, state: state({ outcome }) })).toBe(
        NOW - 3 * 3_600_000 + RESET_READ_GRACE_MS,
      );
    }
  });

  it('reads an unreadable record as no record', () => {
    expect(parseClaudeUsageReadState('{')).toBeNull();
    expect(parseClaudeUsageReadState(null)).toBeNull();
    expect(CLAUDE_USAGE_READ_MAX_RETRY_MS).toBe(6 * 3_600_000);
  });
});

describe('Claude server read: the usage answer', () => {
  afterEach(() => setClaudeUsageFetch(null));

  it('takes utilization as 0-100 and a missing figure as no reading, never 0 %', () => {
    expect(claudeUsageWindow({ utilization: 37.5, resets_at: '2026-11-29T15:00:00Z' })).toEqual({
      used_percent: 37.5,
      resets_at: '2026-11-29T15:00:00Z',
    });
    // A window that has not started yet: 0 % with no reset.
    expect(claudeUsageWindow({ utilization: 0, resets_at: null })).toEqual({ used_percent: 0, resets_at: null });
    expect(claudeUsageWindow(null)).toBeNull();
    expect(claudeUsageWindow({ utilization: null, resets_at: null })).toBeNull();
    expect(claudeUsageWindow({ utilization: '12', resets_at: null })).toBeNull();
    expect(claudeUsageWindow({ utilization: 12, resets_at: 1764428400 })).toBeNull();
  });

  it('sends the read-only GET Claude Code makes, with the OAuth beta header', async () => {
    const request = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ five_hour: { utilization: 3, resets_at: null }, seven_day: null })),
    );
    setClaudeUsageFetch(request);
    await expect(fetchClaudeUsage('sk-ant-oat01-fixture', '2.1.333')).resolves.toEqual({
      status: 'ok',
      fiveHour: { utilization: 3, resets_at: null },
      sevenDay: null,
      cedarEmber: undefined,
    });
    const [url, init] = request.mock.calls[0]!;
    // The banked-reset block comes only with the query and a Claude Code User-Agent.
    expect(url).toBe(`${CLAUDE_USAGE_URL}?cedar_ember=1&skip_spend=1`);
    expect((init?.headers as Record<string, string>)['User-Agent']).toBe('claude-cli/2.1.333 (external, cli)');
    expect(init?.method).toBe('GET');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer sk-ant-oat01-fixture');
    expect((init?.headers as Record<string, string>)['anthropic-beta']).toBe('oauth-2025-04-20');
  });

  it('tells a refusal from an outage and honours Retry-After on 429', async () => {
    setClaudeUsageFetch(async () => new Response('{}', { status: 401 }));
    await expect(fetchClaudeUsage('sk-ant-oat01-x')).resolves.toEqual({ status: 'rejected', reason: 'http_401' });
    setClaudeUsageFetch(async () => new Response('{}', { status: 429, headers: { 'retry-after': '120' } }));
    await expect(fetchClaudeUsage('sk-ant-oat01-x')).resolves.toEqual({
      status: 'unavailable',
      reason: 'http_429',
      retryAfterMs: 120_000,
    });
    setClaudeUsageFetch(async () => new Response('{}', { status: 503 }));
    await expect(fetchClaudeUsage('sk-ant-oat01-x')).resolves.toEqual({ status: 'unavailable', reason: 'http_503' });
    setClaudeUsageFetch(async () => new Response(JSON.stringify({ something: 'else' })));
    await expect(fetchClaudeUsage('sk-ant-oat01-x')).resolves.toEqual({ status: 'unavailable', reason: 'usage_shape' });
    setClaudeUsageFetch(async () => {
      throw new TypeError('fetch failed');
    });
    await expect(fetchClaudeUsage('sk-ant-oat01-x')).resolves.toEqual({ status: 'unavailable', reason: 'network' });
  });

  it('never calls out from a test run without an injected transport', async () => {
    await expect(fetchClaudeUsage('sk-ant-oat01-x')).resolves.toEqual({ status: 'unavailable', reason: 'transport_disabled' });
  });
});

import { describe, expect, it } from 'vitest';
import {
  advicePool,
  DEFAULT_QUOTA_ADVICE,
  parseQuotaAdvice,
  quotaAdviceSnapshot,
  readQuotaAdvice,
} from '../../../src/services/quota-advice.js';
import { SettingsService } from '../../../src/services/settings.js';
import { createDbFake } from '../../helpers/db-fake.js';

describe('quota advice settings', () => {
  it('defaults, validates, persists and disables corrupt settings', async () => {
    const settings = new SettingsService(createDbFake() as never);
    expect(await readQuotaAdvice(settings)).toEqual(DEFAULT_QUOTA_ADVICE);
    const configured = parseQuotaAdvice({ ...DEFAULT_QUOTA_ADVICE, mode: 'hint', max_age_minutes: 15 });
    await settings.set('quota_advice', JSON.stringify(configured));
    expect(await readQuotaAdvice(settings)).toEqual(configured);
    await settings.set('quota_advice', '{broken');
    expect((await readQuotaAdvice(settings)).mode).toBe('off');
  });
  it.each([
    null,
    [],
    { mode: 'auto' },
    { mode: ['ask'] },
    { remember_day: 'true' },
    { high_usage_percent: 0 },
    { high_usage_percent: 101 },
    { projected_usage_percent: 99 },
    { min_pressure_gap: -1 },
    { max_age_minutes: 121 },
    { max_age_minutes: 1.5 },
    { max_age_minutes: '30' },
    { surprise: true },
  ])('rejects invalid settings %j', (value) => {
    expect(() => parseQuotaAdvice(value)).toThrow();
  });
});
describe('comparison boundary', () => {
  it('selects the active lane, preserves zero and never exposes credentials', () => {
    const codex = {
      status: 'ok',
      active_quota_lane: 'spark',
      fetched_at: '2026-09-14T12:00:00Z',
      auth: { token: 'do-not-return' },
      primary_used_percent: 99,
      spark_window: {
        primary_window: { used_percent: 0, limit_seconds: 18000, reset_at: '2026-09-14T13:00:00Z' },
      },
    };
    const result = quotaAdviceSnapshot(DEFAULT_QUOTA_ADVICE, ['codex', 'claude'], {
      codex,
      claude: { five_hour_used_percent: 95, seven_day_used_percent: null },
    });
    expect(result.codex.windows).toEqual([
      { used_percent: 0, limit_seconds: 18000, reset_at: '2026-09-14T13:00:00Z' },
      { used_percent: null, limit_seconds: null, reset_at: null },
    ]);
    expect(result.claude.windows[1]?.used_percent).toBeNull();
    expect(JSON.stringify(result)).not.toContain('do-not-return');
  });
  it('normal weekly-only lane uses its actual duration and host membership', () => {
    const result = quotaAdviceSnapshot(
      DEFAULT_QUOTA_ADVICE,
      ['codex'],
      {
        codex: { status: 'ok', primary_used_percent: 40, primary_limit_seconds: 604800, rate_allowed: false },
        claude: { status: 'unavailable' },
      },
    );
    expect(result.codex.windows[0]).toMatchObject({ used_percent: 40, limit_seconds: 604800 });
    expect(result.codex.limit_reached).toBe(true);
    expect(result.claude.available).toBe(false);
    expect(result.claude.status).toBe('unavailable');
  });

  it('compares the observed Grok billing period with each measured Kimi window', () => {
    const reset = '2026-03-01T00:00:00Z';
    const result = quotaAdviceSnapshot(DEFAULT_QUOTA_ADVICE, ['grok', 'kimi'], {
      grok: {
        status: 'ok', fetched_at: '2026-02-20T00:00:00Z', period: 'monthly', used_percent: 91.5,
        starts_at: '2026-02-01T00:00:00Z', resets_at: reset, auth: 'private-test-field',
      },
      kimi: {
        status: 'ok', windows: [
          { kind: 'five_hour', used_percent: 0, resets_at: reset },
          { kind: 'weekly', used_percent: 24.3, resets_at: reset },
          { kind: 'month_total', used_percent: 65.8, resets_at: null },
          { kind: 'month_code', used_percent: 90, resets_at: reset },
        ],
      },
    });
    expect(result.grok.windows).toEqual([{ used_percent: 92, limit_seconds: 28 * 86400, reset_at: reset }]);
    expect(result.kimi.windows).toEqual([
      { used_percent: 0, limit_seconds: 18000, reset_at: reset },
      { used_percent: 24, limit_seconds: 604800, reset_at: reset },
      { used_percent: 66, limit_seconds: null, reset_at: null },
      { used_percent: 90, limit_seconds: null, reset_at: reset },
    ]);
    expect(result.codex.available).toBe(false);
    expect(result.claude.available).toBe(false);
    expect(JSON.stringify(result)).not.toContain('private-test-field');
  });

  it('preserves stale or unknown evidence, including absent monthly durations', () => {
    const result = quotaAdviceSnapshot(DEFAULT_QUOTA_ADVICE, ['grok'], {
      grok: { status: 'ok', stale: true, used_percent: null, period: 'monthly' },
      kimi: { status: 'ok', stale: true, windows: [] },
    });
    expect(result.grok).toMatchObject({
      available: true, status: 'stale', windows: [{ used_percent: null, limit_seconds: null, reset_at: null }],
    });
    expect(result.kimi).toMatchObject({ available: false, status: 'stale', windows: [] });
  });

  it('carries an engine pool only when given, with usable derived from state and verification', () => {
    const pool = advicePool({
      bound_account_id: 1,
      launch_account_id: 8,
      headroom: true,
      accounts: [
        { id: 1, label: 'a@example.com', state: 'enabled', verified: true, score: 87, short_used_percent: 12, weekly_used_percent: 87 },
        { id: 8, label: 'b@example.com', state: 'enabled', verified: true, score: null, short_used_percent: null, weekly_used_percent: null },
        { id: 9, label: 'c@example.com', state: 'paused', verified: true, score: 5, short_used_percent: 5, weekly_used_percent: 1 },
      ],
    });
    const result = quotaAdviceSnapshot(DEFAULT_QUOTA_ADVICE, ['codex', 'claude'], { codex: { status: 'ok' }, claude: { status: 'ok' } }, { claude: pool });
    expect(result.claude.pool).toEqual({
      bound_account_id: 1,
      launch_account_id: 8,
      headroom: true,
      accounts: [
        { id: 1, label: 'a@example.com', usable: true, score: 87, short_used_percent: 12, weekly_used_percent: 87 },
        { id: 8, label: 'b@example.com', usable: true, score: null, short_used_percent: null, weekly_used_percent: null },
        { id: 9, label: 'c@example.com', usable: false, score: 5, short_used_percent: 5, weekly_used_percent: 1 },
      ],
    });
    expect('pool' in result.codex).toBe(false);
  });
});

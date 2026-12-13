import { describe, expect, it } from 'vitest';
import {
  ChatGptUsageService,
  normalizeChatGptUsageSnapshot,
  parseChatGptUsageJson,
} from '../../../src/services/chatgpt-usage.js';
import { createDbFake } from '../../helpers/db-fake.js';
import type { RunnerValidationService } from '../../../src/services/runner-validation.js';
import { providerAccounts } from '../../../src/db/schema.js';
import { quotaSnapshot } from '../../../src/services/quota-observation.js';

describe('ChatGPT usage compatibility shape', () => {
  it('normalizes flat snapshot rows into nested quota windows', () => {
    const snapshot = normalizeChatGptUsageSnapshot({
      id: 1,
      accountId: null,
      hostId: 12,
      status: 'ok',
      planType: 'pro',
      rateAllowed: 1,
      rateLimitReached: 0,
      primaryUsedPercent: 2,
      primaryLimitSeconds: 18000,
      primaryResetAfterSeconds: 1200,
      primaryResetAt: '2026-05-20T10:00:00Z',
      secondaryUsedPercent: 3,
      secondaryLimitSeconds: 604800,
      secondaryResetAfterSeconds: 86400,
      secondaryResetAt: '2026-05-21T10:00:00Z',
      sparkLimitName: 'spark',
      sparkMeteredFeature: 'spark',
      sparkRateAllowed: 1,
      sparkRateLimitReached: 0,
      sparkPrimaryUsedPercent: 0,
      sparkPrimaryLimitSeconds: 18000,
      sparkPrimaryResetAfterSeconds: 1200,
      sparkPrimaryResetAt: '2026-05-20T10:00:00Z',
      sparkSecondaryUsedPercent: 1,
      sparkSecondaryLimitSeconds: 604800,
      sparkSecondaryResetAfterSeconds: 86400,
      sparkSecondaryResetAt: '2026-05-21T10:00:00Z',
      error: null,
      fetchedAt: '2026-05-20T09:00:00Z',
      nextEligibleAt: '2026-05-20T09:05:00Z',
      createdAt: '2026-05-20T09:00:00Z',
    });

    expect(snapshot.primary_used_percent).toBe(2);
    expect(snapshot.rate_allowed).toBe(true);
    expect(snapshot.rate_limit_reached).toBe(false);
    expect(snapshot.primary_window).toMatchObject({ used_percent: 2, resets_at: '2026-05-20T10:00:00Z' });
    expect(snapshot.normal_window).toMatchObject({
      primary_window: { used_percent: 2 },
      secondary_window: { used_percent: 3 },
    });
    expect(snapshot.spark_window).toMatchObject({
      primary_window: { used_percent: 0 },
      secondary_window: { used_percent: 1 },
    });
  });

  it('preserves Unix-second resets from the live wham payload in every window', () => {
    const window = { used_percent: 18, limit_window_seconds: 604800, reset_after_seconds: 587135, reset_at: 1793083284 };
    const parsed = parseChatGptUsageJson({
      rate_limit: { primary_window: window, secondary_window: window },
      additional_rate_limits: [{ limit_name: 'Spark', metered_feature: 'bengalfox', rate_limit: { primary_window: window, secondary_window: window } }],
    });
    expect(parsed).toMatchObject({
      primaryResetAt: '2026-10-27T06:41:24.000Z',
      secondaryResetAt: '2026-10-27T06:41:24.000Z',
      sparkPrimaryResetAt: '2026-10-27T06:41:24.000Z',
      sparkSecondaryResetAt: '2026-10-27T06:41:24.000Z',
    });
  });

  it.each([null, undefined, false, {}, -1, 0, Infinity, NaN, 1e20])('keeps an invalid numeric reset unknown: %j', (reset) => {
    expect(parseChatGptUsageJson({ rate_limit: { primary_window: { used_percent: 0, reset_at: reset } } }))
      .toMatchObject({ primaryUsedPercent: 0, primaryResetAt: null });
  });

  it('parses ChatGPT wham usage payloads including the Spark lane', () => {
    const parsed = parseChatGptUsageJson({
      plan_type: 'pro',
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: {
          used_percent: 4,
          limit_window_seconds: 18000,
          reset_after_seconds: 900,
          reset_at: '2026-05-20T12:00:00Z',
        },
        secondary_window: {
          used_percent: 7,
          limit_window_seconds: 604800,
          reset_after_seconds: 86400,
          reset_at: '2026-05-21T12:00:00Z',
        },
      },
      additional_rate_limits: [
        {
          limit_name: 'Spark',
          metered_feature: 'bengalfox',
          rate_limit: {
            allowed: true,
            limit_reached: false,
            primary_window: { used_percent: 1, limit_window_seconds: 18000 },
            secondary_window: { used_percent: 2, limit_window_seconds: 604800 },
          },
        },
      ],
    });

    expect(parsed).toMatchObject({
      planType: 'pro',
      rateAllowed: 1,
      rateLimitReached: 0,
      primaryUsedPercent: 4,
      secondaryUsedPercent: 7,
      sparkLimitName: 'Spark',
      sparkPrimaryUsedPercent: 1,
      sparkSecondaryUsedPercent: 2,
    });
  });
});

describe('ChatGptUsageService.fetchAndStore', () => {
  function fakeValidation(): RunnerValidationService {
    return {
      resolveCanonicalPayload: async () => ({}) as never,
      canonicalAuthFromPayload: () => ({ tokens: { access_token: 'tok', account_id: 'acct' } }),
    } as unknown as RunnerValidationService;
  }

  it('stores numeric provider resets and exposes ISO timestamps through quota_get windows', async () => {
    const db = createDbFake();
    db.tables.set(providerAccounts, [{ id: 2, engine: 'codex', state: 'enabled', label: 'ChatGPT' }]);
    const service = new ChatGptUsageService(db as never, undefined, {
      accountId: 2,
      runnerValidation: fakeValidation(),
      fetchImpl: (async () => new Response(JSON.stringify({ rate_limit: {
        primary_window: { used_percent: 18, limit_window_seconds: 604800, reset_at: 1793083284 },
        secondary_window: { used_percent: 0, limit_window_seconds: 18000, reset_at: 1792482084 },
      } }))) as typeof fetch,
    });
    const result = await service.refresh();
    expect(result.snapshot).toMatchObject({
      primary_reset_at: '2026-10-27T06:41:24.000Z',
      primary_window: { resets_at: '2026-10-27T06:41:24.000Z' },
    });
    const snapshot = await quotaSnapshot(db as never, 2, 'codex');
    expect(snapshot?.long).toMatchObject({ used_percent: 18, resets_at: '2026-10-27T06:41:24.000Z' });
    expect(snapshot?.short).toMatchObject({ used_percent: 0, resets_at: '2026-10-20T07:41:24.000Z' });
  });

  // Regression: chatgpt.com returns 429 once an account is already at its
  // limit, but the body still carries the real rate_limit payload. Treating
  // any non-2xx status as a bare error discarded that payload and left the
  // dashboard showing "no data" right when the user was nearly out of quota.
  it('keeps the parsed rate_limit payload when the HTTP status is 429 but the body is usable', async () => {
    const db = createDbFake();
    const service = new ChatGptUsageService(db as never, undefined, {
      runnerValidation: fakeValidation(),
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            plan_type: 'pro',
            rate_limit: {
              allowed: false,
              limit_reached: true,
              primary_window: {
                used_percent: 96,
                limit_window_seconds: 18000,
                reset_after_seconds: 300,
                reset_at: '2026-08-19T13:00:00Z',
              },
              secondary_window: {
                used_percent: 41,
                limit_window_seconds: 604800,
                reset_after_seconds: 86000,
                reset_at: '2026-08-24T13:00:00Z',
              },
            },
          }),
          { status: 429 },
        )) as unknown as typeof fetch,
    });

    const result = await service.refresh();

    expect(result.status).toBe('rate_limited');
    expect(result.error).toBe('HTTP 429');
    expect(result.snapshot).toMatchObject({
      status: 'rate_limited',
      rate_limit_reached: true,
      primary_used_percent: 96,
      secondary_used_percent: 41,
    });
  });

  it('still falls back to a bare error when the non-2xx body has no usable rate_limit data', async () => {
    const db = createDbFake();
    const service = new ChatGptUsageService(db as never, undefined, {
      runnerValidation: fakeValidation(),
      fetchImpl: (async () =>
        new Response(JSON.stringify({ error: 'invalid_token' }), { status: 401 })) as unknown as typeof fetch,
    });

    const result = await service.refresh();

    expect(result.status).toBe('error');
    expect((result.snapshot as Record<string, unknown> | null)?.['status']).toBe('error');
    expect((result.snapshot as Record<string, unknown> | null)?.['primary_used_percent']).toBeFalsy();
    expect((result.snapshot as Record<string, unknown> | null)?.['secondary_used_percent']).toBeFalsy();
  });
});

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { getTestDb } from '../../helpers/test-db.js';
import { chatgptUsageSnapshots, logs, providerAccounts, versions } from '../../../src/db/schema.js';
import { earlyResetKey, readEarlyReset } from '../../../src/services/quota-reset-early.js';
import { quotaExhaustedKey } from '../../../src/services/quota-exhaustion.js';
import { SettingsService } from '../../../src/services/settings.js';
import { ChatGptUsageService, normalizeChatGptUsageSnapshot } from '../../../src/services/chatgpt-usage.js';
import type { RunnerValidationService } from '../../../src/services/runner-validation.js';

const handle = await getTestDb();
const accountIds: number[] = [];
const oldTime = '2020-01-01T00:00:00Z';
const validation = {
  resolveCanonicalPayload: async () => ({}),
  canonicalAuthFromPayload: () => ({ tokens: { access_token: 'test' } }),
} as unknown as RunnerValidationService;

describe.skipIf(!handle)('ChatGPT quota failure preservation against MySQL', () => {
  let accountId: number;
  beforeEach(async () => {
    const result = await handle!.db.insert(providerAccounts).values({
      engine: 'codex', label: 'ztest-quota-preservation', createdAt: oldTime, updatedAt: oldTime,
    });
    accountId = Number(result[0].insertId);
    accountIds.push(accountId);
  });
  afterAll(async () => {
    if (accountIds.length) {
      await handle!.db.delete(chatgptUsageSnapshots).where(inArray(chatgptUsageSnapshots.accountId, accountIds));
      await handle!.db.delete(providerAccounts).where(inArray(providerAccounts.id, accountIds));
    }
    if (accountIds.length) {
      await handle!.db.delete(versions).where(inArray(versions.name, accountIds.flatMap((id) => [earlyResetKey(id), quotaExhaustedKey(id)])));
      await handle!.db.delete(logs).where(eq(logs.action, 'provider_account.quota_reset_early'));
    }
    await handle!.pool.end();
  });

  it('notices a free reset between two polls, ends the cooldown and records it for a day', async () => {
    const now = Date.now();
    const sec = (ms: number) => Math.floor(ms / 1000);
    const answer = (short: number, shortReset: number, weekly: number, weeklyReset: number) =>
      new Response(JSON.stringify({ plan_type: 'plus', rate_limit: { allowed: true, limit_reached: false,
        primary_window: { used_percent: short, limit_window_seconds: 18000, reset_at: sec(shortReset) },
        secondary_window: { used_percent: weekly, limit_window_seconds: 604800, reset_at: sec(weeklyReset) } } }), { status: 200 });
    let next = answer(40, now + 3 * 3_600_000, 62, now + 3 * 86_400_000);
    const service = new ChatGptUsageService(handle!.db, undefined, { accountId, runnerValidation: validation, fetchImpl: vi.fn(async () => next) });
    await service.fetchLatest(true);
    expect(await readEarlyReset(handle!.db, accountId)).toBeNull();
    // The account hit its limit before; the refusal would hold it until the old weekly reset.
    const marker = { at: new Date(now).toISOString(), until: new Date(now + 3 * 86_400_000).toISOString(), window: 'long', source: 'provider_reset',
      short_resets_at: null, long_resets_at: new Date(now + 3 * 86_400_000).toISOString(), host_id: 1, session_id: 's' };
    await new SettingsService(handle!.db).set(quotaExhaustedKey(accountId), JSON.stringify(marker), { publish: false });
    // OpenAI's free reset: both windows back at zero, new windows from now.
    next = answer(0, now + 5 * 3_600_000, 0, now + 7 * 86_400_000);
    await new Promise((r) => setTimeout(r, 1100));
    await service.fetchLatest(true);
    const record = await readEarlyReset(handle!.db, accountId);
    expect(record).toMatchObject({ engine: 'codex', account_id: accountId });
    expect(record!.resets.map((r) => [r.window, r.before, r.after])).toEqual([['short', 40, 0], ['long', 62, 0]]);
    expect(await new SettingsService(handle!.db).getString(quotaExhaustedKey(accountId))).toBeNull();
    const audit = await handle!.db.select().from(logs).where(eq(logs.action, 'provider_account.quota_reset_early'));
    expect(audit.some((row) => JSON.parse(row.details ?? '{}').account_id === accountId)).toBe(true);
    // The next poll of the new window is no reset.
    next = answer(2, now + 5 * 3_600_000, 1, now + 7 * 86_400_000);
    await new Promise((r) => setTimeout(r, 1100));
    await service.fetchLatest(true);
    expect((await readEarlyReset(handle!.db, accountId))!.detected_at).toBe(record!.detected_at);
  });

  it.each(['ok', 'rate_limited'])('preserves %s quota and original age across forced failure, restart and cooldown', async (status) => {
    await handle!.db.insert(chatgptUsageSnapshots).values({
      accountId, status, primaryUsedPercent: 99, rateLimitReached: 1, rateAllowed: 0,
      fetchedAt: oldTime, nextEligibleAt: oldTime, createdAt: oldTime,
    });
    const fetchImpl = vi.fn(async () => { throw new Error('request timed out'); });
    const service = new ChatGptUsageService(handle!.db, undefined, { accountId, runnerValidation: validation, fetchImpl });
    const result = await service.fetchLatest(true);
    expect(result).toMatchObject({ status: 'error', cached: true, error: 'request timed out' });
    expect(result.snapshot).toMatchObject({
      status, primary_used_percent: 99, rate_limit_reached: true, rate_allowed: false,
      fetched_at: oldTime, refresh_error: 'request timed out', cached: true,
    });
    expect(result.snapshot!.refresh_attempted_at).not.toBe(oldTime);
    const restarted = new ChatGptUsageService(handle!.db, undefined, { accountId, runnerValidation: validation, fetchImpl });
    const view = normalizeChatGptUsageSnapshot((await restarted.latest())!);
    expect(view).toMatchObject(result.snapshot!);
    expect(await restarted.fetchLatest()).toMatchObject({ status: 'error', cached: true, snapshot: result.snapshot });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const rows = await handle!.db.select().from(chatgptUsageSnapshots).where(eq(chatgptUsageSnapshots.accountId, accountId));
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.status === 'error')!.primaryUsedPercent).toBeNull();
  });

  it('does not borrow a usable snapshot from another account or fabricate a first reading', async () => {
    const service = new ChatGptUsageService(handle!.db, undefined, {
      accountId, runnerValidation: validation, fetchImpl: vi.fn(async () => new Response('unavailable', { status: 503 })),
    });
    expect(await service.fetchLatest(true)).toMatchObject({
      status: 'error', cached: false, snapshot: { status: 'error', primary_used_percent: null },
    });
    expect(await service.fetchLatest()).toMatchObject({ status: 'error', cached: true });
  });

  it('aborts a provider fetch without persisting shutdown as a quota observation', async () => {
    const controller = new AbortController();
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const service = new ChatGptUsageService(handle!.db, undefined, {
      accountId, runnerValidation: validation,
      fetchImpl: vi.fn(async (_input, init) => new Promise<Response>((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
        started();
      })),
    });
    const pending = service.fetchLatest(true, controller.signal);
    await ready;
    controller.abort(new Error('worker stopped'));
    await expect(pending).rejects.toThrow('worker stopped');
    expect(await service.latest()).toBeNull();
  });

  it('restores the UTC-day weekly delta across provider slot changes and excludes other accounts/errors', async () => {
    const db = handle!.db;
    const [foreign] = await db.insert(providerAccounts).values({
      engine: 'codex', label: 'ztest-other-daily-quota', createdAt: oldTime, updatedAt: oldTime,
    });
    accountIds.push(Number(foreign.insertId));
    await db.insert(chatgptUsageSnapshots).values([
      { accountId: Number(foreign.insertId), status: 'ok', secondaryUsedPercent: 0, secondaryLimitSeconds: 604800, fetchedAt: '2026-10-11T00:00:00Z', nextEligibleAt: oldTime, createdAt: oldTime },
      { accountId, status: 'ok', secondaryUsedPercent: 1, secondaryLimitSeconds: 604800, fetchedAt: '2026-10-10T23:00:00Z', nextEligibleAt: oldTime, createdAt: oldTime },
      { accountId, status: 'error', secondaryUsedPercent: null, fetchedAt: '2026-10-11T00:01:00Z', nextEligibleAt: oldTime, createdAt: oldTime },
      { accountId, status: 'rate_limited', primaryUsedPercent: 99, primaryLimitSeconds: 18000, secondaryUsedPercent: 10, secondaryLimitSeconds: 604800, fetchedAt: '2026-10-11T00:02:00Z', nextEligibleAt: oldTime, createdAt: oldTime },
      { accountId, status: 'ok', primaryUsedPercent: 35, primaryLimitSeconds: 604800, fetchedAt: '2026-10-11T12:00:00Z', nextEligibleAt: oldTime, createdAt: oldTime },
    ]);
    const service = new ChatGptUsageService(db, undefined, { accountId, runnerValidation: validation });
    const row = (await service.latest())!;
    expect(await service.dailyUsage(row, new Date('2026-10-11T13:00:00Z'))).toEqual({
      daily_used_percent: 25, daily_baseline_at: '2026-10-11T00:02:00Z',
    });
    expect(await service.dailyUsage(row, new Date('2026-10-12T00:00:00Z'))).toEqual({
      daily_used_percent: null, daily_baseline_at: null,
    });
    expect(await service.dailyUsage({ ...row, primaryLimitSeconds: 18000 }, new Date('2026-10-11T13:00:00Z'))).toEqual({
      daily_used_percent: null, daily_baseline_at: null,
    });
    expect(await service.dailyUsage({ ...row, primaryUsedPercent: 4 }, new Date('2026-10-11T13:00:00Z'))).toEqual({
      daily_used_percent: 0, daily_baseline_at: '2026-10-11T00:02:00Z',
    });
  });

});

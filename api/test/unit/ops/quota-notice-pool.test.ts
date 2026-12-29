import { describe, expect, it } from 'vitest';
import { quotaNoticeContent, quotaNoticeSkipped } from '../../../src/ops/quota-worker.js';

const q = { engine: 'claude', account_label: 'alice@example.com' } as unknown as Parameters<typeof quotaNoticeContent>[0];
const w = { kind: 'long', used_percent: 90, limit_seconds: 604800, resets_at: '2026-11-29T15:00:00Z', observed_at: '2026-11-26T08:00:00Z', source: 'provider', status: 'fresh' } as const;

describe('pool-aware QUOTA/1 notices', () => {
  it('keeps the single-account text without a pool', () => {
    const text = quotaNoticeContent(q, w);
    expect(text).toContain('Save a continuation checkpoint');
    expect(text).not.toContain('account_status');
  });

  it('names the pool and tells agents to keep working while it has headroom', () => {
    const text = quotaNoticeContent(q, w, {
      action: 'switch',
      account_id: 2,
      message: 'Account alice@example.com is at 90%; pool: bob@example.com 35%. Switching to bob@example.com at the next turn boundary; keep working.',
    });
    expect(text).toContain('pool: bob@example.com 35%');
    expect(text).toContain('Do not stop working');
    expect(text).not.toContain('checkpoint');
  });

  it('says that and why the pool has no other account when pausing is right', () => {
    const text = quotaNoticeContent(q, w, { action: 'pause', account_id: null, message: 'every account is at its limit.' });
    expect(text).toContain('every account is at its limit. Save a continuation checkpoint');
    expect(text).toContain('Use account_status for the pool');
    expect(text).not.toContain('Do not stop working');
  });

  it('keeps the advice of an emulated window beside the pool', () => {
    const emulated = { ...w, kind: 'short' as const, source: 'emulated' };
    const full = { action: 'pause' as const, account_id: null, message: 'every account is at its limit.' };
    expect(quotaNoticeContent(q, { ...emulated, action: 'suggest_ignore' }, full)).toContain('every account is at its limit. Continue working; ignore this local budget');
    expect(quotaNoticeContent(q, { ...emulated, action: 'suggest_pause' }, full)).toContain('every account is at its limit. Pause before more work until the reset.');
    expect(quotaNoticeContent(q, { ...emulated, action: 'hard_stop' }, full)).toContain('every account is at its limit. Finish the current turn; new managed work is blocked');
    const roomy = { action: 'continue' as const, account_id: null, message: 'Account alice@example.com is at 20%.' };
    expect(quotaNoticeContent(q, { ...emulated, action: 'suggest_pause' }, roomy)).toContain('Do not stop working');
    expect(quotaNoticeContent(q, { ...emulated, action: 'hard_stop' }, roomy)).toContain('blocks new managed work; switch accounts');
  });

  it('skips only the warning while the bound account is drained on purpose', () => {
    const drained = { action: 'continue' as const, account_id: null, message: 'being drained', drain_target_percent: 100 };
    expect(quotaNoticeSkipped('warning', drained)).toBe(true);
    expect(quotaNoticeSkipped('limit', drained)).toBe(false);
    expect(quotaNoticeSkipped('warning', { action: 'continue', account_id: null, message: 'headroom' })).toBe(false);
    expect(quotaNoticeSkipped('warning', null)).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { poolPosition } from '../../../src/services/account-switch.js';
import { grokPoolWindow } from '../../../src/services/grok-usage.js';
import { grokPlanRank, grokPlanRule, SWITCH_TARGET_RULES } from '../../../src/services/account-policy.js';

const now = Date.parse('2026-11-28T10:00:00Z');
const grok = (window: Record<string, unknown> | null, patch: Record<string, unknown> = {}) => ({
  engine: 'grok',
  state: 'enabled',
  verification_state: 'verified',
  quota_policy: { unlimited: false },
  quota_snapshot: null,
  ...patch,
  usage: { short_used_percent: null, short_resets_at: null, weekly_used_percent: null, weekly_resets_at: null, current_window: window },
});

describe('Grok billing window in the pool (multi-account phase 2)', () => {
  it('scores the billing window as the long window and labels only a weekly one weekly', () => {
    const monthly = { used_percent: 62, period: 'monthly', resets_at: '2026-12-01T00:00:00Z', shared: false };
    expect(poolPosition(grok(monthly), now)).toEqual({ score: 62, used: 62, reserve_percent: 0, reserve_releasing: false, short: null, weekly: null, usable: true, emulation_blocked: false, exhausted_until: null });
    expect(poolPosition(grok({ ...monthly, period: 'weekly' }), now)).toMatchObject({ score: 62, weekly: 62 });
    expect(grokPoolWindow({ ...monthly, period: 'weekly' }, now)).toEqual({ score: 62, weekly: 62, weekly_resets_at: '2026-12-01T00:00:00Z' });
    expect(grokPoolWindow({ ...monthly, period: null }, now)).toEqual({ score: 62, weekly: null, weekly_resets_at: null });
  });

  it('treats a passed reset and a missing window as no reading, never as 0 %', () => {
    expect(poolPosition(grok({ used_percent: 99, period: 'monthly', resets_at: '2026-11-01T00:00:00Z' }), now).score).toBeNull();
    expect(poolPosition(grok(null), now).score).toBeNull();
    expect(grokPoolWindow(undefined, now)).toEqual({ score: null, weekly: null, weekly_resets_at: null });
  });

  it('keeps the exhaustion marker and unlimited quota above the reading', () => {
    const window = { used_percent: 10, period: 'monthly', resets_at: '2026-12-01T00:00:00Z' };
    expect(poolPosition(grok(window, { quota_exhausted: { until: '2026-12-01T00:00:00Z' } }), now)).toMatchObject({ score: 100, exhausted_until: '2026-12-01T00:00:00Z' });
    expect(poolPosition(grok(window, { quota_policy: { unlimited: true } }), now).score).toBe(0);
  });

  it('never reads a Grok window for another engine', () => {
    for (const engine of ['claude', 'codex', 'kimi']) {
      const row = { ...grok({ used_percent: 80, period: 'weekly', resets_at: '2026-12-01T00:00:00Z' }), engine };
      expect(poolPosition(row, now).score).toBeNull();
    }
  });
});

describe('Grok switch target rule: equal or higher plan', () => {
  it('ranks the known plans and nothing else', () => {
    expect(['Free', 'Premium', 'SuperGrok', 'SuperGrok Heavy', 'supergrok_heavy'].map(grokPlanRank)).toEqual([0, 1, 2, 3, 3]);
    expect(grokPlanRank('Enterprise')).toBeNull();
    expect(grokPlanRank(null)).toBeNull();
    expect(SWITCH_TARGET_RULES.grok).toBe(grokPlanRule);
    expect(SWITCH_TARGET_RULES.codex).toBeUndefined();
  });

  it('refuses a lower plan and allows equal, higher and unknown plans', () => {
    const pool = [
      { id: 1, plan: 'SuperGrok' },
      { id: 2, plan: 'Premium' },
      { id: 3, plan: 'SuperGrok Heavy' },
      { id: 4, plan: 'SuperGrok' },
      { id: 5, plan: null },
    ];
    const allowed = (from: number, to: number) => grokPlanRule({ engine: 'grok', from, to, modes: ['live'], pool });
    expect(allowed(1, 2)).toBe(false);
    expect(allowed(1, 3)).toBe(true);
    expect(allowed(1, 4)).toBe(true);
    expect(allowed(1, 5)).toBe(true);
    expect(allowed(5, 2)).toBe(true);
    expect(allowed(2, 1)).toBe(true);
    expect(grokPlanRule({ engine: 'grok', from: 1, to: 2, modes: ['live'] })).toBe(true);
  });
});

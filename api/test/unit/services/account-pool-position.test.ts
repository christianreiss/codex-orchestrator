import { describe, expect, it } from 'vitest';
import { poolPosition } from '../../../src/services/account-switch.js';

const now = Date.parse('2026-11-26T10:00:00Z');
const row = (patch: Record<string, unknown> = {}, usage: Record<string, unknown> = {}) => ({
  state: 'enabled',
  verification_state: 'verified',
  quota_policy: { unlimited: false },
  quota_snapshot: null,
  ...patch,
  usage: {
    short_used_percent: 20,
    short_resets_at: '2026-11-26T12:00:00Z',
    weekly_used_percent: 87,
    weekly_resets_at: '2026-11-30T00:00:00Z',
    ...usage,
  },
});

describe('pool position of a listed account', () => {
  it('scores the higher window and marks enabled, verified accounts usable', () => {
    expect(poolPosition(row(), now)).toEqual({ score: 87, used: 87, reserve_percent: 0, reserve_releasing: false, short: 20, weekly: 87, usable: true, emulation_blocked: false, exhausted_until: null });
  });

  it('treats a passed reset as no reading and missing readings as unknown', () => {
    expect(poolPosition(row({}, { weekly_resets_at: '2026-11-25T00:00:00Z' }), now)).toMatchObject({ score: 20, short: 20, weekly: null });
    expect(poolPosition(row({}, { short_used_percent: null, weekly_used_percent: null }), now).score).toBeNull();
  });

  it('scores unlimited accounts 0 and accounts blocked by an emulated budget 100', () => {
    expect(poolPosition(row({ quota_policy: { unlimited: true } }), now).score).toBe(0);
    const blocked = row({ quota_snapshot: { short: { source: 'emulated', status: 'fresh', action: 'hard_stop', used_percent: 100 } } }, { weekly_used_percent: 10 });
    expect(poolPosition(blocked, now)).toEqual({ score: 100, used: 100, reserve_percent: 0, reserve_releasing: false, short: 20, weekly: 10, usable: true, emulation_blocked: true, exhausted_until: null });
  });

  it('scores an account the provider refused with its usage limit 100 until the marker ends', () => {
    // The readings lag: 20 % and 87 % are what the last successful response said.
    const marked = row({ quota_exhausted: { until: '2026-11-26T12:00:00Z' } });
    expect(poolPosition(marked, now)).toEqual({ score: 100, used: 100, reserve_percent: 0, reserve_releasing: false, short: 20, weekly: 87, usable: true, emulation_blocked: false, exhausted_until: '2026-11-26T12:00:00Z' });
    // Past its end it says nothing any more.
    expect(poolPosition(marked, Date.parse('2026-11-26T12:00:01Z'))).toMatchObject({ score: 87, exhausted_until: null });
    // An unlimited account cannot run out.
    expect(poolPosition(row({ quota_policy: { unlimited: true }, quota_exhausted: { until: '2026-11-26T12:00:00Z' } }), now)).toMatchObject({ score: 0, exhausted_until: null });
    expect(poolPosition(row({ quota_exhausted: null }), now).score).toBe(87);
  });

  it('releases the reserve linearly over the policy hours before a proven weekly reset', () => {
    // Weekly reset 2026-11-30T00:00Z; 10 % reserve released over 24 h.
    const at = (iso: string) => Date.parse(iso);
    const release = (when: string, hours = 24) => poolPosition(row({ reserve_percent: 10, reserve_release_hours: hours }), at(when));
    // Outside the window the whole reserve counts.
    expect(release('2026-11-28T23:59:00Z')).toMatchObject({ score: 97, reserve_percent: 10, reserve_releasing: false });
    // At its start nothing is released yet; half way, half; rounded up, never below the linear share.
    expect(release('2026-11-29T00:00:00Z')).toMatchObject({ reserve_percent: 10, reserve_releasing: false });
    expect(release('2026-11-29T12:00:00Z')).toMatchObject({ score: 92, used: 87, reserve_percent: 5, reserve_releasing: true });
    expect(release('2026-11-29T12:01:00Z').reserve_percent).toBe(5);
    expect(release('2026-11-29T23:59:00Z').reserve_percent).toBe(1);
    // Off: the reserve holds to the reset.
    expect(release('2026-11-29T23:59:00Z', 0)).toMatchObject({ reserve_percent: 10, reserve_releasing: false });
    // Without a release given (older callers) nothing changes.
    expect(poolPosition(row({ reserve_percent: 10 }), at('2026-11-29T23:59:00Z')).reserve_percent).toBe(10);
    // A passed reset (stale reading) or one implausibly far away is no proven deadline: the full reserve counts.
    expect(poolPosition(row({ reserve_percent: 10, reserve_release_hours: 24 }, { weekly_resets_at: '2026-11-26T09:00:00Z' }), now).reserve_percent).toBe(10);
    expect(poolPosition(row({ reserve_percent: 10, reserve_release_hours: 72 }, { weekly_resets_at: '2026-12-25T00:00:00Z' }), now).reserve_percent).toBe(10);
  });

  it('releases the reserve only down to its floor, and never when the reserve is not above it', () => {
    const at = (iso: string) => Date.parse(iso);
    const release = (when: string, reserve = 10, floor = 3) => poolPosition(row({ reserve_percent: reserve, reserve_release_hours: 24, reserve_floor_percent: floor }), at(when));
    // 10 % with a 3-point floor: 3 + ceil(7 × left / 24 h). Outside the window the whole reserve counts.
    expect(release('2026-11-28T23:59:00Z')).toMatchObject({ reserve_percent: 10, reserve_releasing: false });
    expect(release('2026-11-29T12:00:00Z')).toMatchObject({ score: 94, used: 87, reserve_percent: 7, reserve_releasing: true });
    // The last minute still holds more than the floor (rounded up), never less.
    expect(release('2026-11-29T23:59:00Z').reserve_percent).toBe(4);
    // A floor of 0 is the plain linear release.
    expect(release('2026-11-29T12:00:00Z', 10, 0).reserve_percent).toBe(5);
    // A reserve at or below the floor is never released.
    expect(release('2026-11-29T23:59:00Z', 3, 3)).toMatchObject({ reserve_percent: 3, reserve_releasing: false });
    expect(release('2026-11-29T23:59:00Z', 2, 3)).toMatchObject({ reserve_percent: 2, reserve_releasing: false });
    // Without a floor given (older callers) the release goes down to 0.
    expect(poolPosition(row({ reserve_percent: 10, reserve_release_hours: 24 }), at('2026-11-29T23:59:00Z')).reserve_percent).toBe(1);
  });

  it('adds the quota reserve to the score and keeps the raw figure as used', () => {
    // 87 % used with a 10-point reserve scores 97; the fleet treats it as that full.
    expect(poolPosition(row({ reserve_percent: 10 }), now)).toMatchObject({ score: 97, used: 87, reserve_percent: 10 });
    // Capped at 100; full stays 100; no reading stays no reading (a passed reset too).
    expect(poolPosition(row({ reserve_percent: 20 }), now)).toMatchObject({ score: 100, used: 87 });
    expect(poolPosition(row({ reserve_percent: 20, quota_exhausted: { until: '2026-11-26T12:00:00Z' } }), now)).toMatchObject({ score: 100, used: 100 });
    expect(poolPosition(row({ reserve_percent: 20 }, { short_used_percent: null, weekly_used_percent: null }), now)).toMatchObject({ score: null, used: null });
    expect(poolPosition(row({ reserve_percent: 20 }, { short_resets_at: '2026-11-25T00:00:00Z', weekly_resets_at: '2026-11-25T00:00:00Z' }), now)).toMatchObject({ score: null, used: null });
    // Unlimited has no quota to keep: no reserve.
    expect(poolPosition(row({ reserve_percent: 20, quota_policy: { unlimited: true } }), now)).toMatchObject({ score: 0, used: 0 });
    // Out-of-range or missing reserves read as clamped or none.
    expect(poolPosition(row({ reserve_percent: 90 }), now).reserve_percent).toBe(50);
    expect(poolPosition(row({ reserve_percent: null }), now)).toMatchObject({ score: 87, reserve_percent: 0 });
  });

  it('never counts paused or unverified accounts as usable', () => {
    expect(poolPosition(row({ state: 'paused' }), now).usable).toBe(false);
    expect(poolPosition(row({ verification_state: 'pending' }), now).usable).toBe(false);
  });
});

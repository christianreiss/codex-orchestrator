import { describe, expect, it } from 'vitest';
import { bankedAdviceKey, bankedResetAdvice, capacityAt, type AdviceGrant, type AdviceInput, type BankedResetAdvice } from '../../../../src/services/banked-resets/advice.js';
import { HOUR_MS, simulatePool, type SimAccount } from '../../../../src/services/quota-pace.js';

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const WEEK = 7 * 24 * HOUR_MS;
const at = (h: number) => new Date(NOW + h * HOUR_MS).toISOString();

function acct(id: number, used: number, resetInHours: number): SimAccount {
  return { id, capacity: 100 - used, resetAt: NOW + resetInHours * HOUR_MS, lengthMs: WEEK, refill: 100 };
}
function grant(patch: Partial<AdviceGrant> & { accountId: number }): AdviceGrant {
  return {
    grant_key: `k${patch.accountId}${patch.kind ?? 'weekly'}`.padEnd(64, '0'), kind: 'weekly', state: 'usable', resets_left: 1,
    starts_at: at(-24), ends_at: at(9 * 24), use_requires_limit: false, percent_used: {}, ...patch,
  };
}
const key = (g: AdviceGrant) => bankedAdviceKey(g.accountId, g.grant_key);
function input(patch: Partial<AdviceInput>): AdviceInput {
  return { now: NOW, demand: 2, accounts: [], labels: new Map([[1, 'Bay'], [2, 'Private'], [3, 'Three'], [4, 'Four'], [5, 'Five']]), short: new Map(), cooldownUntil: new Map(), grants: [], ...patch };
}

describe('simulatePool bonuses', () => {
  it('refills at the bonus and keeps the schedule', () => {
    const base = simulatePool([acct(1, 90, 48)], 1, NOW, NOW + 48 * HOUR_MS);
    const bonus = simulatePool([{ ...acct(1, 90, 48), bonuses: [NOW + 20 * HOUR_MS] }], 1, NOW, NOW + 48 * HOUR_MS);
    expect(base.dryHours).toBeCloseTo(38, 5);
    expect(bonus.dryHours).toBeCloseTo(10, 5);
    expect(capacityAt(bonus.trajectories.get(1), NOW + 20 * HOUR_MS)).toBe(100);
  });
});

describe('banked reset advice', () => {
  it('places a weekly reset where the pool runs dry, as a corridor of whole hours', () => {
    // Five accounts, all nearly spent, resets days away: the pool runs dry in ~12 h.
    const accounts = [acct(1, 95, 100), acct(2, 98, 120), acct(3, 97, 130), acct(4, 99, 140), acct(5, 99, 150)];
    const advice = bankedResetAdvice(input({ accounts, grants: [grant({ accountId: 2 })] }));
    const a = advice.get(key(grant({ accountId: 2 })))!;
    expect(a.state).toBe('window');
    expect(a.gain_hours).toBeGreaterThan(10);
    expect(Date.parse(a.from!) % HOUR_MS).toBe(0);
    expect(Date.parse(a.from!)).toBeGreaterThan(NOW);
    expect(Date.parse(a.until!)).toBeGreaterThan(Date.parse(a.from!));
    expect(a.text).toMatch(/^Use it on Private between in \d+ h and in /);
  });

  it('says use now when the pool is already dry', () => {
    const accounts = [acct(1, 100, 100), acct(2, 100, 120)];
    const a = bankedResetAdvice(input({ accounts, grants: [grant({ accountId: 1 })] })).get(key(grant({ accountId: 1 })))!;
    expect(a.state).toBe('use_now');
    expect(a.from).toBe(new Date(NOW).toISOString());
  });

  it('marks a reset the pool does not need as expires_unused, with where it gives back the most', () => {
    const accounts = [acct(1, 10, 100), acct(2, 20, 120)];
    const a = bankedResetAdvice(input({ demand: 0.2, accounts, grants: [grant({ accountId: 1, ends_at: at(72) })] })).get(key(grant({ accountId: 1 })))!;
    expect(a.state).toBe('expires_unused');
    expect(a.text).toMatch(/should not need it before it expires in 3 d/);
  });

  it('waits for the limit when the grant needs it', () => {
    const accounts = [acct(1, 80, 100)];
    const a = bankedResetAdvice(input({ demand: 2, accounts, grants: [grant({ accountId: 1, use_requires_limit: true })] })).get(key(grant({ accountId: 1 })))!;
    expect(a.state).toBe('window');
    // 20 points at 2/h: the limit comes after ~10 h.
    expect(Date.parse(a.from!)).toBeGreaterThanOrEqual(NOW + 10 * HOUR_MS);
    expect(a.text).toMatch(/once it hits its limit/);
  });

  it('places several grants one after another instead of twice on the same gap', () => {
    const accounts = [acct(1, 99, 100), acct(2, 99, 110)];
    const g1 = grant({ accountId: 1, ends_at: at(48) });
    const g2 = grant({ accountId: 2, ends_at: at(96) });
    const advice = bankedResetAdvice(input({ accounts, grants: [g2, g1] }));
    const a1 = advice.get(key(g1))!;
    const a2 = advice.get(key(g2))!;
    expect(['use_now', 'window']).toContain(a1.state);
    expect(['use_now', 'window']).toContain(a2.state);
    expect(Date.parse(a2.from!)).toBeGreaterThan(Date.parse(a1.from!));
  });

  it('rules Fable and session resets without simulating', () => {
    const accounts = [acct(1, 50, 100), acct(2, 50, 20)];
    const fable = grant({ accountId: 1, kind: 'fable', percent_used: { seven_day_overage_included: 80 } });
    const fableLow = grant({ accountId: 2, kind: 'fable', percent_used: { seven_day_overage_included: 80 } });
    const session = grant({ accountId: 1, kind: 'session' });
    const advice = bankedResetAdvice(input({
      accounts, grants: [fable, fableLow, session],
      short: new Map([[1, { used: 97, resetsAt: NOW + 3 * HOUR_MS }]]),
    }));
    expect(advice.get(key(fable))!.state).toBe('use_now');
    expect(advice.get(key(fableLow))!.state).toBe('hold');
    expect(advice.get(key(fableLow))!.text).toMatch(/resets in 20 h/);
    expect(advice.get(key(session))!.state).toBe('use_now');
  });

  it('keeps the previous corridor unless an edge moves by more than two hours', () => {
    const accounts = [acct(1, 95, 100), acct(2, 98, 120)];
    const g = grant({ accountId: 2 });
    const first = bankedResetAdvice(input({ accounts, grants: [g] })).get(key(g))!;
    const shifted = { ...first, from: new Date(Date.parse(first.from!) + HOUR_MS).toISOString(), text: 'previous' };
    const again = bankedResetAdvice(input({ accounts, grants: [g], previous: new Map([[key(g), shifted]]) })).get(key(g))!;
    // The edges stay, the sentence is written anew for the kept edges (never a frozen "in 20 h").
    expect([again.from, again.until]).toEqual([shifted.from, shifted.until]);
    expect(again.text).not.toBe('previous');
    expect(again.text).toContain(first.state === 'window' ? 'between' : 'Use it now');
    const far = { ...first, from: new Date(Date.parse(first.from!) + 5 * HOUR_MS).toISOString(), text: 'previous' };
    const moved = bankedResetAdvice(input({ accounts, grants: [g], previous: new Map([[key(g), far]]) })).get(key(g))!;
    expect([moved.from, moved.until]).toEqual([first.from, first.until]);
  });

  it('keeps the previous corridor of the account it was given for, not of another one with the same grant', () => {
    const accounts = [acct(1, 95, 100), acct(2, 98, 120)];
    const g1 = grant({ accountId: 1, grant_key: 'c'.repeat(64) });
    const g2 = grant({ accountId: 2, grant_key: 'c'.repeat(64) });
    const first = bankedResetAdvice(input({ accounts, grants: [g1, g2] }));
    expect(first.size).toBe(2);
    const shift = (a: BankedResetAdvice) => ({ ...a, from: new Date(Date.parse(a.from!) + HOUR_MS).toISOString() });
    const again = bankedResetAdvice(input({ accounts, grants: [g1, g2], previous: new Map([[key(g1), shift(first.get(key(g1))!)]]) }));
    expect(again.get(key(g1))!.from).toBe(shift(first.get(key(g1))!).from);
    expect(again.get(key(g2))).toEqual(first.get(key(g2)));
  });

  it('ignores spent and expired grants', () => {
    const accounts = [acct(1, 99, 100)];
    const advice = bankedResetAdvice(input({ accounts, grants: [grant({ accountId: 1, state: 'used_up', resets_left: 0 }), grant({ accountId: 1, kind: 'full', state: 'expired' })] }));
    expect(advice.size).toBe(0);
  });
});

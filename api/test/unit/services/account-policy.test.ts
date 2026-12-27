import { describe, expect, it } from 'vitest';
import { accountScore, reservedScore, reservePercentOf } from '../../../src/services/account-selection.js';
import {
  DEFAULT_ACCOUNT_POLICY,
  accountCeiling,
  drainCeiling,
  fullDrainAllowed,
  parseStoredPolicy,
  poolHeadroomTarget,
  poolRecommendation,
  rebalanceMove,
  rebalanceTarget,
  resetAwareOrder,
  resetAwareReason,
  selectForLaunch,
  softPreference,
  withDrains,
  type AccountPolicy,
  type PolicyCandidate,
  type PolicyDrain,
} from '../../../src/services/account-policy.js';

const policy = (patch: Partial<AccountPolicy> = {}): AccountPolicy => ({
  ...DEFAULT_ACCOUNT_POLICY,
  spread_points: 20,
  ...patch,
});
const acct = (id: number, score: number | null, active = 0) => ({ id, score, active, lastSelectedAt: null });
const now = Date.parse('2026-11-26T10:00:00Z');
const longAgo = '2026-11-26T08:00:00Z';

describe('account distribution policy', () => {
  it('maps the band words to 10/20/30 points and defaults to automatic balanced', () => {
    expect(parseStoredPolicy(null)).toMatchObject({ mode: 'auto', strategy: 'balanced', spread: 'normal', spread_points: 20 });
    expect(parseStoredPolicy(JSON.stringify({ spread: 'eng' })).spread_points).toBe(10);
    expect(parseStoredPolicy(JSON.stringify({ spread: 'locker' })).spread_points).toBe(30);
    expect(parseStoredPolicy('{broken').strategy).toBe('balanced');
  });

  it('balanced: moves once the bound account is more than the band above the least used', () => {
    const p = policy();
    // 61 vs 40: 21 points apart, beyond the normal band of 20.
    expect(rebalanceTarget(p, 1, [acct(1, 61), acct(2, 40)], longAgo, now)?.id).toBe(2);
    // 55 vs 40: inside the band, stay.
    expect(rebalanceTarget(p, 1, [acct(1, 55), acct(2, 40)], longAgo, now)).toBeNull();
    expect(rebalanceTarget(policy({ spread: 'eng', spread_points: 10 }), 1, [acct(1, 55), acct(2, 40)], longAgo, now)?.id).toBe(2);
  });

  it('respects the minimum dwell, except at the quota limit', () => {
    const p = policy();
    const justBound = new Date(now - 60_000).toISOString();
    expect(rebalanceTarget(p, 1, [acct(1, 70), acct(2, 10)], justBound, now)).toBeNull();
    expect(rebalanceTarget(p, 1, [acct(1, 96), acct(2, 10)], justBound, now, 95)?.id).toBe(2);
  });

  it('at the soft ceiling a move to an account below it skips the dwell, in every strategy', () => {
    const justBound = new Date(now - 60_000).toISOString();
    // Balanced: at 90 the least used account below the ceiling takes over at once, inside the band too.
    const b = policy();
    expect(rebalanceTarget(b, 1, [acct(1, 90), acct(2, 75), acct(3, 80)], justBound, now)?.id).toBe(2);
    expect(rebalanceTarget(b, 1, [acct(1, 90), acct(2, 75)], longAgo, now)?.id).toBe(2);
    // Tie on score: fewer sessions, then the lower id.
    expect(rebalanceTarget(b, 1, [acct(1, 92), acct(2, 60, 3), acct(3, 60, 1)], justBound, now)?.id).toBe(3);
    // Below the soft ceiling the dwell holds and the band decides afterwards.
    expect(rebalanceTarget(b, 1, [acct(1, 89), acct(2, 10)], justBound, now)).toBeNull();
    expect(rebalanceTarget(b, 1, [acct(1, 89), acct(2, 10)], longAgo, now)?.id).toBe(2);
    // No account below the soft ceiling: stay inside the dwell; after it the band rule as before.
    expect(rebalanceTarget(b, 1, [acct(1, 94), acct(2, 91)], justBound, now)).toBeNull();
    expect(rebalanceTarget(b, 1, [acct(1, 94), acct(2, 91)], longAgo, now)).toBeNull();
    // The scope just moved onto 75 does not bounce back to the account at 90.
    expect(rebalanceTarget(b, 2, [acct(1, 90), acct(2, 75)], justBound, now)).toBeNull();
    // Exhaust: past the soft ceiling the next account below it takes over at once.
    const e = policy({ strategy: 'exhaust' });
    expect(rebalanceTarget(e, 1, [acct(1, 90), acct(2, 0)], justBound, now)?.id).toBe(2);
    // Only accounts below the hard ceiling: exhaust keeps filling in id order, dwell or not.
    expect(rebalanceTarget(e, 1, [acct(1, 92), acct(2, 91)], justBound, now)).toBeNull();
    expect(rebalanceTarget(e, 1, [acct(1, 92), acct(2, 91)], longAgo, now)).toBeNull();
    // A later account past the soft ceiling moves to an earlier one only after the dwell.
    expect(rebalanceTarget(e, 2, [acct(1, 91), acct(2, 93)], justBound, now)).toBeNull();
    expect(rebalanceTarget(e, 2, [acct(1, 91), acct(2, 93)], longAgo, now)?.id).toBe(1);
    // Reset-aware: the same rule.
    const r = policy({ strategy: 'reset_aware' });
    expect(rebalanceTarget(r, 1, [acct(1, 91), acct(2, 30)], justBound, now)?.id).toBe(2);
    expect(rebalanceTarget(r, 1, [acct(1, 89), acct(2, 30)], justBound, now)).toBeNull();
  });

  it('exhaust: fills accounts in order to the soft ceiling, then to the hard ceiling', () => {
    const p = policy({ strategy: 'exhaust' });
    expect(selectForLaunch(p, [acct(2, 10), acct(1, 50)], 95, now)?.id).toBe(1);
    expect(selectForLaunch(p, [acct(1, 91), acct(2, 10)], 95, now)?.id).toBe(2);
    expect(selectForLaunch(p, [acct(1, 92), acct(2, 95), acct(3, 97)], 95, now)?.id).toBe(1);
    // Running: below the soft ceiling nothing moves; above it, the next account takes over.
    expect(rebalanceTarget(p, 1, [acct(1, 89), acct(2, 0)], longAgo, now)).toBeNull();
    expect(rebalanceTarget(p, 1, [acct(1, 90), acct(2, 0)], longAgo, now)?.id).toBe(2);
  });

  it('manual never moves automatically', () => {
    expect(rebalanceTarget(policy({ mode: 'manual' }), 1, [acct(1, 99), acct(2, 0)], longAgo, now, 95)).toBeNull();
  });

  it('a bound account that left the pool moves to the best usable account', () => {
    expect(rebalanceTarget(policy(), 9, [acct(1, 50), acct(2, 20)], longAgo, now)?.id).toBe(2);
  });
});

describe('pool-aware quota recommendation', () => {
  const view = (id: number, score: number | null, usable = true) => ({ id, label: `acct${id}`, score, usable });

  it('never advises a pause while another usable account has headroom', () => {
    const r = poolRecommendation(policy({ mode: 'manual' }), view(1, 90), [view(1, 90), view(2, 35), view(3, 61)], 85, 95, true, null);
    expect(r.action).toBe('switch');
    expect(r.account_id).toBe(2);
    expect(r.message).toContain('#account-switch');
  });

  it('automatic mode promises a move only when the policy plans one', () => {
    const accounts = [view(1, 88), view(2, 75)];
    expect(poolRecommendation(policy(), view(1, 88), accounts, 85, 95, true, null)).toMatchObject({ action: 'continue' });
    expect(poolRecommendation(policy(), view(1, 88), accounts, 85, 95, true, 2)).toMatchObject({ action: 'switch', account_id: 2 });
  });

  it('pauses only when the whole pool is at its limit', () => {
    const r = poolRecommendation(policy(), view(1, 99), [view(1, 99), view(2, 97), view(3, 10, false)], 85, 95, true, null);
    expect(r.action).toBe('pause');
  });

  it('names an account with room whose sign-in is unproven instead of calling it full', () => {
    const ics = { ...view(3, 49, false), label: 'ICS', unproven: true, proofGap: 'access_expired' };
    const r = poolRecommendation(policy(), { ...view(1, 100), label: 'DLS' }, [{ ...view(1, 100), label: 'DLS' }, { ...view(2, 100), label: 'Buffies' }, ics], 85, 95, true, null);
    expect(r.action).toBe('pause');
    expect(r.message).toContain('ICS has room (49%) but its sign-in needs a check');
    expect(r.message).toContain('access token has expired');
    expect(r.message).toContain('Accounts \u2192 ICS \u2192 Verify');
    expect(r.message).toContain('Buffies 100%');
    expect(r.message).not.toContain('every account in the pool is at its limit');
    expect(r.message).not.toMatch(/ICS 49%/);
  });

  it('an unproven account that is itself full still reads as at its limit', () => {
    const full = { ...view(3, 99, false), unproven: true, proofGap: 'check_stale' };
    const r = poolRecommendation(policy(), view(1, 99), [view(1, 99), view(2, 97), full], 85, 95, true, null);
    expect(r.message).toContain('every account in the pool is at its limit');
  });

  it('engines without live switching keep working and use the pool at the next launch', () => {
    const r = poolRecommendation(policy(), view(1, 99), [view(1, 99), view(2, 10)], 85, 95, false, null);
    expect(r).toMatchObject({ action: 'continue' });
    expect(r.message).toContain('next launch');
  });

  it('headroom: a usable sibling below the ceiling, unmeasured counting as unused', () => {
    // Production shape: bound at 87%, a freshly enrolled sibling without a reading.
    expect(poolHeadroomTarget(policy(), [view(1, 87), view(8, null)], 1, 95)?.id).toBe(8);
    // Paused/unverified siblings and siblings at the ceiling never count.
    expect(poolHeadroomTarget(policy(), [view(1, 87), view(8, 0, false), view(9, 96)], 1, 95)).toBeNull();
    // Without a bound account the question is whether any account can take a launch.
    expect(poolHeadroomTarget(policy(), [view(1, 87), view(8, 99)], null, 95)?.id).toBe(1);
    expect(poolHeadroomTarget(policy(), [view(1, 97), view(8, 99)], null, 95)).toBeNull();
    // exhaust uses its hard ceiling.
    expect(poolHeadroomTarget(policy({ strategy: 'exhaust' }), [view(1, 99), view(2, 97)], 1, 95)?.id).toBe(2);
  });
});

describe('reset-aware strategy with a 5-hour account (operator report 2026-12-09)', () => {
  const p = policy({ strategy: 'reset_aware' });
  // Wednesday 2026-12-09 12:00 UTC, as on the day: Cod has a 5-hour window, Private and Bay do not.
  const t = Date.parse('2026-12-09T12:00:00Z');
  const inHours = (hours: number) => new Date(t + hours * 3_600_000).toISOString();
  const candidate = (id: number, score: number, weekly: number, resetIn: number, fiveHour: boolean): PolicyCandidate => ({
    id, score, weekly, fiveHour, active: 0, lastSelectedAt: null, weeklyResetsAt: inHours(resetIn),
  });
  const ids = (accounts: PolicyCandidate[]) => accounts.map((a) => a.id);
  // Cod: week reset in 6 days (one day of seven passed), 3 % used: behind its pace of 14 %.
  const ics = (patch: Partial<PolicyCandidate> = {}) => ({ ...candidate(9, 10, 3, 144, true), ...patch });
  const privat = candidate(1, 40, 40, 96, false); // resets in 4 days
  const dls = candidate(8, 60, 60, 20, false); // resets in 20 h

  it('takes a weekly-only account that resets within a day before a 5-hour account with a far reset', () => {
    expect(ids(resetAwareOrder(p, [ics(), privat, dls], t))).toEqual([8, 9, 1]);
    expect(selectForLaunch(p, [ics(), privat, dls], 95, t)?.id).toBe(8);
  });

  it('takes a 5-hour account within one window of its pace before a weekly-only account that resets in days', () => {
    expect(selectForLaunch(p, [ics(), privat], 95, t)?.id).toBe(9);
    // As live at 15:45: Cod at 24 % weekly, 5.5 days left (pace 22 %), Private at 93 % with 3.9 days left.
    const live = Date.parse('2026-12-09T15:45:00Z');
    const icsLive: PolicyCandidate = { id: 9, score: 24, weekly: 24, fiveHour: true, active: 0, lastSelectedAt: null, weeklyResetsAt: '2026-12-15T03:00:00Z' };
    const privatLive: PolicyCandidate = { id: 1, score: 93, weekly: 93, fiveHour: false, active: 10, lastSelectedAt: null, weeklyResetsAt: '2026-12-13T15:00:00Z' };
    expect(selectForLaunch(p, [icsLive, privatLive], 95, live)?.id).toBe(9);
    expect(rebalanceTarget(p, 1, [icsLive, privatLive], longAgo, live, 95)?.id).toBe(9);
    expect(resetAwareReason(p, { id: 9, label: 'Cod', score: 10, usable: true, weeklyResetsAt: inHours(144), weekly: 3, fiveHour: true }, t)).toMatch(/5-hour window, which is lost when unused/);
    // Without a 5-hour window the same readings keep the plain reset order.
    expect(selectForLaunch(p, [ics({ fiveHour: false }), privat], 95, t)?.id).toBe(1);
  });

  it('drops the preference once the 5-hour account is a window ahead of its pace, and when its 5-hour window is full', () => {
    // One day into its week the pace is 14 %; 40 % is more than one window (25) ahead: back to the plain order.
    expect(selectForLaunch(p, [ics({ weekly: 40, score: 40 }), privat], 95, t)?.id).toBe(1);
    expect(selectForLaunch(p, [ics({ weekly: 38, score: 38 }), privat], 95, t)?.id).toBe(9);
    // A full 5-hour window scores 100: last, whatever its weekly room; after the reset it is back.
    expect(selectForLaunch(p, [ics({ score: 100 }), privat], 95, t)?.id).toBe(1);
  });

  it('uses the 5-hour account that really resets first, also for running scopes (incident 2026-12-27)', () => {
    // As live: ICS 3 % weekly, reset 17 h before Buffies at 33 %; both hold the 5-hour preference,
    // so both ranked "within 24 h" and every running scope stayed on Buffies.
    const at = (iso: string) => Date.parse(iso);
    const icsLive: PolicyCandidate = { id: 9, score: 3, weekly: 3, fiveHour: true, active: 0, lastSelectedAt: null, weeklyResetsAt: '2026-12-29T03:00:00Z' };
    const buffies: PolicyCandidate = { id: 10, score: 44, weekly: 33, fiveHour: true, active: 14, lastSelectedAt: null, weeklyResetsAt: '2026-12-29T20:00:00Z' };
    const dls: PolicyCandidate = { id: 8, score: 0, weekly: 0, fiveHour: false, active: 0, lastSelectedAt: null, weeklyResetsAt: '2027-01-01T11:00:00Z' };
    const pool = [dls, icsLive, buffies];
    for (const moment of ['2026-12-27T06:20:00Z', '2026-12-27T13:50:00Z', '2026-12-28T02:30:00Z', '2026-12-28T03:30:00Z']) {
      expect(ids(resetAwareOrder(p, pool, at(moment)))).toEqual([9, 10, 8]);
      expect(rebalanceTarget(p, 10, pool, '2026-12-27T05:58:53Z', at(moment), 100)?.id).toBe(9);
      expect(rebalanceTarget(p, 9, pool, '2026-12-27T05:58:53Z', at(moment), 100)).toBeNull();
    }
    // The real reset decides, not the score: the earlier account goes first when it is the fuller one too.
    const fuller = [dls, { ...icsLive, score: 60, weekly: 60 }, { ...buffies, score: 5, weekly: 5 }];
    expect(ids(resetAwareOrder(p, fuller, at('2026-12-27T13:50:00Z')))).toEqual([9, 10, 8]);
    // More than a window ahead of its pace (80 % with half of its week gone) it still keeps its place, from either side.
    const ahead = [dls, { ...icsLive, score: 80, weekly: 80, weeklyResetsAt: '2026-12-31T03:00:00Z' }, { ...buffies, weeklyResetsAt: '2026-12-31T20:00:00Z' }];
    expect(ids(resetAwareOrder(p, ahead, at('2026-12-27T13:50:00Z')))).toEqual([9, 10, 8]);
    expect(rebalanceTarget(p, 9, ahead, '2026-12-27T05:58:53Z', at('2026-12-27T13:50:00Z'), 100)).toBeNull();
    expect(rebalanceTarget(p, 10, ahead, '2026-12-27T05:58:53Z', at('2026-12-27T13:50:00Z'), 100)?.id).toBe(9);
    // Resets less than an hour apart are not worth a rebuilt cache, and the dwell still holds.
    const close = [dls, { ...icsLive, weeklyResetsAt: '2026-12-29T19:30:00Z' }, buffies];
    expect(rebalanceTarget(p, 10, close, '2026-12-27T05:58:53Z', at('2026-12-27T13:50:00Z'), 100)).toBeNull();
    expect(rebalanceTarget(p, 10, pool, '2026-12-27T13:45:00Z', at('2026-12-27T13:50:00Z'), 100)).toBeNull();
  });

  it('settles a running scope where a launch would go (the pick is a fixed point of the move rule)', () => {
    const pool = [ics(), privat];
    const launch = selectForLaunch(p, pool, 95, t)!.id;
    // On the launch pick nothing moves; on the other account the scope moves to it.
    expect(rebalanceTarget(p, launch, pool, longAgo, t, 95)).toBeNull();
    expect(rebalanceTarget(p, privat.id, pool, longAgo, t, 95)?.id).toBe(launch);
  });
});

describe('reset-aware strategy (use expiring quota first)', () => {
  // These pin the walk through the soft and hard ceiling; the near-reset rule is off here and has
  // its own tests below (its default of 24 h would lift Wednesday's soft ceiling).
  const p = policy({ strategy: 'reset_aware', use_up_before_reset_hours: 0 });
  // Tuesday 10:00 UTC. Offsets are hours from then.
  const tuesday = Date.parse('2026-11-24T10:00:00Z');
  const inHours = (hours: number) => new Date(tuesday + hours * 3_600_000).toISOString();
  const dated = (id: number, score: number | null, weeklyResetsAt: string | null, patch: Partial<PolicyCandidate> = {}): PolicyCandidate => ({
    id,
    score,
    active: 0,
    lastSelectedAt: null,
    weeklyResetsAt,
    ...patch,
  });
  const ids = (accounts: PolicyCandidate[]) => accounts.map((a) => a.id);
  const idle = new Date(tuesday - 7_200_000).toISOString();
  const justBound = new Date(tuesday - 60_000).toISOString();

  // The operator's pool: one account reset two days ago, two are about to.
  const sunday = dated(1, 15, '2026-11-29T09:00:00Z'); // 119 h left, 85 % unused
  const wednesday = dated(2, 55, '2026-11-25T09:00:00Z'); // 23 h left, 45 % unused
  const thursday = dated(3, 70, '2026-11-26T09:00:00Z'); // 47 h left, 30 % unused
  const pool = [sunday, wednesday, thursday];

  it('stores and reads back; earlier stored policies parse unchanged', () => {
    expect(parseStoredPolicy(JSON.stringify({ strategy: 'reset_aware' }))).toMatchObject({ mode: 'auto', strategy: 'reset_aware', soft_ceiling: 90, hard_ceiling: 99 });
    const stored = { mode: 'auto', strategy: 'exhaust', spread: 'eng', soft_ceiling: 80, hard_ceiling: 95, min_dwell_minutes: 30 } as const;
    // A policy stored before pause rounds existed reads with pausing off.
    expect(parseStoredPolicy(JSON.stringify(stored))).toEqual({ ...stored, pause: 'off', pause_after_seconds: 120, pause_hold_seconds: 90, use_up_before_reset_hours: 24, reserve_release_hours: 24, reserve_floor_percent: 3, spread_points: 10 });
    expect(parseStoredPolicy(JSON.stringify({ ...stored, pause: 'on', pause_hold_seconds: 301 })).pause).toBe('off');
    expect(parseStoredPolicy(JSON.stringify({ ...stored, pause: 'on', pause_after_seconds: 0, pause_hold_seconds: 30 }))).toMatchObject({ pause: 'on', pause_after_seconds: 0, pause_hold_seconds: 30, strategy: 'exhaust' });
    expect(parseStoredPolicy(JSON.stringify({ ...DEFAULT_ACCOUNT_POLICY }))).toEqual({ ...DEFAULT_ACCOUNT_POLICY, spread_points: 20 });
    expect(parseStoredPolicy(JSON.stringify({ strategy: 'soonest' })).strategy).toBe('balanced');
  });

  it('reads the reserve floor: 3 points unless stored, 0 to 20', () => {
    expect(parseStoredPolicy(null).reserve_floor_percent).toBe(3);
    expect(parseStoredPolicy(JSON.stringify({ reserve_floor_percent: 0 })).reserve_floor_percent).toBe(0);
    expect(parseStoredPolicy(JSON.stringify({ reserve_floor_percent: 20 })).reserve_floor_percent).toBe(20);
    // Out of range or not a whole number: the stored policy is unreadable and the default holds.
    expect(parseStoredPolicy(JSON.stringify({ reserve_floor_percent: 21 }))).toEqual({ ...DEFAULT_ACCOUNT_POLICY, spread_points: 20 });
    expect(parseStoredPolicy(JSON.stringify({ reserve_floor_percent: 2.5 }))).toEqual({ ...DEFAULT_ACCOUNT_POLICY, spread_points: 20 });
  });

  it('Wed/Thu/Sun: uses the account closest to its weekly reset first, the fresh one last', () => {
    expect(ids(resetAwareOrder(p, pool, tuesday))).toEqual([2, 3, 1]);
    expect(selectForLaunch(p, pool, 95, tuesday)?.id).toBe(2);
    // The other strategies both start on the account that was reset two days ago.
    expect(selectForLaunch(policy(), pool, 95, tuesday)?.id).toBe(1);
    expect(selectForLaunch(policy({ strategy: 'exhaust' }), pool, 95, tuesday)?.id).toBe(1);
    // A running scope on the fresh account moves to the expiring one after its dwell.
    expect(rebalanceTarget(p, 1, pool, idle, tuesday)?.id).toBe(2);
    expect(rebalanceTarget(p, 2, pool, idle, tuesday)).toBeNull();
  });

  it('Wed/Thu/Sun: walks the pool in reset order as accounts fill, then to the hard ceiling', () => {
    const filled = (wed: number, thu: number, sun: number) => [{ ...sunday, score: sun }, { ...wednesday, score: wed }, { ...thursday, score: thu }];
    // Wednesday reached the soft ceiling: Thursday is next, not the emptier Sunday.
    expect(selectForLaunch(p, filled(90, 70, 15), 95, tuesday)?.id).toBe(3);
    expect(rebalanceTarget(p, 2, filled(90, 70, 15), idle, tuesday)?.id).toBe(3);
    expect(selectForLaunch(p, filled(90, 90, 15), 95, tuesday)?.id).toBe(1);
    // Everything past the soft ceiling: back to the earliest reset, up to the hard ceiling.
    expect(selectForLaunch(p, filled(92, 91, 90), 95, tuesday)?.id).toBe(2);
    expect(selectForLaunch(p, filled(99, 91, 90), 95, tuesday)?.id).toBe(3);
    // Nothing below the hard ceiling: the least used account, as exhaust does.
    expect(selectForLaunch(p, filled(100, 99, 100), 95, tuesday)?.id).toBe(3);
  });

  it('Wed/Thu/Sun: after Wednesday resets, Thursday is first and Wednesday last', () => {
    const afterReset = Date.parse('2026-11-25T09:05:00Z');
    const fresh = [sunday, dated(2, 1, '2026-12-02T09:00:00Z'), thursday];
    expect(ids(resetAwareOrder(p, fresh, afterReset))).toEqual([3, 1, 2]);
    expect(rebalanceTarget(p, 2, fresh, idle, afterReset)?.id).toBe(3);
    // Before the first reading of the new window arrives the old reset has
    // passed: the deadline is unknown, which already sorts the account last.
    const stale = [sunday, dated(2, null, '2026-11-25T09:00:00Z'), thursday];
    expect(ids(resetAwareOrder(p, stale, afterReset))).toEqual([3, 1, 2]);
    expect(selectForLaunch(p, stale, 95, afterReset)?.id).toBe(3);
    expect(rebalanceTarget(p, 2, stale, idle, afterReset)?.id).toBe(3);
  });

  it('orders by reset, not by the burn rate an account would need', () => {
    // 5 % to the ceiling in 10 h needs 0.5 %/h, 80 % in 12 h needs 6.7 %/h. Using
    // the faster-burning account first would let the small early remainder expire.
    const early = dated(1, 85, inHours(10));
    const late = dated(2, 10, inHours(12));
    expect(ids(resetAwareOrder(p, [late, early], tuesday))).toEqual([1, 2]);
    // In the operator's pool Sunday needs 0.71 %/h and Thursday 0.64 %/h; Thursday still goes first.
    expect(ids(resetAwareOrder(p, [sunday, thursday], tuesday))).toEqual([3, 1]);
  });

  it('skips an expiring account whose 5-hour window is full and returns when it recovers', () => {
    // The score is max(5 h, weekly): 92 here comes from the short window.
    const saturated = [sunday, { ...wednesday, score: 92 }, thursday];
    expect(selectForLaunch(p, saturated, 95, tuesday)?.id).toBe(3);
    expect(rebalanceTarget(p, 2, saturated, idle, tuesday)?.id).toBe(3);
    // The short window reset: the scope returns, but only after its dwell.
    expect(rebalanceTarget(p, 3, pool, justBound, tuesday)).toBeNull();
    expect(rebalanceTarget(p, 3, pool, idle, tuesday)?.id).toBe(2);
  });

  it('never treats a missing or stale reset as urgent', () => {
    const noReset = dated(4, 40, null);
    const passed = dated(5, 40, inHours(-1));
    const garbage = dated(6, 40, 'next week');
    const tooFar = dated(7, 40, inHours(24 * 30));
    expect(ids(resetAwareOrder(p, [noReset, passed, garbage, tooFar, sunday], tuesday))).toEqual([1, 4, 5, 6, 7]);
    // Unknown deadlines among themselves fall back to the least used account.
    expect(ids(resetAwareOrder(p, [dated(8, 60, null), dated(9, 20, null), sunday], tuesday))).toEqual([1, 9, 8]);
    // A running scope never moves towards an account whose reset is not proven.
    expect(rebalanceTarget(p, 1, [sunday, noReset, passed, garbage, tooFar], idle, tuesday)).toBeNull();
  });

  it('gives a never-measured idle account one launch, but not one whose reset has passed', () => {
    const unmeasured = dated(4, null, null);
    expect(selectForLaunch(p, [...pool, unmeasured], 95, tuesday)?.id).toBe(4);
    // Already tried within the last ten minutes or busy: no second trial.
    expect(selectForLaunch(p, [...pool, { ...unmeasured, lastSelectedAt: justBound }], 95, tuesday)?.id).toBe(2);
    expect(selectForLaunch(p, [...pool, { ...unmeasured, active: 1 }], 95, tuesday)?.id).toBe(2);
    // Reset passed, no reading since: a new window, saved for last without a trial.
    const justReset = dated(5, null, inHours(-3));
    expect(selectForLaunch(p, [...pool, justReset], 95, tuesday)?.id).toBe(2);
    expect(ids(resetAwareOrder(p, [...pool, justReset], tuesday))).toEqual([2, 3, 1, 5]);
    // An unmeasured account is never the target of a voluntary move.
    expect(rebalanceTarget(p, 2, [...pool, unmeasured], idle, tuesday)).toBeNull();
  });

  it('falls back to the balanced launch when no weekly reset is known at all', () => {
    const blind = [acct(1, 40), acct(2, 20, 1), acct(3, 22)];
    expect(selectForLaunch(p, blind, 95, tuesday)?.id).toBe(selectForLaunch(policy(), blind, 95, tuesday)?.id);
    expect(selectForLaunch(p, blind, 95, tuesday)?.id).toBe(3);
    // Unmeasured pools (an engine that reports no usage) keep their trial rotation.
    expect(selectForLaunch(p, [acct(1, null, 1), acct(2, null)], 95, tuesday)?.id).toBe(2);
  });

  it('without reset data a running scope only moves at a ceiling, never by the band', () => {
    // 60 points apart would move under balanced; here nothing proves an earlier reset.
    expect(rebalanceTarget(policy(), 1, [acct(1, 70), acct(2, 10)], idle, tuesday)?.id).toBe(2);
    expect(rebalanceTarget(p, 1, [acct(1, 70), acct(2, 10)], idle, tuesday)).toBeNull();
    expect(rebalanceTarget(p, 1, [acct(1, 90), acct(2, 10)], idle, tuesday)?.id).toBe(2);
    expect(rebalanceTarget(p, 1, [acct(1, 99), acct(2, 95)], idle, tuesday)?.id).toBe(2);
  });

  it('keeps an unlimited account behind every expiring one', () => {
    // Callers pass score 0 and no reset for unlimited quota.
    const unlimited = dated(4, 0, null);
    expect(ids(resetAwareOrder(p, [unlimited, ...pool], tuesday))).toEqual([2, 3, 1, 4]);
    expect(selectForLaunch(p, [unlimited, ...pool], 95, tuesday)?.id).toBe(2);
    expect(rebalanceTarget(p, 2, [unlimited, ...pool], idle, tuesday)).toBeNull();
  });

  it('never picks a blocked or full account, however close its reset', () => {
    // An emulation-blocked account is scored 100.
    const blocked = dated(4, 100, inHours(2));
    expect(selectForLaunch(p, [...pool, blocked], 95, tuesday)?.id).toBe(2);
    expect(rebalanceTarget(p, 2, [...pool, blocked], idle, tuesday)).toBeNull();
    // A scope on it leaves at once, dwell or not.
    expect(rebalanceTarget(p, 4, [...pool, blocked], justBound, tuesday, 95)?.id).toBe(2);
  });

  it('uses its own hard ceiling for the immediate move, not the fleet limit', () => {
    const at = (score: number) => [{ ...wednesday, score }, thursday, sunday];
    // 97 is past the fleet limit of 95 but below the hard ceiling of 99. It is past the soft
    // ceiling, so a move to an account below that (Thursday, 70) skips the dwell.
    expect(rebalanceTarget(p, 2, at(97), justBound, tuesday, 95)?.id).toBe(3);
    expect(rebalanceTarget(p, 2, at(97), idle, tuesday, 95)?.id).toBe(3);
    // Every other account at or past the soft ceiling too: the dwell holds.
    const full = [{ ...wednesday, score: 97 }, { ...thursday, score: 92 }, { ...sunday, score: 91 }];
    expect(rebalanceTarget(p, 2, full, justBound, tuesday, 95)).toBeNull();
    expect(rebalanceTarget(p, 2, at(99), justBound, tuesday, 95)?.id).toBe(3);
    // Nothing else below the hard ceiling: stay.
    expect(rebalanceTarget(p, 2, [{ ...wednesday, score: 99 }, { ...thursday, score: 99 }], justBound, tuesday, 95)).toBeNull();
  });

  it('moves a running scope only when the cache rebuild is worth it', () => {
    const on = (current: PolicyCandidate, target: PolicyCandidate) => rebalanceTarget(p, current.id, [current, target], idle, tuesday);
    const current = dated(1, 30, inHours(48));
    // Resets less than an hour apart are the same deadline.
    expect(on(current, dated(2, 30, inHours(47.5)))).toBeNull();
    expect(on(current, dated(2, 30, inHours(47)))?.id).toBe(2);
    // A later reset never attracts a scope, however empty the account.
    expect(on(current, dated(2, 0, inHours(72)))).toBeNull();
    // The target needs five points of room below the soft ceiling.
    expect(on(current, dated(2, 86, inHours(20)))).toBeNull();
    expect(on(current, dated(2, 85, inHours(20)))?.id).toBe(2);
    // A reset within 30 minutes no longer pulls a running scope over ...
    expect(on(current, dated(2, 30, inHours(0.4)))).toBeNull();
    expect(on(current, dated(2, 30, inHours(0.6)))?.id).toBe(2);
    // ... but a launch, which has no cache to lose, still takes it.
    expect(selectForLaunch(p, [current, dated(2, 30, inHours(0.4))], 95, tuesday)?.id).toBe(2);
    // A scope already on the expiring account stays until the reset.
    expect(on(dated(1, 30, inHours(0.1)), dated(2, 30, inHours(47)))).toBeNull();
    // The earliest account fails a guard: the next earlier one is still taken.
    expect(rebalanceTarget(p, 1, [current, dated(2, 30, inHours(0.4)), dated(3, 30, inHours(24))], idle, tuesday)?.id).toBe(3);
  });

  it('does not oscillate: after a move the old account does not pull the scope back', () => {
    // Wednesday hit the soft ceiling, the scope moved to Thursday.
    const accounts = [{ ...wednesday, score: 90 }, thursday, sunday];
    expect(rebalanceTarget(p, 2, accounts, idle, tuesday)?.id).toBe(3);
    expect(rebalanceTarget(p, 3, accounts, idle, tuesday)).toBeNull();
    // Past the soft ceiling everywhere, the scope returns only with room below the hard ceiling.
    const full = (wed: number) => [{ ...wednesday, score: wed }, { ...thursday, score: 91 }, { ...sunday, score: 92 }];
    expect(rebalanceTarget(p, 3, full(95), idle, tuesday)).toBeNull();
    expect(rebalanceTarget(p, 3, full(94), idle, tuesday)?.id).toBe(2);
  });

  it('manual mode ignores the strategy', () => {
    const manual = policy({ mode: 'manual', strategy: 'reset_aware' });
    expect(rebalanceTarget(manual, 1, pool, idle, tuesday)).toBeNull();
    // Launches go to the account with the most headroom, as in every manual pool.
    expect(selectForLaunch(manual, pool, 95, tuesday)?.id).toBe(1);
  });

  it('explains the reset-aware pick in the pool recommendation', () => {
    // poolRecommendation reads the clock, so these resets are relative to it.
    const soon = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
    const view = (id: number, score: number | null, hours: number | null) => ({ id, label: `acct${id}`, score, usable: true, weeklyResetsAt: hours === null ? null : soon(hours) });
    const accounts = [view(1, 92, 100), view(2, 40, 9), view(3, 10, 120)];
    const planned = poolRecommendation(p, accounts[0]!, accounts, 85, 95, true, 2);
    expect(planned).toMatchObject({ action: 'switch', account_id: 2 });
    expect(planned.message).toContain('moves this session to acct2 (its weekly quota resets in 9 h, the soonest with room) while it runs');
    // Nothing planned yet (dwell): the message names where the session will go.
    const waiting = poolRecommendation(p, accounts[0]!, accounts, 85, 95, true, null);
    expect(waiting).toMatchObject({ action: 'continue', account_id: null });
    expect(waiting.message).toContain('before the limit, to acct2 (its weekly quota resets in 9 h, the soonest with room).');
    // Other strategies and accounts without a proven reset keep the plain wording.
    expect(poolRecommendation(policy(), accounts[0]!, accounts, 85, 95, true, 2).message).not.toContain('weekly quota');
    const blind = [view(1, 92, null), view(2, 40, null)];
    expect(poolRecommendation(p, blind[0]!, blind, 85, 95, true, 2).message).toContain('moves this session to acct2 while it runs');
    // The operator's case: the bound account is the fresh one at 15 %, far below any
    // warning, and the session still moves. The message says it is for the reset.
    const fresh = [view(1, 15, 119), view(2, 55, 23), view(3, 70, 47)];
    const early = poolRecommendation(p, fresh[0]!, fresh, 85, 95, true, 2);
    expect(early).toMatchObject({ action: 'continue', account_id: null });
    expect(early.message).toBe('Account acct1 is at 15%. The pool policy moves this session to acct2 while it runs: its weekly quota resets in 23 h, the soonest with room; keep working.');
    // No move planned, another strategy or an engine without live switching: the plain line.
    expect(poolRecommendation(p, fresh[0]!, fresh, 85, 95, true, null).message).toBe('Account acct1 is at 15%.');
    expect(poolRecommendation(policy(), fresh[0]!, fresh, 85, 95, true, 2).message).toBe('Account acct1 is at 15%.');
    expect(poolRecommendation(p, fresh[0]!, fresh, 85, 95, false, 2).message).toBe('Account acct1 is at 15%.');
    // The headroom verdict uses the hard ceiling: 97 still counts while 99 pauses.
    expect(poolRecommendation(p, view(1, 99, 5), [view(1, 99, 5), view(2, 97, 9)], 85, 95, true, null).action).toBe('continue');
    expect(poolRecommendation(p, view(1, 99, 5), [view(1, 99, 5), view(2, 99, 9)], 85, 95, true, null).action).toBe('pause');
  });
});

describe('account drains in the distribution policy', () => {
  const day = 86_400_000;
  const strategies = ['balanced', 'exhaust', 'reset_aware'] as const;
  const drain = (account_id: number, patch: Partial<PolicyDrain> = {}): PolicyDrain => ({
    account_id,
    target_percent: 95,
    pull: false,
    state: 'active',
    started_at: '2026-11-26T09:00:00Z',
    ...patch,
  });
  /** Account `id` with its score (max of both windows) and its weekly window as scored. */
  const c = (id: number, score: number | null, weekly: number | null, resetInDays = 3, active = 0): PolicyCandidate => ({
    id,
    score,
    weekly,
    active,
    lastSelectedAt: null,
    weeklyResetsAt: new Date(now + resetInDays * day).toISOString(),
  });
  const drained = (patch: Partial<AccountPolicy>, drains: PolicyDrain[]) => policy({ ...patch, drains });
  const modes = [
    ...strategies.map((strategy) => ({ strategy, mode: 'auto' as const })),
    { strategy: 'balanced' as const, mode: 'manual' as const },
  ];

  it('gives every launch to the open drained account, in every strategy and under the manual policy', () => {
    for (const m of modes) {
      // Account 2 is the most used and resets last: no strategy would pick it on its own.
      const p = drained(m, [drain(2)]);
      expect(selectForLaunch(p, [c(1, 10, 10, 1), c(2, 70, 70, 6), c(3, 5, 5, 2)], 95, now)?.id, `${m.mode}/${m.strategy}`).toBe(2);
    }
  });

  it('holds a scope on the open drained account against spread, exhaust and reset-aware moves', () => {
    for (const strategy of strategies) {
      const p = drained({ strategy }, [drain(1)]);
      // 92 vs 5: far beyond the band, above the soft ceiling, and 2 resets earlier.
      expect(rebalanceTarget(p, 1, [c(1, 92, 92, 6), c(2, 5, 5, 1)], longAgo, now, 95), strategy).toBeNull();
    }
  });

  it('still lets the hand-over ceiling move a scope off a drained account that waits for its 5-hour window', () => {
    // Weekly 60 is below the target, but the 5-hour window is full: not open.
    const p = drained({}, [drain(1)]);
    expect(rebalanceTarget(p, 1, [c(1, 100, 60), c(2, 10, 10)], longAgo, now, 95)?.id).toBe(2);
    expect(selectForLaunch(p, [c(1, 100, 60), c(2, 10, 10)], 95, now)?.id).toBe(2);
  });

  it('returns the scopes of a drain at its target at once, without the dwell, in every strategy and under manual', () => {
    const justBound = new Date(now - 60_000).toISOString();
    for (const m of modes) {
      const p = drained(m, [drain(1, { target_percent: 80 })]);
      const move = rebalanceMove(p, 1, [c(1, 81, 81), c(2, 40, 40), c(3, 20, 20)], justBound, now, 95);
      expect(move?.reason, `${m.mode}/${m.strategy}`).toBe('drain');
      expect([2, 3]).toContain(move?.target.id);
      // A latched return needs no reading at the target.
      const latched = drained(m, [drain(1, { state: 'returning' })]);
      expect(rebalanceMove(latched, 1, [c(1, 50, 50), c(2, 40, 40)], justBound, now, 95)).toMatchObject({ reason: 'drain', target: { id: 2 } });
    }
  });

  it('keeps a returning scope where it is when no other account has headroom, and never sends it to another finished drain', () => {
    const p = drained({}, [drain(1, { target_percent: 80 }), drain(2, { state: 'returning' })]);
    expect(rebalanceTarget(p, 1, [c(1, 85, 85), c(2, 60, 60), c(3, 99, 60)], longAgo, now, 95)).toBeNull();
    expect(rebalanceTarget(p, 1, [c(1, 85, 85), c(2, 60, 60), c(3, 30, 30)], longAgo, now, 95)?.id).toBe(3);
  });

  it('does not pick a finished drain for a launch or a strategy move while another account remains', () => {
    for (const strategy of strategies) {
      // A target of 60 lies below every strategy threshold; the account must not bounce back.
      const p = drained({ strategy }, [drain(2, { target_percent: 60 })]);
      expect(selectForLaunch(p, [c(1, 75, 75, 2), c(2, 61, 61, 1)], 95, now)?.id, strategy).toBe(1);
      expect(rebalanceTarget(p, 1, [c(1, 99, 75, 2), c(2, 61, 61, 1), c(3, 90, 90, 3)], longAgo, now, 95)?.id, strategy).not.toBe(2);
      // Alone, it is still better than nothing.
      expect(selectForLaunch(p, [c(2, 61, 61)], 95, now)?.id).toBe(2);
    }
  });

  it('pulls a running scope onto the drained account only with room, after the dwell and when nobody moved it explicitly', () => {
    const started = '2026-11-26T09:00:00Z';
    const p = drained({}, [drain(2, { pull: true, started_at: started })]);
    const pool = [c(1, 30, 30), c(2, 50, 50)];
    expect(rebalanceMove(p, 1, pool, longAgo, now, 95)).toMatchObject({ reason: 'drain', target: { id: 2 } });
    // Within the dwell.
    expect(rebalanceTarget(p, 1, pool, new Date(now - 60_000).toISOString(), now, 95)).toBeNull();
    // Less than 5 points of room below the target.
    expect(rebalanceTarget(p, 1, [c(1, 30, 30), c(2, 91, 91)], longAgo, now, 95)).toBeNull();
    // Moved there by an operator after the drain began: never pulled back.
    const after = '2026-11-26T09:30:00Z';
    for (const reason of ['admin', 'host', 'agent']) expect(rebalanceTarget(p, 1, pool, after, now, 95, reason), reason).toBeNull();
    // A policy move, or an explicit one before the drain, does not count.
    expect(rebalanceTarget(p, 1, pool, after, now, 95, 'policy')?.id).toBe(2);
    expect(rebalanceTarget(p, 1, pool, '2026-11-26T08:30:00Z', now, 95, 'admin')?.id).toBe(2);
    // Every drain pulls (2026-11-30): a stored `pull: false` is not read. Under manual the pull still happens.
    expect(rebalanceMove(drained({}, [drain(2)]), 1, pool, longAgo, now, 95)).toMatchObject({ reason: 'drain', target: { id: 2 } });
    expect(rebalanceTarget(drained({ mode: 'manual' }, [drain(2, { pull: true })]), 1, pool, longAgo, now, 95)?.id).toBe(2);
  });

  it('pulls a scope inside its dwell when it was bound before the operator started or changed the drain', () => {
    const pool = [c(1, 30, 30), c(2, 50, 50)];
    const justBound = new Date(now - 60_000).toISOString();
    // Changed after the scope was bound: the operator's instruction is not held by the dwell.
    const changed = drained({}, [drain(2, { pull: true, started_at: longAgo, changed_at: new Date(now - 30_000).toISOString() })]);
    expect(rebalanceMove(changed, 1, pool, justBound, now, 95)).toMatchObject({ reason: 'drain', target: { id: 2 } });
    // Bound after the last change: the dwell holds.
    const earlier = drained({}, [drain(2, { pull: true, started_at: longAgo, changed_at: new Date(now - 120_000).toISOString() })]);
    expect(rebalanceMove(earlier, 1, pool, justBound, now, 95)).toBeNull();
  });

  it('labels a strategy move onto an open drain `drain`, and any other strategy move `policy`', () => {
    // The bound account left the pool: the best account is the open drain.
    const p = drained({}, [drain(2)]);
    expect(rebalanceMove(p, 9, [c(1, 10, 10), c(2, 50, 50)], longAgo, now, 95)).toMatchObject({ reason: 'drain', target: { id: 2 } });
    // At the ceiling: the policy's pick is the open drain.
    expect(rebalanceMove(p, 1, [c(1, 96, 96), c(2, 50, 50)], longAgo, now, 95)).toMatchObject({ reason: 'drain', target: { id: 2 } });
    // Without a drain the same moves are the strategy's.
    expect(rebalanceMove(policy(), 1, [c(1, 96, 96), c(2, 50, 50)], longAgo, now, 95)).toMatchObject({ reason: 'policy', target: { id: 2 } });
  });

  describe('a scope that must leave its account at the soft ceiling', () => {
    const hour = 3_600_000;
    const justBound = new Date(now - 60_000).toISOString();
    // Production on 2026-11-30: reset_aware, soft 95, hard 100, dwell 15. Bay (8) is bound at 95 %,
    // Cod (9) is drained to 100 % past the ceiling at 95 % with its weekly reset in 11 h, Private (1) is at 1 %.
    const prod = (drains: PolicyDrain[]) =>
      drained({ strategy: 'reset_aware', soft_ceiling: 95, hard_ceiling: 100, min_dwell_minutes: 15 }, drains);
    const ics = drain(9, { target_percent: 100, past_ceiling: true });
    const at = (id: number, score: number, resetInHours: number, active = 0): PolicyCandidate => ({
      ...c(id, score, score, 0, active),
      weeklyResetsAt: new Date(now + resetInHours * hour).toISOString(),
    });
    const pool = [at(8, 95, 30, 4), at(9, 95, 11), at(1, 1, 6 * 24)];

    it('goes to the open drain, as the recommendation says, inside the dwell or after it', () => {
      const p = prod([ics]);
      for (const boundAt of [longAgo, justBound])
        expect(rebalanceMove(p, 8, pool, boundAt, now, 100), boundAt).toMatchObject({ reason: 'drain', target: { id: 9 } });
      const view = (a: PolicyCandidate) => ({ id: a.id, label: `a${a.id}`, score: a.score, usable: true, weekly: a.weekly, weeklyResetsAt: a.weeklyResetsAt });
      expect(poolHeadroomTarget(p, pool.map(view), 8, 100)?.id).toBe(9);
      const planned = rebalanceTarget(p, 8, pool, longAgo, now, 100)?.id ?? null;
      expect(poolRecommendation(p, view(pool[0]!), pool.map(view), 85, 100, true, planned)).toMatchObject({ action: 'switch', account_id: 9 });
    });

    it('goes to the open drain in every strategy, and to the strategy pick without one', () => {
      for (const strategy of strategies) {
        const p = drained({ strategy, soft_ceiling: 90, hard_ceiling: 99 }, [drain(3, { target_percent: 95 })]);
        const spread = [c(1, 92, 92, 3), c(2, 10, 10, 1), c(3, 80, 80, 2)];
        expect(rebalanceMove(p, 1, spread, longAgo, now, 95), strategy).toMatchObject({ reason: 'drain', target: { id: 3 } });
      }
      // No drain: the soft-ceiling move goes to Cod, whose weekly reset is 11 h away, so its last
      // 5 points are used before they expire (use_up_before_reset_hours, 2026-12-14); with that
      // rule off it goes to Private, the account below the soft ceiling.
      expect(rebalanceMove(prod([]), 8, pool, longAgo, now, 100)).toMatchObject({ reason: 'policy', target: { id: 9 } });
      expect(rebalanceMove({ ...prod([]), use_up_before_reset_hours: 0 }, 8, pool, longAgo, now, 100)).toMatchObject({ reason: 'policy', target: { id: 1 } });
      // A drain without room (at its target) is no target: the strategy decides.
      expect(rebalanceMove({ ...prod([drain(9, { target_percent: 95 })]), use_up_before_reset_hours: 0 }, 8, pool, longAgo, now, 100)).toMatchObject({ reason: 'policy', target: { id: 1 } });
    });

    it('prefers the open drain only with room for a running scope, else the strategy pick (report 2026-12-09)', () => {
      // Bay (9) is drained to 100 % past the ceiling but already at 98 % weekly; Private (1) is at 30 %.
      const nearlyFull = [at(8, 96, 30, 4), at(9, 98, 11), at(1, 30, 6 * 24)];
      const p = prod([ics]);
      // Rule 2b (bound at the soft ceiling) and the hard-ceiling move go to Private, not onto 2 points of room.
      expect(rebalanceMove(p, 8, nearlyFull, longAgo, now, 100)).toMatchObject({ reason: 'policy', target: { id: 1 } });
      expect(rebalanceMove(p, 8, [at(8, 100, 30, 4), at(9, 98, 11), at(1, 30, 6 * 24)], longAgo, now, 100)).toMatchObject({ target: { id: 1 } });
      const view = (a: PolicyCandidate) => ({ id: a.id, label: `a${a.id}`, score: a.score, usable: true, weekly: a.weekly, weeklyResetsAt: a.weeklyResetsAt });
      expect(poolHeadroomTarget(p, nearlyFull.map(view), 8, 100)?.id).toBe(1);
      // With exactly the pull's room (95 of 100) the drain still wins, as does a launch at any room.
      expect(rebalanceMove(p, 8, [at(8, 96, 30, 4), at(9, 95, 11), at(1, 30, 6 * 24)], longAgo, now, 100)).toMatchObject({ reason: 'drain', target: { id: 9 } });
      expect(selectForLaunch(p, nearlyFull, 100, now)?.id).toBe(9);
    });

    it('pulls a scope below the soft ceiling onto every drain once its dwell allows, stored pull or not', () => {
      // The live Cod drain was stored with `pull: false`; every drain pulls since 2026-11-30.
      const p = prod([{ ...ics, pull: false }]);
      const fromPrivate = [at(1, 1, 6 * 24), at(9, 95, 11), at(8, 95, 30, 4)];
      expect(rebalanceMove(p, 1, fromPrivate, longAgo, now, 100)).toMatchObject({ reason: 'drain', target: { id: 9 } });
      // Inside the dwell (bound after the drain's last change) it waits.
      expect(rebalanceMove(p, 1, fromPrivate, justBound, now, 100)).toBeNull();
      // Without 5 points of room below the drain's ceiling nothing is pulled: the strategy decides.
      const e = drained({ strategy: 'exhaust' }, [drain(3, { target_percent: 95 })]);
      expect(rebalanceMove(e, 1, [c(1, 92, 92), c(2, 91, 91), c(3, 93, 93)], longAgo, now, 95)).toBeNull();
    });
  });

  describe('a stopped drain handing its scopes back', () => {
    const stoppedAt = new Date(now - 60_000).toISOString();
    const until = new Date(now + 14 * 60_000).toISOString();
    const handedBack = (patch: Partial<AccountPolicy> = {}) => policy({ ...patch, hand_backs: [{ account_id: 1, pull: true, ended_at: stoppedAt, until }] });

    it('moves the scopes bound before the stop at once, without the dwell, also under manual', () => {
      const justBound = new Date(now - 5 * 60_000).toISOString();
      for (const m of modes) {
        const move = rebalanceMove(handedBack(m), 1, [c(1, 20, 20, 1), c(2, 40, 40), c(3, 30, 30)], justBound, now, 95);
        expect(move?.reason, `${m.mode}/${m.strategy}`).toBe('drain');
        expect([2, 3]).toContain(move?.target.id);
      }
      // A scope that came to the account after the stop is not handed back.
      expect(rebalanceMove(handedBack({ mode: 'manual' }), 1, [c(1, 20, 20, 1), c(2, 40, 40)], new Date(now - 30_000).toISOString(), now, 95)).toBeNull();
      // Nowhere else to go: it stays.
      expect(rebalanceMove(handedBack(), 1, [c(1, 20, 20, 1), c(2, 99, 99)], justBound, now, 95)).toBeNull();
    });

    it('takes no move or launch onto the account for one dwell period, so reset-aware does not bounce the scope back', () => {
      const p = handedBack({ strategy: 'reset_aware' });
      // Account 1 resets first: reset-aware would move the scope on 2 there, and give it launches.
      const pool = [c(1, 20, 20, 1), c(2, 40, 40, 3)];
      expect(rebalanceMove(p, 2, pool, longAgo, now, 95)).toBeNull();
      expect(selectForLaunch(p, pool, 95, now)?.id).toBe(2);
      // After the period the strategy is free again.
      const later = now + 15 * 60_000;
      expect(rebalanceMove(p, 2, pool, longAgo, later, 95)).toMatchObject({ reason: 'policy', target: { id: 1 } });
      // Alone, the account still takes a launch.
      expect(selectForLaunch(p, [c(1, 20, 20, 1)], 95, now)?.id).toBe(1);
    });
  });

  it('takes several drains in the order of their weekly resets, then by ID', () => {
    const p = drained({}, [drain(2), drain(3), drain(4)]);
    expect(selectForLaunch(p, [c(1, 0, 0), c(2, 40, 40, 5), c(3, 40, 40, 2), c(4, 40, 40, 5)], 95, now)?.id).toBe(3);
    expect(selectForLaunch(p, [c(1, 0, 0), c(2, 40, 40, 5), c(4, 40, 40, 5)], 95, now)?.id).toBe(2);
  });

  describe('a drain to 100 % (past the ceiling)', () => {
    // Reset-aware with a hard ceiling of 96, as in production on 2026-11-29.
    const full = (patch: Partial<PolicyDrain> = {}) => drained({ strategy: 'reset_aware', hard_ceiling: 96 }, [drain(2, { target_percent: 100, past_ceiling: true, ...patch })]);

    it('is allowed only where a refused session goes on by itself: Claude under the auto policy', () => {
      expect(fullDrainAllowed('claude', { mode: 'auto' })).toBe(true);
      expect(fullDrainAllowed('claude', { mode: 'manual' })).toBe(false);
      for (const engine of ['codex', 'grok', 'kimi'] as const) expect(fullDrainAllowed(engine, { mode: 'auto' }), engine).toBe(false);
      const stored = (engine: 'claude' | 'codex') => ({ account_id: 2, engine, target_percent: 100, pull: false, state: 'active' as const, started_at: '2026-11-26T09:00:00Z',
        started_by: null, changed_at: '2026-11-26T09:00:00Z', long_resets_at: '2026-11-29T09:00:00Z', until: '2026-11-29T09:00:00Z', ended_at: null, ended_reason: null });
      expect(withDrains(policy(), [stored('claude')]).drains?.[0]?.past_ceiling).toBe(true);
      expect(withDrains(policy({ mode: 'manual' }), [stored('claude')]).drains?.[0]).not.toHaveProperty('past_ceiling');
      expect(withDrains(policy(), [stored('codex')]).drains?.[0]).not.toHaveProperty('past_ceiling');
    });

    it('keeps its account taking launches and holding its scopes past the ceiling, until 100', () => {
      const p = full();
      expect(accountCeiling(p, 2, 96)).toBe(100);
      expect(accountCeiling(p, 1, 96)).toBe(96);
      expect(selectForLaunch(p, [c(1, 10, 10), c(2, 98, 98)], 95, now)?.id).toBe(2);
      expect(rebalanceTarget(p, 2, [c(1, 10, 10), c(2, 99, 99)], longAgo, now, 95)).toBeNull();
      // At 100 in either window the account is full: launches and the scope go elsewhere.
      expect(selectForLaunch(p, [c(1, 10, 10), c(2, 100, 97)], 95, now)?.id).toBe(1);
      expect(rebalanceTarget(p, 2, [c(1, 10, 10), c(2, 100, 97)], longAgo, now, 95)?.id).toBe(1);
      // A scope on another account at the ceiling may move onto it.
      expect(rebalanceTarget(p, 1, [c(1, 97, 97), c(2, 98, 98)], longAgo, now, 95)?.id).toBe(2);
    });

    it('leaves the ceiling in force without past_ceiling, and once the drain is no longer active', () => {
      for (const p of [full({ past_ceiling: undefined }), full({ state: 'returning' })]) {
        expect(accountCeiling(p, 2, 96)).toBe(96);
        expect(selectForLaunch(p, [c(1, 10, 10), c(2, 98, 98)], 95, now)?.id).toBe(1);
      }
    });

    it('tells the agent on it to keep working past the ceiling', () => {
      const view = (id: number, score: number, weekly: number) => ({ id, label: `a${id}`, score, usable: true, weekly });
      const rec = poolRecommendation(full(), view(2, 98, 98), [view(1, 10, 10), view(2, 98, 98)], 85, 95, true, null);
      expect(rec).toMatchObject({ action: 'continue' });
      expect(rec.message).toContain('being drained to 100% weekly usage on purpose');
    });
  });

  it('tells an agent on an open drained account to keep working, not that its account is high', () => {
    const p = drained({}, [drain(1, { target_percent: 95 })]);
    const view = (id: number, score: number, weekly: number) => ({ id, label: `a${id}`, score, usable: true, weekly });
    const rec = poolRecommendation(p, view(1, 91, 91), [view(1, 91, 91), view(2, 10, 10)], 85, 95, true, null);
    expect(rec).toMatchObject({ action: 'continue', account_id: null, drain_target_percent: 95 });
    expect(rec.message).toContain('being drained to 95% weekly usage on purpose');
    const done = poolRecommendation(drained({}, [drain(1, { target_percent: 80 })]), view(1, 81, 81), [view(1, 81, 81), view(2, 10, 10)], 85, 95, true, 2);
    expect(done).toMatchObject({ action: 'switch', account_id: 2 });
    // The move back is planned: ACCOUNT/1 follows, so QUOTA/1 skips its warning here too.
    expect(done.drain_target_percent).toBe(80);
    // Reached without a planned move: no marker, the warning goes out.
    const stuck = poolRecommendation(drained({}, [drain(1, { target_percent: 80 })]), view(1, 81, 81), [view(1, 81, 81), view(2, 10, 10)], 85, 95, true, null);
    expect(stuck.drain_target_percent).toBeUndefined();
    expect(done.message).toContain('reached its drain target');
  });
});

describe('quota reserve', () => {
  it('adds the reserve to a known score, capped at 100, and leaves unknown and unlimited alone', () => {
    expect(reservedScore(70, 20)).toBe(90);
    expect(reservedScore(90, 20)).toBe(100);
    expect(reservedScore(null, 20)).toBeNull();
    expect(reservedScore(0, 20, true)).toBe(0);
    expect(reservedScore(70, 0)).toBe(70);
    expect([reservePercentOf(-3), reservePercentOf(51), reservePercentOf('x'), reservePercentOf(12.6)]).toEqual([0, 50, 0, 13]);
    expect(accountScore({ windows: [20, 70], unlimited: false, full: false, reserve: 20 })).toEqual({ used: 70, score: 90 });
    expect(accountScore({ windows: [20, 70], unlimited: false, full: true, reserve: 20 })).toEqual({ used: 100, score: 100 });
    expect(accountScore({ windows: [20, 70], unlimited: true, full: false, reserve: 20 })).toEqual({ used: 0, score: 0 });
    expect(accountScore({ windows: [null, null], unlimited: false, full: false, reserve: 20 })).toEqual({ used: null, score: null });
  });

  it('launches on the account below its ceiling once its reserve is added', () => {
    // #1 at 70 with 20 reserved scores 90 (over 85); #2 at 80 without one stays below.
    const pool: PolicyCandidate[] = [{ ...acct(1, 90), reserve: 20 }, acct(2, 80)];
    expect(selectForLaunch(policy(), pool, 85, now)?.id).toBe(2);
  });

  it('honours a soft preference only below the reserved ceiling, and always without a reserve', () => {
    const pool: PolicyCandidate[] = [{ ...acct(1, 90), reserve: 20 }, acct(2, 95)];
    expect(softPreference(policy(), pool, 1, 85)).toBeUndefined();
    expect(softPreference(policy(), pool, 1, 95)?.id).toBe(1);
    expect(softPreference(policy(), pool, 2, 85)?.id).toBe(2);
    expect(softPreference(policy(), pool, 9, 85)).toBeUndefined();
  });

  it('raises a past-ceiling drain to its target plus the reserve, so a reserved score still reaches the target', () => {
    const drain: PolicyDrain = { account_id: 1, target_percent: 80, pull: true, state: 'active', started_at: longAgo, changed_at: longAgo, past_ceiling: true, reserve: 20 };
    expect(drainCeiling(drain, 75)).toBe(100);
    expect(drainCeiling({ ...drain, reserve: 0 }, 75)).toBe(80);
    expect(drainCeiling({ ...drain, past_ceiling: false }, 75)).toBe(75);
  });

  it('tells the agent the raw usage and the reserve, never the reserved score', () => {
    const view = (id: number, used: number, reserve = 0) => ({ id, label: `acct${id}`, score: Math.min(100, used + reserve), used, reserve_percent: reserve, usable: true });
    const accounts = [view(1, 78, 20), view(2, 90)];
    const r = poolRecommendation(policy({ mode: 'manual' }), accounts[0]!, accounts, 85, 95, true, null);
    expect(r.message).toContain('78%');
    expect(r.message).toContain('20% reserved for the operator');
    expect(r.message).not.toContain('98%');
  });

  it('advises a pause when every account is at its reserve, naming the raw use', () => {
    const view = (id: number, used: number, reserve: number) => ({ id, label: `acct${id}`, score: Math.min(100, used + reserve), used, reserve_percent: reserve, usable: true });
    const accounts = [view(1, 80, 20), view(2, 76, 20)];
    const r = poolRecommendation(policy(), accounts[0]!, accounts, 85, 95, true, null);
    expect(r.action).toBe('pause');
    expect(r.message).toContain('80%');
    expect(r.message).not.toContain('100%');
  });
});

describe('reset-aware: use up an account near its weekly reset (use_up_before_reset_hours)', () => {
  // Production on 2026-12-14: soft 95, hard 100; ICS at 98 % and Buffies at 95 % reset tomorrow,
  // Private at 25 % in 6 days. New work went to Private and the last points of the others expired.
  const p = policy({ strategy: 'reset_aware', soft_ceiling: 95, hard_ceiling: 100 });
  const at = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
  const a = (id: number, score: number | null, resetIn: number | null) => ({ ...acct(id, score), weeklyResetsAt: resetIn === null ? null : at(resetIn) });

  it('defaults to 24 hours and accepts 0 to 72', () => {
    expect(parseStoredPolicy(null).use_up_before_reset_hours).toBe(24);
    expect(parseStoredPolicy(JSON.stringify({ use_up_before_reset_hours: 0 })).use_up_before_reset_hours).toBe(0);
    expect(parseStoredPolicy(JSON.stringify({ use_up_before_reset_hours: 72 })).use_up_before_reset_hours).toBe(72);
    // Out of range: the stored policy is unreadable and falls back to the default.
    expect(parseStoredPolicy(JSON.stringify({ strategy: 'reset_aware', use_up_before_reset_hours: 73 })).strategy).toBe('balanced');
  });

  it('a launch takes an account past the soft ceiling that resets within the window before a fresh one at 25 %', () => {
    // The production case: Buffies at 95 % resets tomorrow and takes new work before Private.
    expect(selectForLaunch(p, [a(1, 25, 144), a(2, 98, 20), a(3, 95, 20)], p.hard_ceiling, now)?.id).toBe(3);
    const q = { ...p, soft_ceiling: 90 };
    expect(selectForLaunch(q, [a(1, 25, 144), a(2, 93, 20)], q.hard_ceiling, now)?.id).toBe(2);
    // Among such accounts the earliest reset goes first.
    expect(selectForLaunch(q, [a(1, 25, 144), a(2, 93, 20), a(3, 92, 10)], q.hard_ceiling, now)?.id).toBe(3);
    // Off, or outside the window: the soft ceiling holds it back as before.
    expect(selectForLaunch({ ...q, use_up_before_reset_hours: 0 }, [a(1, 25, 144), a(2, 93, 20)], q.hard_ceiling, now)?.id).toBe(1);
    expect(selectForLaunch(q, [a(1, 25, 144), a(2, 93, 30)], q.hard_ceiling, now)?.id).toBe(1);
    expect(selectForLaunch({ ...q, use_up_before_reset_hours: 48 }, [a(1, 25, 144), a(2, 93, 30)], q.hard_ceiling, now)?.id).toBe(2);
  });

  it('a launch skips one with less than 5 points left while another account is below the hard ceiling', () => {
    // 97 % of 100 leaves 3 points: a session that cannot switch live would hit the provider limit
    // within minutes, so the launch goes to the account at 25 %, as a running scope would.
    expect(selectForLaunch(p, [a(1, 25, 144), a(2, 97, 20)], p.hard_ceiling, now)?.id).toBe(1);
    expect(selectForLaunch(p, [a(1, 25, 144), a(2, 97, 20), a(3, 96, 10)], p.hard_ceiling, now)?.id).toBe(1);
    // Nothing else below the hard ceiling: the few points are better than nothing, earliest reset first.
    expect(selectForLaunch(p, [a(1, 100, 144), a(2, 97, 20)], p.hard_ceiling, now)?.id).toBe(2);
    expect(selectForLaunch(p, [a(2, 97, 20), a(3, 96, 10)], p.hard_ceiling, now)?.id).toBe(3);
  });

  it('an account at the hard ceiling is still skipped', () => {
    expect(selectForLaunch(p, [a(1, 25, 144), a(2, 100, 20)], p.hard_ceiling, now)?.id).toBe(1);
    expect(resetAwareOrder(p, [a(2, 100, 2), a(1, 25, 144)], now).map((x) => x.id)).toEqual([1, 2]);
  });

  it('only a proven weekly reset counts, never a missing or implausible one', () => {
    expect(selectForLaunch(p, [a(1, 25, 144), a(2, 97, null)], p.hard_ceiling, now)?.id).toBe(1);
    // A reset in the past is no deadline.
    expect(selectForLaunch(p, [a(1, 25, 144), a(2, 97, -2)], p.hard_ceiling, now)?.id).toBe(1);
  });

  it('a running scope moves onto it once the dwell has passed', () => {
    const justBound = new Date(now - 60_000).toISOString();
    expect(rebalanceTarget(p, 1, [a(1, 25, 144), a(2, 95, 20)], longAgo, now)?.id).toBe(2);
    expect(rebalanceTarget(p, 1, [a(1, 25, 144), a(2, 95, 20)], justBound, now)).toBeNull();
    // Before the change the soft ceiling kept it out.
    expect(rebalanceTarget({ ...p, use_up_before_reset_hours: 0 }, 1, [a(1, 25, 144), a(2, 95, 20)], longAgo, now)).toBeNull();
    // Not onto a full account.
    expect(rebalanceTarget(p, 1, [a(1, 25, 144), a(2, 100, 20)], longAgo, now)).toBeNull();
    // Nor onto one with less than RESET_ROOM_POINTS (5) left below the hard ceiling: with soft 95 and
    // hard 100 that is 95 % exactly. A launch skips it too while another account has room (test above).
    expect(rebalanceTarget(p, 1, [a(1, 25, 144), a(2, 97, 20)], longAgo, now)).toBeNull();
    expect(rebalanceTarget({ ...p, soft_ceiling: 90 }, 1, [a(1, 25, 144), a(2, 94, 20)], longAgo, now)?.id).toBe(2);
  });

  it('a scope on it stays there past the soft ceiling instead of moving to a later reset', () => {
    expect(rebalanceTarget(p, 2, [a(1, 25, 144), a(2, 97, 20)], longAgo, now)).toBeNull();
    expect(rebalanceTarget({ ...p, use_up_before_reset_hours: 0 }, 2, [a(1, 25, 144), a(2, 97, 20)], longAgo, now)?.id).toBe(1);
  });
});

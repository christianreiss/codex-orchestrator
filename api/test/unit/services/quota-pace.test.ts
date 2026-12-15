import { describe, expect, it } from 'vitest';
import {
  HOUR_MS,
  buildEnginePace,
  paceBand,
  paceVerdict,
  simulatePool,
  splitHot,
  withBankedAction,
  type PaceAccountInput,
  type PaceInput,
  type SimAccount,
  type UsageRow,
} from '../../../src/services/quota-pace.js';
import { FLAT_24H_RATE } from '../../helpers/quota-pace-scenarios.js';

const NOW = Date.parse('2026-11-28T12:00:00Z');
const L = 168 * HOUR_MS;
const T = 95;
const at = (hours: number) => new Date(NOW + hours * HOUR_MS).toISOString();
const rows = (reset: number, ...points: Array<[hours: number, used: number]>): UsageRow[] =>
  points.map(([h, used]) => ({ at: NOW + h * HOUR_MS, used, resetsAt: NOW + reset * HOUR_MS }));

function account(
  id: number,
  label: string,
  used: number,
  resetIn: number,
  history: UsageRow[] | null,
  extra: Partial<PaceAccountInput> = {},
): PaceAccountInput {
  return {
    id,
    label,
    state: 'enabled',
    verification_state: 'verified',
    refresh_state: null,
    unlimited: false,
    plan: 'Max',
    sessions: 0,
    exhausted_until: null,
    long: { used_percent: used, resets_at: at(resetIn), limit_seconds: 604800, observed_at: at(-1 / 60), history },
    short: null,
    ...extra,
  };
}

/**
 * Section 2.5 of the design: Private 86 % / 24 h, Cod 52 % / 72 h, Bay 15 % /
 * 120 h, T = 95. Over the last 24 h Private gained 10, Cod 6 and Bay 0, so the
 * demand is 16/24 = 0.667 points/h; over the last 60 min the pool gained 1.2
 * with 2 sessions.
 */
function workedPool(gains: { private?: number; ics?: number } = {}): PaceInput {
  const privateGain = gains.private ?? 10;
  const icsGain = gains.ics ?? 6;
  return {
    engine: 'claude',
    now: NOW,
    target_percent: T,
    mode: 'auto',
    strategy: 'reset_aware',
    rate_basis: FLAT_24H_RATE,
    accounts: [
      account(1, 'Private', 86, 24, rows(24, [-25, 86 - privateGain], [-61 / 60, 85], [-10 / 60, 86]), { sessions: 1 }),
      account(2, 'Cod', 52, 72, rows(72, [-25, 52 - icsGain], [-61 / 60, 51.8], [-5 / 60, 52]), {
        sessions: 1,
        short: { used_percent: 16, resets_at: at(4), limit_seconds: 18000, observed_at: at(-1 / 60), history: null },
      }),
      account(3, 'Bay', 15, 120, rows(120, [-30, 15])),
    ],
  };
}

const simAccounts: SimAccount[] = [
  { id: 1, capacity: 9, resetAt: NOW + 24 * HOUR_MS, lengthMs: L, refill: T },
  { id: 2, capacity: 43, resetAt: NOW + 72 * HOUR_MS, lengthMs: L, refill: T },
  { id: 3, capacity: 80, resetAt: NOW + 120 * HOUR_MS, lengthMs: L, refill: T },
];
const H = NOW + 120 * HOUR_MS;
const hoursOf = (ms: number) => (ms - NOW) / HOUR_MS;

describe('quota pace: worked examples (design 2.5)', () => {
  it('derives the per-account table', () => {
    const pace = buildEnginePace(workedPool(), null);
    const byLabel = Object.fromEntries(pace.accounts.map((a) => [a.label, a]));
    expect(byLabel.Private!.long.elapsed).toBeCloseTo(6 / 7, 6);
    expect(byLabel.Private!.long.expected).toBeCloseTo(81.43, 2);
    expect(byLabel.Private!.long.delta).toBeCloseTo(4.57, 2);
    expect(byLabel.Private!.mark).toBe('on_pace');
    expect(byLabel.Private!.required_per_hour).toBeCloseTo(0.375, 6);
    expect(byLabel.Cod!.long.delta).toBeCloseTo(-2.29, 2);
    expect(byLabel.Cod!.mark).toBe('on_pace');
    expect(byLabel.Cod!.required_per_hour).toBeCloseTo(43 / 72, 6);
    expect(byLabel.Bay!.long.delta).toBeCloseTo(-12.14, 2);
    expect(byLabel.Bay!.mark).toBe('behind');
    expect(byLabel.Bay!.required_per_hour).toBeCloseTo(80 / 120, 6);
    expect(byLabel.Bay!.long.rate_per_hour).toBe(0);
    expect(byLabel.Bay!.long.rate_basis).toBe('history');
  });

  it('band: floor 1.10 and ceiling 2.68 points/h', () => {
    const band = paceBand(simAccounts, NOW, H);
    // The floor allows 0.5 point to expire: 131.5/120 against the closed form's 132/120.
    expect(band.floor).toBeCloseTo(131.5 / 120, 4);
    expect(band.floor).toBeGreaterThan(1.09);
    expect(band.floor).toBeLessThanOrEqual(1.1);
    expect(band.ceiling).toBeCloseTo(322 / 120, 4);
  });

  it('case A, D = 0.667: Room to spare, 4 + 48 points expire', () => {
    const pace = buildEnginePace(workedPool(), null);
    expect(pace.demand.per_hour).toBeCloseTo(16 / 24, 6);
    expect(pace.demand.basis).toBe('history_24h');
    expect(pace.demand.recent_per_hour).toBeCloseTo(1.2, 6);
    expect(pace.demand.active_sessions).toBe(2);
    expect(pace.demand.per_agent_per_hour).toBeCloseTo(0.6, 6);
    expect(pace.verdict).toBe('room');
    expect(pace.confidence).toBe('normal');
    expect(pace.horizon_until).toBe(at(120));
    expect(pace.waste.total).toBeCloseTo(52, 6);
    expect(pace.waste.by_account.map((w) => [w.account_id, Math.round(w.points * 1000) / 1000, w.at])).toEqual([
      [2, 4, at(72)],
      [3, 48, at(120)],
    ]);
    expect(pace.dry).toEqual([]);
    expect(pace.band!.agents_to_floor).toBe(1);
    expect(pace.band!.agents_to_ceiling).toBe(3);
    expect(pace.accounts.find((a) => a.label === 'Bay')!.expiring_points).toBeCloseTo(48, 6);
    expect(pace.accounts.find((a) => a.label === 'Bay')!.cell).toBe('expires 48');
    expect(pace.accounts.find((a) => a.label === 'Private')!.cell).toBe('on pace');
    expect(pace.text.sentence).toBe(
      'Room to spare: at 0.67 points/h (last 24 h) 52 points expire unused, 4 on Cod in 3 d and 48 on Bay in 5 d. ' +
        'At least 1.1 points/h (+0.43, about 1 more agent running continuously) uses them; ' +
        'above 2.7 points/h (+2.0, about 3 more) the pool runs dry before Bay resets.',
    );
    expect(pace.text.right_now).toBe(
      '5 h: Cod 16 % has room; Private and Bay have no 5-hour reading (not counted for right now).',
    );
    expect(pace.text.statusline).toBe('pool room +0.4/h');
  });

  it('case B, D = 1.5: On course, nothing expires and nothing runs dry', () => {
    const r = simulatePool(simAccounts, 1.5, NOW, H);
    expect(r.totalWaste).toBeCloseTo(0, 9);
    expect(r.dry).toEqual([]);
    const empty = (id: number) => hoursOf(r.trajectories.get(id)!.find((p) => p.capacity === 0)!.t);
    expect(empty(1)).toBeCloseTo(6, 6);
    expect(empty(2)).toBeCloseTo(34.667, 3);
    expect(empty(3)).toBeCloseTo(88, 6);
    const pace = buildEnginePace(workedPool({ private: 26, ics: 10 }), null);
    expect(pace.demand.per_hour).toBeCloseTo(1.5, 6);
    expect(pace.verdict).toBe('on_course');
    expect(pace.band!.add_to_ceiling).toBeCloseTo(322 / 120 - 1.5, 4);
  });

  it('case C, D = 3.5: Tight, dry 64.9-72 h and 99.1-120 h, after Private refilled at 24 h', () => {
    const r = simulatePool(simAccounts, 3.5, NOW, H);
    expect(r.totalWaste).toBeCloseTo(0, 9);
    expect(r.dry.map((d) => [hoursOf(d.from), hoursOf(d.until)])).toEqual([
      [expect.closeTo(64.857, 3), expect.closeTo(72, 6)],
      [expect.closeTo(99.143, 3), expect.closeTo(120, 6)],
    ]);
    expect(r.dryHours).toBeCloseTo(28, 6);
    const pace = buildEnginePace(workedPool({ private: 70, ics: 14 }), null);
    expect(pace.demand.per_hour).toBeCloseTo(3.5, 6);
    // The first dry span starts 2 d 17 h out, after Private's reset at 24 h: Tight, not Too hot (D-17).
    expect(pace.verdict).toBe('tight');
    expect(pace.text.sentence).toBe(
      'Tight: at 3.5 points/h the pool runs dry in 2 d 17 h, until Cod resets 7 h later. ' +
        'It lasts below 2.7 points/h (-0.82, about 1-2 fewer agents).',
    );
    expect(pace.text.headline).toBe('Tight: dry in 2 d 17 h');
    expect(pace.text.statusline).toBe('pool tight -0.8/h');
    // Tight is plain words (C1): the same figures as a fact, no imperative.
    expect(pace.text.action).toBe('The pool lasts with about 1-2 fewer agents.');
    expect(pace.text.line).toContain('lasts below 2.7/h');
  });

  it('case C with Private resetting later: Too hot, because nothing refills before the pool runs dry', () => {
    const base = workedPool({ private: 70, ics: 14 });
    // Private's reset moves past the first dry span (64.9 h): no account refills before it.
    const input = { ...base, accounts: [...base.accounts] };
    input.accounts[0] = account(1, 'Private', 86, 100, rows(100, [-25, 16], [-61 / 60, 85], [-10 / 60, 86]), { sessions: 1 });
    const pace = buildEnginePace(input, null);
    expect(pace.dry.length).toBeGreaterThan(0);
    expect(Date.parse(pace.dry[0]!.from) - NOW).toBeGreaterThan(24 * HOUR_MS);
    expect(pace.verdict).toBe('hot');
    expect(pace.text.headline).toMatch(/^Too hot: dry in /);
    expect(pace.text.action).toMatch(/^Run about \d+(-\d+)? fewer agents?\.$/);
    expect(pace.text.sentence).toContain('Stay below');
  });

  it('hysteresis: room holds at W = 12, falls to on course at W = 6 after the dwell', () => {
    const m = (waste: number) => ({ counted: 3, demand: 1, waste, capacity: 132, dryHours: 0, ceiling: 2.68 });
    const since = new Date(NOW).toISOString();
    expect(paceVerdict(m(52), null, NOW).verdict).toBe('room');
    expect(paceVerdict(m(12), { verdict: 'room', since }, NOW + 20 * 60_000)).toMatchObject({ verdict: 'room', raw_verdict: 'on_course' });
    expect(paceVerdict(m(6), { verdict: 'room', since }, NOW + 5 * 60_000).verdict).toBe('room');
    const after = paceVerdict(m(6), { verdict: 'room', since }, NOW + 16 * 60_000);
    expect(after.verdict).toBe('on_course');
    expect(after.since).toBe(new Date(NOW + 16 * 60_000).toISOString());
  });
});

describe('quota pace: Too hot or Tight (D-17)', () => {
  const DAY = 24 * HOUR_MS;
  it('is Too hot when the pool runs dry within 24 h, whatever the resets', () => {
    expect(splitHot('hot', NOW + 23 * HOUR_MS, NOW + 2 * HOUR_MS, NOW)).toBe('hot');
    expect(splitHot('hot', NOW, NOW + 2 * HOUR_MS, NOW)).toBe('hot');
  });
  it('is Too hot when the pool runs dry before the next weekly reset', () => {
    expect(splitHot('hot', NOW + 5 * DAY, NOW + 6 * DAY, NOW)).toBe('hot');
  });
  it('is Tight when the pool runs dry more than 24 h out and after an account has refilled', () => {
    expect(splitHot('hot', NOW + 2 * DAY, NOW + DAY, NOW)).toBe('tight');
    expect(splitHot('tight', NOW + 2 * DAY, NOW + DAY, NOW)).toBe('tight');
  });
  it('is Tight when the hysteresis holds hot with no dry span left', () => {
    expect(splitHot('hot', null, NOW + DAY, NOW)).toBe('tight');
  });
  it('leaves the other verdicts alone', () => {
    for (const v of ['room', 'on_course', 'unknown'] as const) expect(splitHot(v, NOW, NOW, NOW)).toBe(v);
  });
  it('holds Tight with the same hysteresis as hot', () => {
    const since = new Date(NOW).toISOString();
    const m = { counted: 2, demand: 1.95, waste: 0, capacity: 100, dryHours: 0, ceiling: 2 };
    expect(paceVerdict(m, { verdict: 'tight', since }, NOW + 20 * 60_000).verdict).toBe('hot');
  });
  it('steps Too hot down to Tight only after the dwell, and Tight up to Too hot at once', () => {
    const input = workedPool({ private: 70, ics: 14 });
    const since = new Date(NOW - 5 * 60_000).toISOString();
    expect(buildEnginePace(input, { verdict: 'hot', since }).verdict).toBe('hot');
    expect(buildEnginePace(input, { verdict: 'hot', since: new Date(NOW - 20 * 60_000).toISOString() }).verdict).toBe('tight');
    const tight = buildEnginePace(input, { verdict: 'tight', since });
    expect(tight).toMatchObject({ verdict: 'tight', verdict_since: since });
  });
  it('puts a banked reset worth spending first in the action', () => {
    const pace = buildEnginePace(workedPool({ private: 70, ics: 14 }), null);
    expect(withBankedAction(pace, 'Use it now on Cod: it saves about 7 h without capacity.').text.action).toBe(
      'Banked reset: Use it now on Cod: it saves about 7 h without capacity.',
    );
    expect(withBankedAction(pace, null).text.action).toBe('The pool lasts with about 1-2 fewer agents.');
    const calm = buildEnginePace(workedPool(), null);
    expect(withBankedAction(calm, 'Use it now.').text.action).toBeNull();
  });
  it('says "add an account" when the agents to stop are not known', () => {
    const input = workedPool({ private: 70, ics: 14 });
    input.accounts = input.accounts.map((a) => ({ ...a, sessions: 0 }));
    // Tight: a fact, not an action (C1).
    expect(buildEnginePace(input, null).text.action).toBe('The pool does not last at this pace.');
    // Too hot: Private's reset moves past the first dry span, so nothing refills before it.
    input.accounts = [{ ...account(1, 'Private', 86, 100, rows(100, [-25, 16], [-61 / 60, 85], [-10 / 60, 86]), { sessions: 1 }), sessions: 0 }, ...input.accounts.slice(1)];
    const hot = buildEnginePace(input, null);
    expect(hot.verdict).toBe('hot');
    expect(hot.text.action).toBe('Add an account or run fewer agents.');
  });
});

describe('quota pace: verdict rules', () => {
  const since = new Date(NOW).toISOString();
  const m = (patch: Partial<Parameters<typeof paceVerdict>[0]> = {}) => ({
    counted: 2,
    demand: 1,
    waste: 0,
    capacity: 100,
    dryHours: 0,
    ceiling: 2,
    ...patch,
  });
  it('escalates to hot immediately and leaves only below 95 % of the ceiling', () => {
    expect(paceVerdict(m({ dryHours: 2 }), { verdict: 'room', since }, NOW + 60_000).verdict).toBe('hot');
    expect(paceVerdict(m({ demand: 1.95, dryHours: 0 }), { verdict: 'hot', since }, NOW + 20 * 60_000).verdict).toBe('hot');
    expect(paceVerdict(m({ demand: 0.5, dryHours: 0.5 }), { verdict: 'hot', since }, NOW + 20 * 60_000).verdict).toBe('hot');
    expect(paceVerdict(m({ demand: 1.8 }), { verdict: 'hot', since }, NOW + 20 * 60_000).verdict).toBe('on_course');
  });
  it('moves to unknown at once and leaves unknown without a dwell', () => {
    expect(paceVerdict(m({ counted: 0 }), { verdict: 'room', since }, NOW + 60_000).verdict).toBe('unknown');
    expect(paceVerdict(m({ demand: null }), { verdict: 'on_course', since }, NOW + 60_000).verdict).toBe('unknown');
    expect(paceVerdict(m({ waste: 50 }), { verdict: 'unknown', since }, NOW + 60_000).verdict).toBe('room');
  });
  it('enters room at max(10 points, 10 % of capacity)', () => {
    expect(paceVerdict(m({ waste: 9.9, capacity: 50 }), null, NOW).verdict).toBe('on_course');
    expect(paceVerdict(m({ waste: 10, capacity: 50 }), null, NOW).verdict).toBe('room');
    expect(paceVerdict(m({ waste: 13, capacity: 200 }), null, NOW).verdict).toBe('on_course');
  });
});

describe('quota pace: a reset that passed without a new reading', () => {
  // Operator finding 2026-11-29: "Too hot on the counted accounts: at 2.8 points/h the pool runs dry
  // in 27 h ... Not counted: Private (reset passed, no new reading)" while Private had a fresh week.
  const pool = (): PaceInput => ({
    engine: 'claude',
    now: NOW,
    target_percent: T,
    mode: 'auto',
    strategy: 'reset_aware',
    rate_basis: FLAT_24H_RATE,
    accounts: [
      account(1, 'Private', 99, -3, null, {
        long: { used_percent: 99, resets_at: at(-3), limit_seconds: 604800, observed_at: at(-6), history: rows(-3, [-30, 90], [-4, 99]) },
      }),
      account(2, 'Cod', 20, 100, rows(100, [-25, 0], [-1 / 60, 20]), { sessions: 1 }),
    ],
  });

  it('counts the account as reset (0 %, full capacity) and flags it as assumed', () => {
    const pace = buildEnginePace(pool(), null);
    expect(pace.excluded).toEqual([]);
    const assumed = pace.accounts.find((a) => a.label === 'Private')!;
    expect(assumed.long.freshness).toBe('assumed_reset');
    expect(assumed.long.used_percent).toBe(0);
    // The next reset of the same weekly window: 3 h ago + 168 h.
    expect(assumed.long.resets_at).toBe(at(165));
    expect(assumed.mark).toBeNull();
    expect(assumed.cell).toBe('assumed reset');
    expect(assumed.mark_text).toContain('not yet read');
    expect(pace.reasons).toContain('assumed_reset');
    expect(pace.reasons).not.toContain('partial_coverage');
    expect(pace.confidence).toBe('low');
    expect(pace.text.sentence).toContain('Private: assumed reset, not yet read.');
    expect(pace.text.sentence).not.toContain('Not counted');
  });

  it('no longer predicts a dry pool from the remaining account alone', () => {
    const counted = buildEnginePace(pool(), null);
    // Cod alone (Private dropped, as before): 75 points left at 20 points/24 h runs dry before its reset.
    const without = buildEnginePace({ ...pool(), accounts: pool().accounts.filter((a) => a.label === 'Cod') }, null);
    expect(without.dry.length).toBeGreaterThan(0);
    expect(counted.now.counted).toBe(2);
    expect(counted.band!.ceiling_per_hour).toBeGreaterThan(without.band!.ceiling_per_hour);
    expect(counted.dry).toEqual([]);
    expect(counted.verdict).not.toBe('hot');
  });

  it('adds capacity but not the pre-reset burn: work that filled the account moved or stopped', () => {
    // Private gained 39 points in the 24 h before its reset (the heavy-burn case of the incident).
    const base = pool();
    const [first, ...rest] = base.accounts;
    const heavy: PaceInput = { ...base, accounts: [{ ...first!, long: { ...first!.long!, history: rows(-3, [-30, 60], [-4, 99]) } }, ...rest] };
    const pace = buildEnginePace(heavy, null);
    const ics = buildEnginePace({ ...heavy, accounts: heavy.accounts.filter((a) => a.label === 'Cod') }, null);
    expect(pace.demand.per_hour).toBeCloseTo(ics.demand.per_hour!, 9);
    expect(pace.dry).toEqual([]);
    expect(pace.accounts.find((a) => a.label === 'Private')!.long.rate_per_hour).toBe(0);
  });

  it('keeps the measured accounts deciding the demand basis', () => {
    const pace = buildEnginePace(pool(), null);
    expect(pace.demand.basis).toBe('history_24h');
    expect(pace.reasons).not.toContain('window_average');
  });
});

describe('quota pace: accounts that are not counted', () => {
  it('excludes and names unmeasured, unlimited, paused and login-required accounts', () => {
    const input = workedPool();
    const pace = buildEnginePace(
      {
        ...input,
        accounts: [
          ...input.accounts,
          account(4, 'Fresh', 0, 100, null, { long: null }),
          // Without a window length the next reset cannot be placed: still not counted.
          account(5, 'Old', 40, -1, null, { long: { used_percent: 40, resets_at: at(-1), limit_seconds: null, observed_at: at(-30), history: null } }),
          account(6, 'Free', 10, 50, null, { unlimited: true }),
          account(7, 'Off', 10, 50, null, { state: 'paused' }),
          account(8, 'Relogin', 10, 50, null, { refresh_state: 'login_required' }),
          account(9, 'New', 10, 50, null, { verification_state: 'pending' }),
          account(10, 'Gone', 10, 50, null, { state: 'removing' }),
        ],
      },
      null,
    );
    expect(pace.excluded.map((e) => [e.label, e.reason])).toEqual([
      ['Fresh', 'no_reading'],
      ['Old', 'reset_passed'],
      ['Free', 'unlimited'],
      ['Off', 'paused'],
      ['Relogin', 'login_required'],
      ['New', 'unverified'],
      ['Gone', 'removing'],
    ]);
    // Never counted as unused: the waste is the worked example's.
    expect(pace.waste.total).toBeCloseTo(52, 6);
    expect(pace.reasons).toContain('partial_coverage');
    expect(pace.confidence).toBe('low');
    expect(pace.text.sentence).toContain('Not counted: Fresh (no reading), Old (reset passed, no new reading), Relogin (sign-in needed).');
  });

  it('is unknown without a counted account and names what is missing', () => {
    const pace = buildEnginePace(
      { ...workedPool(), accounts: [account(4, 'Fresh', 0, 100, null, { long: null })] },
      null,
    );
    expect(pace.verdict).toBe('unknown');
    expect(pace.band).toBeNull();
    expect(pace.text.sentence).toBe('Usage unavailable: no account is counted (Fresh: no reading).');
    expect(pace.text.statusline).toBe('pool ?');
  });

  it('treats an aged reading as a lower bound and lowers confidence only with sessions', () => {
    const aged = (sessions: number) =>
      buildEnginePace(
        {
          ...workedPool(),
          accounts: [
            account(1, 'Private', 86, 24, rows(24, [-25, 76], [-3, 86]), {
              sessions,
              long: { used_percent: 86, resets_at: at(24), limit_seconds: 604800, observed_at: at(-2), history: rows(24, [-25, 76], [-3, 86]) },
            }),
          ],
        },
        null,
      );
    const idle = aged(0);
    expect(idle.accounts[0]!.long.freshness).toBe('aged');
    expect(idle.accounts[0]!.mark_text).toContain('reported 2 h ago');
    expect(idle.reasons).not.toContain('aged_with_sessions');
    expect(aged(1).reasons).toContain('aged_with_sessions');
  });
});

describe('quota pace: inputs and flags', () => {
  it('a refusal that holds to the reset spends the window; a shorter one blocks', () => {
    const input = workedPool();
    const spent = buildEnginePace(
      { ...input, accounts: input.accounts.map((a) => (a.id === 2 ? { ...a, exhausted_until: at(72) } : a)) },
      null,
    );
    // Cod has nothing left: no 4 points expire there.
    expect(spent.waste.by_account.map((w) => w.account_id)).toEqual([3]);
    const r = simulatePool(
      [
        { id: 1, capacity: 10, resetAt: NOW + 100 * HOUR_MS, lengthMs: L, refill: T, blockedUntil: NOW + 5 * HOUR_MS },
      ],
      1,
      NOW,
      NOW + 100 * HOUR_MS,
    );
    expect(r.dry.map((d) => [hoursOf(d.from), hoursOf(d.until)])).toEqual([
      [0, 5],
      [15, 100],
    ]);
  });

  it('flags mixed plans and hides the agents figure', () => {
    const input = workedPool();
    const pace = buildEnginePace(
      { ...input, accounts: input.accounts.map((a) => (a.id === 3 ? { ...a, plan: 'Pro' } : a)) },
      null,
    );
    expect(pace.reasons).toContain('mixed_plans');
    expect(pace.band!.agents_to_floor).toBeNull();
    expect(pace.text.sentence).not.toContain('agent');
  });

  it('assumes expiring-first routing unless the policy is automatic reset-aware', () => {
    expect(buildEnginePace(workedPool(), null).assumes_expiring_first).toBe(false);
    expect(buildEnginePace({ ...workedPool(), strategy: 'balanced' }, null).assumes_expiring_first).toBe(true);
    const manual = buildEnginePace({ ...workedPool(), mode: 'manual' }, null);
    expect(manual.assumes_expiring_first).toBe(true);
    expect(manual.strategy).toBe('manual');
  });

  it('uses the window average without history (Grok, Kimi) and says so', () => {
    const input = workedPool();
    const pace = buildEnginePace(
      { ...input, engine: 'grok', accounts: input.accounts.map((a) => ({ ...a, long: { ...a.long!, history: null } })) },
      null,
    );
    // Private: 86 points over 6 days.
    expect(pace.accounts[0]!.long.rate_per_hour).toBeCloseTo(86 / 144, 6);
    expect(pace.demand.basis).toBe('window_average');
    expect(pace.reasons).toContain('window_average');
    expect(pace.demand.recent_per_hour).toBeNull();
    expect(pace.band!.agents_to_floor).toBeNull();
  });

  it('a single account still gets a pace', () => {
    const input = workedPool();
    const pace = buildEnginePace({ ...input, accounts: [input.accounts[2]!] }, null);
    expect(pace.accounts).toHaveLength(1);
    expect(pace.verdict).toBe('room');
    expect(pace.waste.total).toBeCloseTo(80, 6);
  });

  it('Grok monthly windows take their length from the period start', () => {
    const pace = buildEnginePace(
      {
        ...workedPool(),
        engine: 'grok',
        accounts: [
          account(1, 'Month', 30, 20 * 24, null, {
            long: { used_percent: 30, resets_at: at(20 * 24), starts_at: at(-10 * 24), limit_seconds: null, observed_at: at(0), history: null },
          }),
        ],
      },
      null,
    );
    expect(pace.accounts[0]!.long.elapsed).toBeCloseTo(1 / 3, 6);
    expect(pace.accounts[0]!.long.rate_per_hour).toBeCloseTo(30 / 240, 6);
  });

  it('keeps every text within its limit for every verdict', () => {
    const cases = [workedPool(), workedPool({ private: 26, ics: 10 }), workedPool({ private: 70, ics: 14 })];
    const unknown = { ...workedPool(), accounts: [account(4, 'Fresh', 0, 100, null, { long: null })] };
    for (const input of [...cases, unknown]) {
      const pace = buildEnginePace(input, null);
      expect(pace.text.statusline.length).toBeLessThanOrEqual(24);
      for (const a of pace.accounts) expect(a.cell.length).toBeLessThanOrEqual(14);
    }
    const big = buildEnginePace(
      { ...workedPool(), accounts: [account(1, 'A', 0, 167, rows(167, [-25, 0])), account(2, 'B', 0, 100, rows(100, [-25, 0]))] },
      null,
    );
    for (const a of big.accounts) expect(a.cell.length).toBeLessThanOrEqual(14);
  });
});

// ---------------------------------------------------------------------------
// The simulation against the closed forms (section 2.3), over random pools.

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function closedForms(pool: SimAccount[], target: number) {
  const deadlines = [...new Set(pool.map((a) => a.resetAt))].sort((a, b) => a - b);
  const horizon = deadlines[deadlines.length - 1]!;
  const floor = Math.max(
    ...deadlines.map((d) => pool.filter((a) => a.resetAt <= d).reduce((s, a) => s + a.capacity, 0) / ((d - NOW) / HOUR_MS)),
  );
  const capacity = pool.reduce((s, a) => s + a.capacity, 0);
  const ceiling = Math.min(
    ...[...deadlines, horizon].map(
      (t) => (capacity + target * pool.filter((a) => a.resetAt < t).length) / ((t - NOW) / HOUR_MS),
    ),
  );
  return { floor, ceiling, horizon, firstDeadline: deadlines[0]! };
}

describe('quota pace: simulation against the closed form', () => {
  it('matches the closed-form band wherever nothing expires at the ceiling', () => {
    const random = rng(20261128);
    let compared = 0;
    let wasteful = 0;
    for (let i = 0; i < 200; i++) {
      const n = 1 + Math.floor(random() * 5);
      const pool: SimAccount[] = Array.from({ length: n }, (_, k) => ({
        id: k + 1,
        capacity: Math.round(random() * 95 * 10) / 10,
        resetAt: NOW + Math.round((1 + random() * 166) * 60) * 60_000,
        lengthMs: L,
        refill: T,
      }));
      if (pool.every((a) => a.capacity === 0)) continue;
      const closed = closedForms(pool, T);
      const band = paceBand(pool, NOW, closed.horizon);
      // The floor allows 0.5 point to expire, so it may sit just below the zero-waste closed form.
      expect(band.floor).toBeLessThanOrEqual(closed.floor + 1e-6);
      expect(band.floor).toBeGreaterThanOrEqual(closed.floor - 0.5 / ((closed.firstDeadline - NOW) / HOUR_MS) - 1e-6);
      expect(simulatePool(pool, band.ceiling, NOW, closed.horizon).dryHours).toBeLessThanOrEqual(1e-6);
      expect(simulatePool(pool, band.ceiling * 1.001 + 1e-6, NOW, closed.horizon).dryHours).toBeGreaterThan(0);
      if (closed.floor <= closed.ceiling) {
        compared++;
        expect(band.ceiling).toBeCloseTo(closed.ceiling, 5);
        expect(simulatePool(pool, band.ceiling, NOW, closed.horizon).totalWaste).toBeCloseTo(0, 6);
      } else {
        // Capacity expires at the ceiling rate: the no-waste closed form overstates it.
        wasteful++;
        expect(band.ceiling).toBeLessThanOrEqual(closed.ceiling + 1e-6);
      }
    }
    expect(compared).toBeGreaterThan(20);
    expect(wasteful).toBeGreaterThan(5);
  });

  it('the no-waste ceiling closed form overstates a pool that wastes at that rate', () => {
    // A 45 % resetting in 10 h, B 85 % in 100 h: 155/100 = 1.55 by the closed
    // form, but A's 50 points mostly expire at that rate; the true ceiling is 105/90.
    const pool: SimAccount[] = [
      { id: 1, capacity: 50, resetAt: NOW + 10 * HOUR_MS, lengthMs: L, refill: T },
      { id: 2, capacity: 10, resetAt: NOW + 100 * HOUR_MS, lengthMs: L, refill: T },
    ];
    expect(simulatePool(pool, 1.55, NOW, NOW + 100 * HOUR_MS).dryHours).toBeGreaterThan(20);
    expect(paceBand(pool, NOW, NOW + 100 * HOUR_MS).ceiling).toBeCloseTo(105 / 90, 4);
  });

  it('repeats refills inside the horizon for shorter windows', () => {
    const r = simulatePool(
      [
        { id: 1, capacity: 0, resetAt: NOW + 10 * HOUR_MS, lengthMs: 10 * HOUR_MS, refill: 10 },
        { id: 2, capacity: 0, resetAt: NOW + 45 * HOUR_MS, lengthMs: L, refill: T },
      ],
      0.5,
      NOW,
      NOW + 45 * HOUR_MS,
    );
    // Refills at 10, 20, 30, 40 h: each window spends 5 of 10 points.
    expect(r.waste.filter((w) => w.id === 1).map((w) => [hoursOf(w.at), w.points])).toEqual([
      [20, 5],
      [30, 5],
      [40, 5],
    ]);
  });
});

describe('quota pace: per-account quota reserve', () => {
  it('counts an account up to its target less the reserve, in capacity, required rate and expected use', () => {
    const plain = buildEnginePace(workedPool(), null);
    const input = workedPool();
    input.accounts = input.accounts.map((a) => (a.id === 3 ? { ...a, reserve_percent: 20 } : a));
    const reserved = buildEnginePace(input, null);
    const dls = (p: typeof plain) => p.accounts.find((a) => a.label === 'Bay')!;
    // Bay at 15 %: 95 - 15 = 80 points without the reserve, 75 - 15 = 60 with it.
    expect(dls(plain).required_per_hour).toBeCloseTo(80 / 120, 6);
    expect(dls(reserved).required_per_hour).toBeCloseTo(60 / 120, 6);
    expect(dls(reserved).reserve_percent).toBe(20);
    expect(dls(plain).reserve_percent).toBe(0);
    // Fewer points left to use: less expires unused.
    expect(reserved.waste.total).toBeLessThan(plain.waste.total);
    // The other accounts are unchanged.
    const ics = (p: typeof plain) => p.accounts.find((a) => a.label === 'Cod')!;
    expect(ics(reserved).required_per_hour).toBeCloseTo(ics(plain).required_per_hour!, 9);
  });
});

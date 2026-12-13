/**
 * Golden output of every reader of the account pool (AUTH-05), over generated
 * owner snapshots for all four engines: the launch pick (`acquireOwnedProvider`
 * with no, a soft, a hard preference and an exclusion), the quota position
 * the pick scores with, `AccountSwitchService.pool` / `poolView`, and
 * `poolQuotaState`. Recorded from the code before the pool projection was
 * introduced; a refactor of the pool readers must leave this file unchanged.
 *
 * `poolView().launch_account_id` is not recorded: it is meant to name the
 * account a launch would get and does not always (pool-launch-agreement.test.ts).
 *
 * Grok `poolQuotaState` is recorded only for readings whose score does not
 * depend on the billing period being known (a weekly or monthly period with
 * a fetch time, or no reading): the unknown-period case is the Grok window
 * drift, covered by its own test.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { acquireOwnedProvider, ownedPoolPosition } from '../../../src/control-plane/streams/provider-leases.js';
import { AccountSwitchService } from '../../../src/services/account-switch.js';
import { poolQuotaState } from '../../../src/services/quota-pool.js';
import { DEFAULT_ACCOUNT_POLICY } from '../../../src/services/account-policy.js';
import { storedRow } from '../../helpers/owner-rows.js';
import { memoryOwner } from '../../helpers/memory-owner.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import type { Engine } from '../../../src/util/engine.js';

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const ENGINES: Engine[] = ['codex', 'claude', 'grok', 'kimi'];
const SCENARIOS_PER_ENGINE = 64;

/** mulberry32: a small seeded generator, so the scenarios are the same on every run. */
function prng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    chance: (p: number) => next() < p,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!,
  };
}
type Rnd = ReturnType<typeof prng>;

const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const H = 60;
const D = 24 * H;

type Seed = Record<string, Record<string, unknown>[]>;

interface Scenario {
  engine: Engine;
  ids: number[];
  seed: Seed;
  /** Every Grok reading scores the same whether or not its period is known. */
  grokStable: boolean;
}

function percent(rnd: Rnd): number | null {
  return rnd.pick([null, 0, 12, 35, 50, 64, 78, 85, 89, 91, 94, 96, 99, 100, 100]);
}
function reset(rnd: Rnd, span: number): string | null {
  return rnd.pick([null, at(-30), at(span * 0.1), at(span * 0.5), at(span * 0.9), at(span * 1.5)]);
}

function scenario(engine: Engine, rnd: Rnd): Scenario {
  const count = 1 + rnd.int(4);
  const ids = Array.from({ length: count }, (_, i) => i + 1);
  const seed: Seed = {
    providerAccounts: [],
    authPayloads: [],
    providerAccountSessions: [],
    versions: [],
    chatgptUsageSnapshots: [],
    claudeUsageSnapshots: [],
    grokUsageSnapshots: [],
    kimiUsageSnapshots: [],
    grokAuthRefreshState: [],
    kimiAuthRefreshState: [],
    quotaEmulationStates: [],
  };
  const setting = (name: string, version: string) => seed.versions!.push(storedRow(schema.versions, { name, version, updatedAt: at(-5) }));
  let grokStable = true;
  let snapshotId = 1;
  const emulation = rnd.chance(0.35);
  if (emulation) setting(`quota_emulation_${engine}`, JSON.stringify({ enabled: true, window_hours: rnd.pick([5, 8]), action: rnd.pick(['hard_stop', 'hard_stop', 'hard_stop', 'suggest_pause']), auto_resume: false }));
  if (rnd.chance(0.7))
    setting(
      `account_policy_${engine}`,
      rnd.chance(0.1)
        ? 'not json'
        : JSON.stringify({
            ...DEFAULT_ACCOUNT_POLICY,
            mode: rnd.pick(['auto', 'auto', 'auto', 'manual']),
            strategy: rnd.pick(['balanced', 'exhaust', 'reset_aware']),
            spread: rnd.pick(['eng', 'normal', 'locker']),
            soft_ceiling: rnd.pick([80, 90]),
            hard_ceiling: rnd.pick([95, 99, 100]),
          }),
    );
  if (rnd.chance(0.5)) setting('quota_limit_percent', rnd.pick(['80', '90', '95', '100']));
  if (rnd.chance(0.1)) setting(`quota_policy_${engine}`, rnd.pick(['{"unlimited":true}', 'broken', JSON.stringify({ unlimited: true, short_warn_percent: 85, long_warn_percent: 85, short_auto_resume: true, long_auto_resume: false })]));
  if (rnd.chance(0.2)) setting(`account_live_switch_${engine}`, rnd.pick(['0', '1']));

  for (const id of ids) {
    const state = rnd.pick(['enabled', 'enabled', 'enabled', 'enabled', 'paused', 'removing', 'removed']);
    const merged = id > 1 && rnd.chance(0.06) ? 1 : null;
    const hasPayload = rnd.chance(0.9);
    const payloadId = 100 + id;
    seed.providerAccounts!.push(
      storedRow(schema.providerAccounts, {
        id,
        engine,
        label: rnd.chance(0.5) ? `acct${id}@example.test` : `Account ${id}`,
        state,
        mergedIntoAccountId: merged,
        payloadId: hasPayload && rnd.chance(0.92) ? payloadId : null,
        reservePercent: rnd.pick([0, 0, 0, 10, 20, 40]),
        lastSelectedAt: rnd.pick([null, at(-3 * H), at(-20), at(-2 * D)]),
        createdAt: at(-30 * D),
        updatedAt: at(-D),
      }),
    );
    if (hasPayload)
      seed.authPayloads!.push(
        storedRow(schema.authPayloads, {
          id: payloadId,
          accountId: id,
          engine,
          lastRefresh: at(-H),
          sha256: String(id).padStart(64, '0'),
          createdAt: at(-2 * H),
          verificationState: rnd.pick(['verified', 'verified', 'verified', 'failed', 'pending']),
          verificationCheckedAt: rnd.pick([null, at(-1), at(-1), at(-30), at(-30), at(-6 * H), at(-3 * D)]),
          verificationReason: null,
          credentialKind: rnd.pick(engine === 'claude' || engine === 'codex' ? ['oauth', 'oauth', 'api_key', null] : ['oauth', null]),
          accessExpiresAt: rnd.pick([null, at(-30), at(10), at(3 * H), at(5 * D), at(5 * D)]),
          refreshExpiresAt: rnd.pick([null, null, at(-H), at(30 * D)]),
        }),
      );
    if ((engine === 'grok' || engine === 'kimi') && rnd.chance(0.7))
      seed[engine === 'grok' ? 'grokAuthRefreshState' : 'kimiAuthRefreshState']!.push(
        storedRow(engine === 'grok' ? schema.grokAuthRefreshState : schema.kimiAuthRefreshState, {
          accountId: id,
          state: rnd.pick(['idle', 'idle', 'refreshing', 'login_required', 'uncertain']),
          errorCode: rnd.pick([null, 'refresh_rejected']),
          updatedAt: at(-10),
        }),
      );

    // Usage readings, per engine.
    let weeklyReset: string | null = null;
    let nativeShort = false;
    if (engine === 'claude' && rnd.chance(0.85)) {
      const rows = 1 + rnd.int(2);
      for (let r = 0; r < rows; r++) {
        const five = rnd.chance(emulation ? 0.3 : 0.7) ? percent(rnd) : null;
        weeklyReset = reset(rnd, 7 * D);
        nativeShort = five !== null;
        seed.claudeUsageSnapshots!.push(
          storedRow(schema.claudeUsageSnapshots, {
            id: snapshotId++,
            accountId: id,
            source: rnd.pick(['statusline', 'server_read']),
            fiveHourUsedPercent: five,
            fiveHourResetsAt: five === null ? null : reset(rnd, 5 * H),
            sevenDayUsedPercent: percent(rnd),
            sevenDayResetsAt: weeklyReset,
            fetchedAt: emulation ? rnd.pick([at(-2), at(-8), at(-40)]) : rnd.pick([at(-2), at(-8), at(-40), at(-2 * D)]),
            createdAt: at(-2),
          }),
        );
      }
    } else if (engine === 'codex' && rnd.chance(0.85)) {
      const rows = 1 + rnd.int(3);
      for (let r = 0; r < rows; r++) {
        const swap = rnd.chance(0.3);
        const shortSeconds = rnd.pick(emulation ? [18000, 3600 * 30, null, null] : [18000, 18000, 3600 * 30, null]);
        const longSeconds = rnd.pick([604800, 604800, 86400 * 3, null]);
        const shortUsed = shortSeconds === null ? null : percent(rnd);
        const longUsed = longSeconds === null ? null : percent(rnd);
        const shortReset = reset(rnd, 5 * H);
        const longReset = reset(rnd, 7 * D);
        nativeShort = shortUsed !== null && shortSeconds !== null && shortSeconds < 86400;
        if (longSeconds === 604800) weeklyReset = longReset;
        const [p, s] = swap
          ? [[longUsed, longSeconds, longReset], [shortUsed, shortSeconds, shortReset]]
          : [[shortUsed, shortSeconds, shortReset], [longUsed, longSeconds, longReset]];
        seed.chatgptUsageSnapshots!.push(
          storedRow(schema.chatgptUsageSnapshots, {
            id: snapshotId++,
            accountId: id,
            status: rnd.pick(['ok', 'ok', 'ok', 'error', 'rate_limited']),
            primaryUsedPercent: p[0] as number | null,
            primaryLimitSeconds: p[1] as number | null,
            primaryResetAt: p[2] as string | null,
            secondaryUsedPercent: s[0] as number | null,
            secondaryLimitSeconds: s[1] as number | null,
            secondaryResetAt: s[2] as string | null,
            planType: rnd.pick([null, 'plus', 'pro']),
            fetchedAt: rnd.pick([at(-2), at(-8), at(-40)]),
            nextEligibleAt: at(5),
            createdAt: at(-2),
          }),
        );
      }
    } else if (engine === 'kimi' && rnd.chance(0.85)) {
      const five = rnd.chance(emulation ? 0.3 : 0.7) ? percent(rnd) : null;
      weeklyReset = reset(rnd, 7 * D);
      nativeShort = five !== null;
      seed.kimiUsageSnapshots!.push(
        storedRow(schema.kimiUsageSnapshots, {
          accountId: id,
          planName: rnd.pick([null, 'Moderato', 'Allegretto']),
          fiveHourUsedPercent: five,
          fiveHourResetsAt: five === null ? null : reset(rnd, 5 * H),
          weeklyUsedPercent: percent(rnd),
          weeklyResetsAt: weeklyReset,
          fetchedAt: rnd.pick([null, at(-2), at(-8), at(-40)]),
          checkedAt: at(-1),
          errorCode: rnd.pick([null, null, null, 'usage_failed']),
        }),
      );
    } else if (engine === 'grok' && rnd.chance(0.85)) {
      const used = rnd.chance(0.9) ? percent(rnd) : null;
      const period = rnd.pick(['weekly', 'monthly', 'monthly', null, 'daily']);
      const fetchedAt = rnd.pick([null, at(-2), at(-8), at(-40)]);
      const periodReset = reset(rnd, period === 'monthly' ? 30 * D : 7 * D);
      if (used !== null && !((period === 'weekly' || period === 'monthly') && fetchedAt !== null)) grokStable = false;
      if (period === 'weekly' || period === 'monthly') weeklyReset = periodReset;
      seed.grokUsageSnapshots!.push(
        storedRow(schema.grokUsageSnapshots, {
          accountId: id,
          planName: rnd.pick([null, 'SuperGrok', 'SuperGrok Heavy']),
          planFetchedAt: rnd.pick([null, at(-H), at(-3 * D)]),
          usedPercent: used,
          periodType: period,
          periodResetsAt: periodReset,
          fetchedAt,
          checkedAt: at(-1),
          errorCode: rnd.pick([null, null, null, 'usage_failed']),
        }),
      );
    }
    if (emulation && !nativeShort && weeklyReset && rnd.chance(0.85))
      seed.quotaEmulationStates!.push(
        storedRow(schema.quotaEmulationStates, {
          accountId: id,
          engine,
          periodResetAt: weeklyReset,
          observedAt: at(-3),
          lastUsedPercent: 40,
          startedAt: at(-60),
          resetsAt: rnd.pick([at(90), at(90), at(-5)]),
          windowHours: 5,
          consumedPercent: rnd.pick([1, 2.5, 4, 8, 8]),
          valid: rnd.pick([1, 1, 1, 0]),
        }),
      );

    if (rnd.chance(0.15))
      setting(
        `account_quota_exhausted_${id}`,
        JSON.stringify({ at: at(-10), until: rnd.pick([at(60), at(3 * D), at(-1)]), window: rnd.pick(['short', 'long', null]), source: rnd.pick(['provider_reset', 'window_reset', 'default']) }),
      );
    if (rnd.chance(0.1))
      setting(
        `quota_policy_account_${id}`,
        rnd.pick([
          '{"unlimited":true}',
          'broken',
          JSON.stringify({ unlimited: true, short_warn_percent: 85, long_warn_percent: 85, short_auto_resume: true, long_auto_resume: false }),
          JSON.stringify({ unlimited: false, short_warn_percent: 85, long_warn_percent: 85, short_auto_resume: true, long_auto_resume: false }),
        ]),
      );
    if (rnd.chance(0.12))
      setting(
        `account_drain_${id}`,
        JSON.stringify({
          engine,
          target_percent: rnd.pick([95, 100]),
          started_at: at(-H),
          long_resets_at: at(rnd.pick([6 * H, 2 * D])),
          until: at(rnd.pick([6 * H, 2 * D])),
          state: rnd.pick(['active', 'active', 'returning', 'ended']),
          ...(rnd.chance(0.4) ? { overdrive: true } : {}),
          ...(rnd.chance(0.2) ? { hand_back_until: at(30) } : {}),
        }),
      );
  }
  const leases = rnd.int(4);
  for (let l = 0; l < leases; l++) {
    const mode = rnd.pick(['connection', 'timed'] as const);
    seed.providerAccountSessions!.push(
      storedRow(schema.providerAccountSessions, {
        id: `lease${l}`.padEnd(32, '0'),
        hostId: 1 + rnd.int(2),
        engine,
        scopeId: `scope-${l}`,
        accountId: rnd.pick(ids),
        ownershipMode: mode,
        expiresAt: rnd.pick([at(3), at(-3)]),
        createdAt: at(-30),
        bindingGeneration: 5,
      }),
    );
  }
  return { engine, ids, seed, grokStable };
}

function scenarios(): Scenario[] {
  const out: Scenario[] = [];
  ENGINES.forEach((engine, e) => {
    const rnd = prng(0x5eed + e * 7919);
    for (let i = 0; i < SCENARIOS_PER_ENGINE; i++) out.push(scenario(engine, rnd));
  });
  return out;
}

const closers: Array<() => void> = [];
function owner(seed: Seed) {
  const memory = memoryOwner(seed);
  closers.push(memory.close);
  return memory;
}

async function pick(seed: Seed, engine: Engine, threshold: number, preferred?: number, options: Parameters<typeof acquireOwnedProvider>[8] = {}) {
  const h = owner(seed);
  try {
    const lease = await acquireOwnedProvider(h.owner, 9, engine, 'golden-scope', 'g'.repeat(32), threshold, preferred, 'connection', options);
    return { account: lease.account.id, joined: lease.joined, proof_fallback: lease.proof_fallback ?? false };
  } catch (error) {
    return { error: (error as { code?: string }).code ?? String(error) };
  }
}

/** What a scenario's readers answer; JSON, so `undefined` fields drop out as they would on the wire. */
async function record(s: Scenario) {
  const limit = Number(s.seed.versions!.find((v) => v.name === 'quota_limit_percent')?.version ?? 95);
  const keyring = testKeyring();
  const read = owner(s.seed);
  const snapshot = read.state.snapshot();
  const positions = Object.fromEntries(s.ids.map((id) => [id, ownedPoolPosition(snapshot, s.engine, id)]));
  const quota = s.engine !== 'grok' || s.grokStable ? await poolQuotaState(read.db, s.engine, NOW) : 'not recorded';
  const svc = new AccountSwitchService(read.db, keyring);
  const pool = await svc.pool(s.engine);
  const view = async (bound: number | null) => {
    const v = await svc.poolView(s.engine, bound);
    // `launch_account_id` is left out: it disagrees with the launch pick in some
    // snapshots, which `pool-launch-agreement.test.ts` covers.
    return { headroom: v.headroom, bound_account_id: v.bound_account_id, recommendation: v.recommendation, accounts: v.accounts.map((a) => ({ id: a.id, drain: a.drain })) };
  };
  const views: Record<string, unknown> = { none: await view(null) };
  for (const id of s.ids) views[id] = await view(id);
  const acquire: Record<string, unknown> = { none: await pick(s.seed, s.engine, limit), exclude_1: await pick(s.seed, s.engine, limit, undefined, { exclude: [1] }) };
  for (const id of s.ids) {
    acquire[`soft_${id}`] = await pick(s.seed, s.engine, limit, undefined, { prefer: id });
    acquire[`hard_${id}`] = await pick(s.seed, s.engine, limit, id);
  }
  return JSON.parse(JSON.stringify({ engine: s.engine, positions, acquire, pool, views, quota }));
}

describe('pool readers golden output', () => {
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  });
  afterAll(() => {
    vi.useRealTimers();
    closers.splice(0).forEach((close) => close());
  });

  it('answers the same for every generated snapshot of all four engines', async () => {
    const out: unknown[] = [];
    for (const s of scenarios()) {
      out.push(await record(s));
      closers.splice(0).forEach((close) => close());
    }
    // One scenario per line: a change shows which snapshot it is in.
    await expect(out.map((o) => JSON.stringify(o)).join('\n') + '\n').toMatchFileSnapshot('./__golden__/pool-readers.jsonl');
  }, 120_000);
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryOwner } from '../../helpers/memory-owner.js';
import {
  PACE_MIN_INTERVAL_MS,
  PACE_REFRESH_MS,
  paceNextEventAt,
  quotaPaceWorkerOptions,
} from '../../../src/ops/quota-pace-worker.js';
import { readEnginePace, readEnginePaceEntry, resetPaceCache, writeEnginePace } from '../../../src/services/quota-pace/cache.js';
import { ENGINE_DISABLED_FLAGS } from '../../../src/services/engine-switch.js';
import { buildEnginePace, HOUR_MS, type EnginePace } from '../../../src/services/quota-pace.js';
import type { Engine } from '../../../src/util/engine.js';

const account = (id: number, engine: Engine, state = 'enabled') => ({
  id, engine, state, label: `${engine}-${id}`, identityKey: null, mergedIntoAccountId: null, payloadId: null, generation: null,
  lastSelectedAt: null, createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
});
const seed = (extra: Record<string, unknown>[] = []) => ({
  providerAccounts: [account(1, 'claude'), account(2, 'codex'), account(3, 'grok'), account(4, 'kimi', 'removed')],
  versions: [{ name: ENGINE_DISABLED_FLAGS.grok, version: '1', updatedAt: '2026-11-01T00:00:00Z' }, ...extra],
});

/** A pace with one counted account whose weekly window resets in `resetHours`. */
function pace(engine: Engine, now: number, used: number, resetHours = 120): EnginePace {
  const at = (h: number) => new Date(now + h * HOUR_MS).toISOString();
  return buildEnginePace(
    {
      engine, now, target_percent: 95, mode: 'auto', strategy: 'reset_aware',
      accounts: [{ id: 1, label: 'A', state: 'enabled', verification_state: 'verified', unlimited: false, plan: null, sessions: 0, exhausted_until: null,
        long: { used_percent: used, resets_at: at(resetHours), limit_seconds: 604800, observed_at: at(0), history: [{ at: now - 30 * HOUR_MS, used, resetsAt: now + resetHours * HOUR_MS }] }, short: null }],
    },
    null,
  );
}

beforeEach(() => resetPaceCache());
afterEach(() => {
  resetPaceCache();
  vi.useRealTimers();
});

describe('quota pace worker', () => {
  it('selects every switched-on engine with an account, due at once on a cold cache', () => {
    const owner = memoryOwner(seed());
    const options = quotaPaceWorkerOptions({ compute: vi.fn(), publish: vi.fn() }, vi.fn());
    const work = options.select(owner.state.snapshot(), Date.now());
    expect(work.map((w) => [w.key, w.dueAt])).toEqual([
      ['quota-pace:codex', 0],
      ['quota-pace:claude', 0],
    ]);
    owner.close();
  });

  it('publishes quota.pace.updated only when the verdict or a rendered text changes', async () => {
    const owner = memoryOwner(seed());
    const publish = vi.fn();
    let used = 15;
    const compute = vi.fn(async (engine: Engine, _previous: unknown, now: number) => pace(engine, now, used));
    const options = quotaPaceWorkerOptions({ compute, publish }, vi.fn());
    const [, claude] = options.select(owner.state.snapshot(), Date.now());
    await options.run(claude!);
    expect(compute).toHaveBeenLastCalledWith('claude', null, expect.any(Number));
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenLastCalledWith({ engine: 'claude', verdict: 'room' });
    const first = readEnginePace('claude')!;
    // Same readings: the same text, nothing to announce; hysteresis starts from the cached verdict.
    await options.run(claude!);
    expect(compute).toHaveBeenLastCalledWith('claude', { verdict: 'room', since: first.verdict_since }, expect.any(Number));
    expect(publish).toHaveBeenCalledTimes(1);
    // A changed reading changes the text.
    used = 40;
    await options.run(claude!);
    expect(publish).toHaveBeenCalledTimes(2);
    owner.close();
  });

  it('waits a minute after a change and otherwise looks again within five minutes or after the next event', async () => {
    const owner = memoryOwner(seed());
    const now = Date.parse('2026-11-28T12:00:00Z');
    const options = quotaPaceWorkerOptions(
      { compute: async (engine) => pace(engine, now, 15, engine === 'codex' ? 0.02 : 120), publish: vi.fn() },
      vi.fn(),
    );
    const work = options.select(owner.state.snapshot(), now);
    for (const w of work) await options.run(w);
    expect(readEnginePaceEntry('claude')!.revision).toBe(work[1]!.revision);
    // Unchanged inputs: five minutes, or a minute after the next reset, never sooner than a minute.
    const again = Object.fromEntries(options.select(owner.state.snapshot(), now).map((w) => [w.key, w.dueAt]));
    expect(again['quota-pace:claude']).toBe(now + PACE_REFRESH_MS);
    // Codex resets in 72 s: looked at a minute after that reset.
    expect(again['quota-pace:codex']).toBe(now + 72_000 + 60_000);
    // Changed inputs (another revision): due a minute after the last pass.
    const changed = memoryOwner(seed([{ name: 'quota_limit_percent', version: '90', updatedAt: '2026-11-28T12:00:00Z' }]));
    const due = options.select(changed.state.snapshot(), now).find((w) => w.key === 'quota-pace:claude')!;
    expect(due.dueAt).toBe(now + PACE_MIN_INTERVAL_MS);
    owner.close();
    changed.close();
  });

  it('forgets the pace of an engine that was switched off', () => {
    writeEnginePace('grok', pace('grok', Date.now(), 10));
    const owner = memoryOwner(seed());
    quotaPaceWorkerOptions({ compute: vi.fn(), publish: vi.fn() }, vi.fn()).select(owner.state.snapshot(), Date.now());
    expect(readEnginePace('grok')).toBeNull();
    owner.close();
  });

  it('names the next reset or dry boundary as its next event', () => {
    const now = Date.parse('2026-11-28T12:00:00Z');
    const p = pace('claude', now, 15, 10);
    expect(paceNextEventAt(p, now)).toBe(now + 10 * HOUR_MS);
  });
});

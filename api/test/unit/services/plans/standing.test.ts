import { describe, expect, it } from 'vitest';
import { operatorAttention, planStanding } from '../../../../src/services/plans/admin.js';
import { inView, sortRows, viewCounts } from '../../../../src/services/plans/console.js';
import { PLAN_RESTING_MS, type PlanHead, type PlanStanding } from '../../../../src/services/plans/contract.js';

const NOW = Date.parse('2026-12-29T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const plan = (state: string, updatedAt: string, coordinatorDetachedAt: string | null = null) => ({ state, updatedAt, coordinatorDetachedAt, coordinatorAssignment: null }) as unknown as PlanHead;
const asked = [{ state: 'asked' }] as { state: 'asked' }[];

describe('where a plan stands', () => {
  it('is work under way only while an active plan has its coordinator connected', () => {
    // Connected counts, however long ago the plan itself changed.
    expect(planStanding(plan('active', ago(10 * PLAN_RESTING_MS)), [], true, NOW)).toBe('working');
    expect(planStanding(plan('active', ago(1000), ago(1000)), [], false, NOW)).toBe('open');
    for (const state of ['draft', 'paused', 'closing']) expect(planStanding(plan(state, ago(1000)), [], true, NOW)).toBe('open');
    expect(planStanding(plan('completed', ago(1000)), [], true, NOW)).toBe('finished');
  });

  it('rests three days after the last change or after the agent left, whichever came later', () => {
    const old = ago(5 * PLAN_RESTING_MS);
    expect(planStanding(plan('active', ago(PLAN_RESTING_MS - 1), old), [], false, NOW)).toBe('open');
    expect(planStanding(plan('active', ago(PLAN_RESTING_MS), old), [], false, NOW)).toBe('resting');
    // An agent that worked for days without writing into the plan has only just left.
    expect(planStanding(plan('active', old, ago(1000)), [], false, NOW)).toBe('open');
    expect(planStanding(plan('paused', old), [], false, NOW)).toBe('resting');
  });

  it('never rests while a question waits for the operator', () => {
    const quiet = plan('active', ago(5 * PLAN_RESTING_MS));
    expect(planStanding(quiet, asked, false, NOW)).toBe('open');
    expect(operatorAttention(quiet, asked, { connected: false, takeover_open: true }, 'open')).toEqual({ decisions: 1, coordinator_lost: true });
    expect(operatorAttention(quiet, [], { connected: false, takeover_open: true }, 'resting')).toEqual({ decisions: 0, coordinator_lost: false });
  });
});

describe('the console list by standing', () => {
  const row = (slug: string, standing: PlanStanding, extra: { operator_decisions?: number; coordinator_lost?: boolean; updated_at?: string } = {}) => {
    const { operator_decisions = 0, coordinator_lost = false, updated_at = '2026-12-01T00:00:00Z' } = extra;
    return { slug, standing, operator_decisions, coordinator_lost, updated_at, needs_operator: operator_decisions > 0 || coordinator_lost };
  };

  it('keeps each group together, so a page break never splits one', () => {
    const rows = [
      row('finished-today', 'finished', { updated_at: '2026-12-29T00:00:00Z' }),
      row('resting', 'resting'),
      row('open', 'open'),
      row('working-old', 'working'),
      row('working-new', 'working', { updated_at: '2026-12-28T00:00:00Z' }),
      row('lost', 'open', { coordinator_lost: true }),
      row('question', 'working', { operator_decisions: 1 }),
    ];
    expect(sortRows(rows).map((entry) => entry.slug)).toEqual(['question', 'lost', 'working-new', 'working-old', 'open', 'resting', 'finished-today']);
  });

  it('counts per tab what it lists and what of it needs the operator', () => {
    expect(viewCounts([row('a', 'working', { operator_decisions: 1 }), row('b', 'open', { coordinator_lost: true }), row('c', 'resting'), row('d', 'finished')])).toEqual({
      progress: { total: 1, needs_operator: 1 },
      open: { total: 2, needs_operator: 1 },
      finished: { total: 1, needs_operator: 0 },
    });
    expect([inView('open', 'resting'), inView('progress', 'resting')]).toEqual([true, false]);
  });
});

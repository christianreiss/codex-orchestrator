import { describe, expect, it } from 'vitest';
import { allowedMoves, assertDependencies, assertMove, assertUpdateMove, updateMoves, findCycle, isReady, waitingOn, addCheckToSummary, emptyChecksSummary } from '../../../../src/services/plans/steps.js';
import { assertKeep, assertVerifyEvidence, ledgerInState, ledgerTarget, openLedger } from '../../../../src/services/plans/ledger.js';
import { clearBlockersHint, hasBlockers, planBlockers } from '../../../../src/services/plans/completion.js';
import { LEDGER_STATES, parseInput, PLAN_STEPS_PER_CALL, planReviewInput, planStepInput, type ComplaintRow, type DecisionRow, type LedgerRow, type StepRow } from '../../../../src/services/plans/contract.js';

const step = (stepKey: string, status: string, dependsOn: string[] = [], extra: Partial<StepRow> = {}) =>
  ({ id: `id-${stepKey}`, stepKey, status, dependsOn, blockedReason: null, position: 0, ...extra }) as StepRow;
const decision = (decisionKey: string, state: string, blocksStepKeys: string[]) => ({ decisionKey, state, blocksStepKeys }) as DecisionRow;
const entry = (state: string, kind = 'dir', extra: Partial<LedgerRow> = {}) =>
  ({ id: `l-${state}-${kind}`, kind, locator: `/tmp/${kind}`, state, serverRef: null, ...extra }) as LedgerRow;

describe('plan step transitions', () => {
  it('moves a step through work, review, rejection and acceptance', () => {
    expect(allowedMoves(step('P1', 'pending'))).toEqual(['in_progress', 'blocked', 'dropped', 'declined']);
    expect(() => assertMove(step('P1', 'pending'), 'in_progress')).not.toThrow();
    expect(() => assertMove(step('P1', 'in_progress'), 'review')).not.toThrow();
    expect(() => assertMove(step('P1', 'review'), 'reopened')).not.toThrow();
    expect(() => assertMove(step('P1', 'reopened'), 'in_progress')).not.toThrow();
    expect(() => assertMove(step('P1', 'review'), 'accepted')).not.toThrow();
  });

  it('reopens an accepted step only through a complaint, and never leaves dropped or declined', () => {
    expect(allowedMoves(step('P1', 'accepted'))).toEqual(['reopened']);
    expect(() => assertMove(step('P1', 'accepted'), 'in_progress')).toThrow(expect.objectContaining({ code: 'plan_transition_invalid' }));
    expect(allowedMoves(step('P1', 'dropped'))).toEqual([]);
    expect(allowedMoves(step('P1', 'declined'))).toEqual([]);
  });

  it('returns a blocked step only to the status it was blocked from', () => {
    const blocked = step('P1', 'blocked', [], { blockedReason: { kind: 'external', text: 'waiting', previous: 'in_progress' } });
    expect(allowedMoves(blocked)).toEqual(['in_progress', 'declined']);
    expect(() => assertMove(blocked, 'pending')).toThrow(expect.objectContaining({ code: 'plan_transition_invalid', extra: expect.objectContaining({ from: 'blocked', to: 'pending' }) }));
  });

  // Feedback b197c313 / aa847e55: an update refusal on a pending step offered
  // in_progress, which update then refused with a different list.
  it('offers an update refusal only what update can do, and says how a pending step starts', () => {
    expect(updateMoves(step('P1', 'pending'))).toEqual(['blocked', 'dropped']);
    expect(updateMoves(step('P1', 'reopened'))).toEqual(['blocked', 'dropped']);
    expect(updateMoves(step('P1', 'in_progress'))).toEqual(['review', 'blocked']);
    expect(updateMoves(step('P1', 'blocked', [], { blockedReason: { kind: 'external', text: 'w', previous: 'review' } }))).toEqual(['review']);
    for (const to of ['review', 'in_progress'] as const) {
      expect(() => assertUpdateMove(step('P1', 'pending'), to)).toThrow(
        expect.objectContaining({
          code: 'plan_transition_invalid',
          extra: expect.objectContaining({ from: 'pending', to, allowed: ['blocked', 'dropped'], next_step: expect.stringContaining('action=claim') }),
        }),
      );
    }
    expect(() => assertUpdateMove(step('P1', 'in_progress'), 'review')).not.toThrow();
    expect(() => assertUpdateMove(step('P1', 'review'), 'accepted')).toThrow(expect.objectContaining({ extra: expect.not.objectContaining({ next_step: expect.anything() }) }));
  });

  it('drops only pending or reopened steps', () => {
    expect(() => assertMove(step('P1', 'reopened'), 'dropped')).not.toThrow();
    expect(() => assertMove(step('P1', 'review'), 'dropped')).toThrow(expect.objectContaining({ code: 'plan_transition_invalid' }));
  });
});

describe('plan step dependencies', () => {
  it('finds a cycle and names it', () => {
    expect(findCycle([{ stepKey: 'A', dependsOn: ['C'] }, { stepKey: 'B', dependsOn: ['A'] }, { stepKey: 'C', dependsOn: ['B'] }])).toEqual(['A', 'C', 'B', 'A']);
    expect(findCycle([{ stepKey: 'A', dependsOn: [] }, { stepKey: 'B', dependsOn: ['A'] }])).toBeNull();
  });

  it('rejects cycles, self-dependencies and unknown steps', () => {
    expect(() => assertDependencies([{ stepKey: 'A', dependsOn: ['B'] }, { stepKey: 'B', dependsOn: ['A'] }])).toThrow(/cycle: A → B → A/);
    expect(() => assertDependencies([{ stepKey: 'A', dependsOn: ['A'] }])).toThrow(/depends on itself/);
    expect(() => assertDependencies([{ stepKey: 'A', dependsOn: ['Z'] }])).toThrow(/unknown step Z/);
  });

  it('derives readiness from accepted or dropped dependencies and open or asked decisions', () => {
    const steps = [step('A', 'accepted'), step('B', 'dropped'), step('C', 'pending', ['A', 'B']), step('D', 'pending', ['C'])];
    expect(isReady(steps[2]!, steps, [])).toBe(true);
    expect(waitingOn(steps[3]!, steps, [])).toEqual({ steps: ['C'], decisions: [] });
    expect(isReady(steps[2]!, steps, [decision('D-1', 'open', ['C'])])).toBe(false);
    expect(isReady(steps[2]!, steps, [decision('D-1', 'asked', ['C'])])).toBe(false);
    expect(isReady(steps[2]!, steps, [decision('D-1', 'decided', ['C'])])).toBe(true);
    expect(isReady(step('E', 'in_progress'), steps, [])).toBe(false);
  });

  it('keeps counts and the last three checks in the step summary', () => {
    let summary = emptyChecksSummary() as Record<string, unknown>;
    for (const [n, outcome] of ['pass', 'fail', 'pass', 'error'].entries()) summary = addCheckToSummary(summary, { id: String(n), name: `c${n}`, outcome, ran_at: `t${n}` });
    expect(summary).toMatchObject({ total: 4, pass: 2, fail: 1, error: 1, skipped: 0 });
    expect((summary.last as { id: string }[]).map((check) => check.id)).toEqual(['3', '2', '1']);
  });
});

describe('plan ledger', () => {
  it('moves entries forward only', () => {
    expect(ledgerTarget(entry('active'), 'mark_removed')).toBe('removed');
    expect(ledgerTarget(entry('removed'), 'verify')).toBe('verified');
    expect(ledgerTarget(entry('active'), 'keep')).toBe('kept');
    expect(ledgerTarget(entry('removed'), 'keep')).toBe('kept');
    for (const [state, action] of [['active', 'verify'], ['verified', 'mark_removed'], ['kept', 'verify'], ['verified', 'keep'], ['removed', 'mark_removed']] as const)
      expect(() => ledgerTarget(entry(state), action), `${state} ${action}`).toThrow(expect.objectContaining({ code: 'plan_transition_invalid' }));
  });

  it('demands evidence for agent kinds and a reason for every keep', () => {
    expect(() => assertVerifyEvidence(entry('removed', 'dir'), undefined)).toThrow(/evidence/);
    expect(() => assertVerifyEvidence(entry('removed', 'worktree', { serverRef: { table: 'git_worktrees', id: 'x' } }), undefined)).not.toThrow();
    expect(() => assertKeep('pending_merge', undefined, 'waits', false)).toThrow(/ref/);
    expect(() => assertKeep('deliverable', undefined, undefined, false)).toThrow(/text/);
    expect(() => assertKeep('operator_kept', 'D-1', 'operator said so', false)).toThrow(/operator/);
    expect(() => assertKeep('operator_kept', 'D-1', 'operator said so', true)).not.toThrow();
  });

  it('counts active and removed entries as open', () => {
    expect(openLedger([entry('active'), entry('removed', 'file'), entry('verified', 'db'), entry('kept', 'image')]).map((row) => row.state)).toEqual(['active', 'removed']);
  });

  it('filters by one state or by what still blocks completion', () => {
    const all = [entry('active'), entry('verified', 'merge_request'), entry('removed', 'file'), entry('kept', 'image')];
    expect(ledgerInState(all)).toEqual(all);
    expect(ledgerInState(all, 'open')).toEqual(openLedger(all));
    for (const state of LEDGER_STATES) expect(ledgerInState(all, state).map((row) => row.state)).toEqual([state]);
  });
});

describe('plan completion blockers', () => {
  const base = {
    plan: { target: { statement: 'done', criteria: [{ id: 'C1', assessment: { met: true, evidence: 'gate green' } }] } },
    steps: [step('A', 'accepted'), step('B', 'dropped')],
    complaints: [] as ComplaintRow[],
    decisions: [decision('D-1', 'decided', [])],
    ledger: [entry('verified'), entry('kept', 'branch')],
  };

  it('is empty when the plan may complete', () => {
    expect(hasBlockers(planBlockers(base))).toBe(false);
  });

  it('names each class of blocker', () => {
    expect(planBlockers({ ...base, steps: [...base.steps, step('C', 'review')] }).steps).toEqual([{ step_key: 'C', status: 'review' }]);
    expect(planBlockers({ ...base, complaints: [{ complaintKey: 'C-1', stepId: 'id-A', state: 'open' } as ComplaintRow] }).complaints).toEqual([{ complaint_key: 'C-1', step_key: 'A' }]);
    expect(planBlockers({ ...base, decisions: [decision('D-2', 'open', []), decision('D-3', 'asked', [])] }).decisions).toEqual([
      { decision_key: 'D-2', state: 'open' },
      { decision_key: 'D-3', state: 'asked' },
    ]);
    expect(planBlockers({ ...base, plan: { target: { statement: 'x', criteria: [{ id: 'C2' }] } } }).criteria).toEqual([{ id: 'C2' }]);
    expect(planBlockers({ ...base, ledger: [entry('active'), entry('removed', 'file')] }).ledger.map((row) => row.state)).toEqual(['active', 'removed']);
  });

  // Feedback 1223935a: a criteria blocker listed bare ids without saying how to assess them.
  it('says how to clear only the kinds that block', () => {
    expect(clearBlockersHint(planBlockers(base))).toBe('');
    const hint = clearBlockersHint(planBlockers({ ...base, plan: { target: { statement: 'x', criteria: [{ id: 'C2' }] } }, ledger: [entry('removed')] }));
    expect(hint).toContain('plan_update criteria_assess');
    expect(hint).toContain('expected_revision');
    expect(hint).toMatch(/^criteria: .* ledger: /);
    expect(hint).not.toContain('complaints:');
  });
});

describe('one step or several in one call (feedback f8a34d49)', () => {
  const call = { request_id: 'req-12345', plan: 'p' };
  const result = { summary: 'done', shas: ['abcdef1'] };
  const submit = (key: string) => ({ step: key, result });
  const review = (key: string) => ({ step: key, expected_revision: 2, verdict: 'accept', evidence: 'read' });
  const fields = (run: () => unknown): string[] => {
    try {
      run();
    } catch (error) {
      expect(error).toMatchObject({ code: 'validation_failed', status: 422 });
      return (error as { extra: { field_errors: Array<{ field: string }> } }).extra.field_errors.map((entry) => entry.field);
    }
    return [];
  };
  const step = (input: object) => fields(() => parseInput(planStepInput, { ...call, action: 'claim', ...input }));
  const reviewed = (input: object) => fields(() => parseInput(planReviewInput, { ...call, ...input }));

  it('takes a single call as before, and names what it lacks', () => {
    expect(step({ step: 'P1' })).toEqual([]);
    expect(step({})).toEqual(['step']);
    expect(reviewed(review('P1'))).toEqual([]);
    expect(reviewed({ step: 'P1' })).toEqual(['expected_revision', 'verdict', 'evidence']);
  });

  it('takes several entries, each complete in itself, and no per-step field beside them', () => {
    expect(step({ status: 'review', steps: [submit('P1'), { ...submit('P2'), force: true }] })).toEqual([]);
    expect(step({ status: 'review', steps: [submit('P1'), { step: 'P2' }] })).toEqual(['steps.1.result']);
    expect(step({ status: 'review', step: 'P1', force: true, steps: [submit('P2')] })).toEqual(['step', 'force']);
    expect(reviewed({ steps: [review('P1'), review('P2')] })).toEqual([]);
    expect(reviewed({ steps: [review('P1'), { ...review('P2'), evidence: ' ' }] })).toEqual(['steps.1.evidence']);
    expect(reviewed({ evidence: 'all of them', steps: [review('P1')] })).toEqual(['evidence']);
  });

  it('takes each step once and a bounded number of them', () => {
    expect(reviewed({ steps: [review('P1'), review('P1')] })).toEqual(['steps.1.step']);
    const many = (count: number) => Array.from({ length: count }, (_, index) => submit(`P${index}`));
    expect(step({ status: 'review', steps: many(PLAN_STEPS_PER_CALL) })).toEqual([]);
    expect(step({ status: 'review', steps: many(PLAN_STEPS_PER_CALL + 1) })).toEqual(['steps']);
    expect(step({ status: 'review', steps: [] })).toEqual(['steps']);
  });
});

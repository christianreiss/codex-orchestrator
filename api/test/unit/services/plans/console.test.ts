import { describe, expect, it } from 'vitest';
import { detail } from '../../../../src/services/plans/console.js';
import type { DecisionRow, PlanHead } from '../../../../src/services/plans/contract.js';

const plan = {
  id: '3f2a9c10-0000-4000-8000-000000000001', slug: 'audit', title: 'Audit', state: 'active', outcome: null, revision: 3, projectId: null, coordinatorAddressId: null,
  requester: { kind: 'admin', id: '1' }, target: { statement: 'Done.', criteria: [] }, rules: {}, journalTail: [],
} as unknown as PlanHead;
const decision = (decisionKey: string, batchKey: string | null) =>
  ({ id: `d-${decisionKey}`, planId: plan.id, decisionKey, batchKey, batchGroup: null, title: decisionKey, question: '?', options: [], state: 'asked', blocksStepKeys: [], revision: 1 }) as unknown as DecisionRow;

describe('the console plan detail', () => {
  it('names each decision group as the board stores it, beside the plan\'s own key', () => {
    const { decisions } = detail({} as never, { plan, steps: [], decisions: [decision('A1', 'audit'), decision('A2', null)], complaints: [], ledger: [], handoffs: [] }, null);
    // `question_answer_group` finds a group only under the key its questions were stored with.
    expect(decisions.map((row) => [row.batch_key, row.board_batch_key])).toEqual([['audit', 'p3f2a9c10:audit'], [null, null]]);
  });
});

import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { snapshot } from './fixtures.js';
import {
  isQuestionSubjectKind,
  openDecisionPoints,
  questionBlocks,
  questionWaitsFor,
  registerQuestionSubject,
} from '../../../../src/services/board/questions/blocking.js';

const now = '2026-12-15T10:00:00.000Z';

/** One question with a recipient in `status`, one answer and its current or stale handling. */
function world(options: {
  state: 'open' | 'closed';
  recipient: 'pending' | 'answered' | 'closed' | null;
  point: 'none' | 'open' | 'decided' | 'stale' | 'resolved';
}) {
  const questionId = randomUUID(),
    answerId = randomUUID();
  const question = {
    id: questionId, projectId: 1, boardId: null, cardId: null, subjectKind: 'project', subjectId: '1', authorId: 'agent:a',
    kind: 'question', answerMode: 'text', choices: null, recommendedChoiceId: null, recommendedReason: null, batchKey: null,
    batchTitle: null, state: options.state, outcome: null, outcomeChoiceId: null, outcomeNote: null, outcomeById: null,
    revision: 1, channel: 'mcp', createdAt: now, updatedAt: now, closedAt: null, closedById: null,
  };
  const recipients = options.recipient
    ? [{ questionId, recipientId: 'admin:1', status: options.recipient, round: 1, requestedAt: now, answeredAt: null, answerMessageId: null, closedAt: null }]
    : [];
  const answer = {
    id: answerId, questionId, authorId: 'agent:b', kind: 'answer', choiceId: null, targetIds: [], revision: 2, channel: 'mcp',
    createdAt: now, editedAt: null, bodyPreview: 'Two points', bodyLength: 10,
  };
  const point =
    options.point === 'resolved'
      ? { id: 'p', summary: 'Done', status: 'resolved' }
      : { id: 'p', summary: 'Which option?', status: 'needs_author_decision', assignee_id: 'admin:1', ...(options.point === 'decided' ? { answer: 'B' } : {}) };
  const handling =
    options.point === 'none'
      ? []
      : [{ messageId: answerId, messageRevision: options.point === 'stale' ? 1 : 2, revision: 1, points: [point], updatedById: 'agent:a', updatedAt: now }];
  const state = snapshot({
    boardQuestions: [question],
    boardQuestionRecipients: recipients,
    boardQuestionMessages: [answer],
    boardAnswerHandling: handling,
  });
  return { state, question: state.table('boardQuestions').get(questionId)! };
}

describe('questionBlocks', () => {
  // [state, recipient, decision point, blocks]
  const table: [('open' | 'closed'), ('pending' | 'answered' | 'closed' | null), ('none' | 'open' | 'decided' | 'stale' | 'resolved'), boolean][] = [
    ['open', 'pending', 'none', true],
    ['open', 'answered', 'none', false],
    ['open', 'closed', 'none', false],
    ['open', null, 'none', false],
    ['open', 'answered', 'open', true],
    ['open', 'answered', 'decided', false],
    ['open', 'answered', 'stale', false],
    ['open', 'answered', 'resolved', false],
    ['open', 'pending', 'decided', true],
    ['closed', 'pending', 'none', false],
    ['closed', 'answered', 'open', false],
  ];
  it.each(table)('a %s question, recipient %s, decision point %s → blocks %s', (state, recipient, point, blocks) => {
    const { state: view, question } = world({ state, recipient, point });
    expect(questionBlocks(view, question)).toBe(blocks);
  });

  it('names who an open question waits for: pending recipients and decision assignees', () => {
    const pending = world({ state: 'open', recipient: 'pending', point: 'none' });
    expect(questionWaitsFor(pending.state, pending.question)).toEqual(['admin:1']);
    const decision = world({ state: 'open', recipient: 'answered', point: 'open' });
    expect(questionWaitsFor(decision.state, decision.question)).toEqual(['admin:1']);
    expect(openDecisionPoints(decision.state, decision.question.id).map((entry) => entry.point.id)).toEqual(['p']);
    const closed = world({ state: 'closed', recipient: 'pending', point: 'open' });
    expect(questionWaitsFor(closed.state, closed.question)).toEqual([]);
  });
});

describe('question subjects', () => {
  it('accepts card and project, and other kinds only once a module registers them', () => {
    expect(isQuestionSubjectKind('card')).toBe(true);
    expect(isQuestionSubjectKind('project')).toBe(true);
    expect(isQuestionSubjectKind('plan_decision')).toBe(false);
    registerQuestionSubject('plan_decision', () => undefined);
    expect(isQuestionSubjectKind('plan_decision')).toBe(true);
    expect(() => registerQuestionSubject('card', () => undefined)).toThrow();
    expect(() => registerQuestionSubject('Not-Valid', () => undefined)).toThrow();
  });
});

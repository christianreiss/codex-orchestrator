/**
 * How the author of a question handled each answer, per answer revision
 * (`board_answer_handling`, ported from the original board's inbox handling).
 *
 * The author records points for an answer they received:
 *   - `in_progress`: being worked on (the answer stays "new" in the inbox);
 *   - `resolved`: done;
 *   - `waiting_on_other`: asked someone else, linked to a later follow-up in the
 *     same thread addressed to someone other than the author;
 *   - `needs_author_decision`: someone must decide before work goes on, named
 *     by `assignee_id`: the author, or a console user who may participate (an
 *     agent's operator). Only that assignee answers the point
 *     (`inbox_answer_decision`), and until then the question blocks.
 *
 * An undecided decision point can never be replaced or dropped, and a decided
 * one keeps its id. A new revision of the answer starts with no handling: the
 * author has to look at the corrected text again.
 */
import { LIMITS } from '../constants.js';
import { BoardError, fieldError, forbidden, notFound, validation } from '../errors.js';
import { isQuestionRecipient } from '../members.js';
import { stageInsert, stageUpdate, type BoardStateView } from '../model.js';
import { principalAdminId } from '../principal.js';
import { stageBoardEvent } from '../feed.js';
import type { BoardCommand } from '../model.js';
import { settleQuestion, type QuestionCommand } from './ask.js';
import {
  currentHandling,
  handlingPoints,
  questionBlocks,
  type DecisionPoint,
  type HandlingPoint,
  type HandlingRow,
  type QuestionMessageRow,
  type QuestionRow,
} from './blocking.js';

export const HANDLING_LIMITS = { pointsMax: 30, summaryMax: 1000, answerMax: 4000 } as const;
const POINT_ID = /^[A-Za-z0-9._:-]{1,64}$/;
const STATUSES = ['in_progress', 'resolved', 'waiting_on_other', 'needs_author_decision'] as const;

interface Answer {
  message: Readonly<QuestionMessageRow>;
  question: Readonly<QuestionRow>;
}

/** An answer or reply someone other than the question's author wrote. */
function loadAnswer(view: BoardStateView, raw: unknown): Answer {
  if (typeof raw !== 'string' || !raw) throw validation([fieldError('message_id', 'required', 'Name the answer by its message id.')]);
  const message = view.table('boardQuestionMessages').get(raw);
  const question = message ? view.table('boardQuestions').get(message.questionId) : undefined;
  if (!message || !question || (message.kind !== 'answer' && message.kind !== 'reply') || message.authorId === question.authorId)
    throw notFound('Answer', raw);
  const project = view.table('coordProjects').get(question.projectId);
  if (!project || project.archivedAt) throw notFound('Project', question.projectId);
  return { message, question };
}

function checkRevisions(answer: Answer, current: Readonly<HandlingRow> | undefined, input: { expected_message_revision?: unknown; expected_handling_revision?: unknown }) {
  const handlingRevision = current?.revision ?? 0;
  for (const field of ['expected_message_revision', 'expected_handling_revision'] as const)
    if (typeof input[field] !== 'number' || !Number.isSafeInteger(input[field]))
      throw validation(
        [fieldError(field, 'required', `Send ${field} (currently message ${answer.message.revision}, handling ${handlingRevision}).`)],
        undefined,
        [answer.message.id],
      );
  if (input.expected_message_revision !== answer.message.revision || input.expected_handling_revision !== handlingRevision)
    throw new BoardError('version_conflict', 'The answer or its handling changed since it was read. Read it again.', {
      ids: [answer.message.id],
      details: { message_revision: answer.message.revision, handling_revision: handlingRevision },
    });
}

const invalidPoint = (index: number, message: string, next?: string) =>
  validation([fieldError(`points.${index}`, 'invalid_point', message, next)]);

function parsePoint(command: QuestionCommand, answer: Answer, raw: unknown, index: number): HandlingPoint {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalidPoint(index, 'Each point is an object.');
  const { id, summary, status, followup_message_id, assignee_id, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length) throw invalidPoint(index, `Unknown fields: ${Object.keys(rest).join(', ')}.`);
  if (typeof id !== 'string' || !POINT_ID.test(id)) throw invalidPoint(index, 'id is 1 to 64 characters of A-Z, a-z, 0-9 and ._:-');
  const text = typeof summary === 'string' ? summary.trim() : '';
  if (!text) throw invalidPoint(index, 'Every point needs a summary.');
  if (text.length > HANDLING_LIMITS.summaryMax) throw invalidPoint(index, `A summary is at most ${HANDLING_LIMITS.summaryMax} characters.`);
  if (!(STATUSES as readonly unknown[]).includes(status)) throw invalidPoint(index, `status is ${STATUSES.join(', ')}.`);
  if (status !== 'waiting_on_other' && followup_message_id !== undefined) throw invalidPoint(index, 'followup_message_id belongs to waiting_on_other.');
  if (status !== 'needs_author_decision' && assignee_id !== undefined) throw invalidPoint(index, 'assignee_id belongs to needs_author_decision.');
  if (status === 'waiting_on_other') {
    const followup = typeof followup_message_id === 'string' ? command.ctx.draft.get('boardQuestionMessages', followup_message_id) : undefined;
    const targets = Array.isArray(followup?.targetIds) ? (followup.targetIds as string[]) : [];
    if (
      !followup ||
      followup.questionId !== answer.question.id ||
      followup.kind !== 'followup' ||
      followup.id === answer.message.id ||
      followup.createdAt < answer.message.createdAt ||
      !targets.some((target) => target !== answer.question.authorId)
    )
      throw invalidPoint(index, 'Link a later follow-up of this thread addressed to someone else.', 'Ask with question_followup first, then link its message id.');
    return { id, summary: text, status, followup_message_id: followup.id };
  }
  if (status === 'needs_author_decision') {
    const assignee = typeof assignee_id === 'string' ? assignee_id : '';
    const allowed =
      assignee === answer.question.authorId ||
      (principalAdminId(assignee) !== null && isQuestionRecipient(command.ctx.snapshot, assignee));
    if (!allowed)
      throw invalidPoint(
        index,
        'A decision is addressed to the author of the question or to a console user who may participate.',
        'Use your own principal id or your operator\'s admin id from board_members_list.',
      );
    return { id, summary: text, status, assignee_id: assignee };
  }
  return { id, summary: text, status: status as 'in_progress' | 'resolved' };
}

function saveHandling(
  command: QuestionCommand,
  answer: Answer,
  current: Readonly<HandlingRow> | undefined,
  points: HandlingPoint[],
  type: 'question.answer_handling_recorded' | 'question.answer_decision_recorded',
  resolution: { text: string },
) {
  const { ctx, actor } = command;
  const blockedBefore = questionBlocks(ctx.draft, answer.question);
  const revision = (current?.revision ?? 0) + 1;
  const fields = { revision, points: points as never, updatedById: actor.principalId, updatedAt: command.now };
  if (current) stageUpdate(ctx, 'boardAnswerHandling', [answer.message.id, answer.message.revision], fields);
  else stageInsert(ctx, 'boardAnswerHandling', { messageId: answer.message.id, messageRevision: answer.message.revision, ...fields });
  const { question } = settleQuestion(
    command,
    answer.question,
    blockedBefore,
    { messageId: answer.message.id, byId: actor.principalId, path: actor.channel, choiceId: null, text: resolution.text },
    { keepAnswerChoice: true },
  );
  const card = question.cardId ? ctx.draft.get('boardCards', question.cardId) : undefined;
  stageBoardEvent(command as BoardCommand, {
    projectId: question.projectId,
    type,
    cardId: question.cardId,
    cardRevision: card?.revision ?? null,
    entityType: 'question_message',
    entityId: answer.message.id,
    data: { question_id: question.id, message_id: answer.message.id, message_revision: answer.message.revision, revision, points },
  });
  return { message_id: answer.message.id, message_revision: answer.message.revision, question_id: question.id, revision, points };
}

/** Records how the author handled one answer; replaces the previous points of that answer revision. */
export function recordHandling(
  command: QuestionCommand,
  input: { message_id?: unknown; expected_message_revision?: unknown; expected_handling_revision?: unknown; points?: unknown },
) {
  const answer = loadAnswer(command.ctx.draft, input.message_id);
  if (answer.question.authorId !== command.actor.principalId || command.actor.role === 'read')
    throw forbidden('Only the author of the question records how its answers are handled.', [answer.message.id]);
  const current = currentHandling(command.ctx.draft, answer.message);
  checkRevisions(answer, current, input);
  if (!Array.isArray(input.points)) throw validation([fieldError('points', 'required', 'points is a list.')]);
  if (input.points.length > HANDLING_LIMITS.pointsMax)
    throw validation([fieldError('points', 'max', `At most ${HANDLING_LIMITS.pointsMax} points per answer.`)]);
  const points = new Map<string, HandlingPoint>();
  input.points.forEach((raw, index) => {
    const point = parsePoint(command, answer, raw, index);
    if (points.has(point.id)) throw invalidPoint(index, 'Point ids are unique.');
    points.set(point.id, point);
  });
  for (const point of handlingPoints(current)) {
    if (point.status !== 'needs_author_decision') continue;
    const replacement = points.get(point.id);
    const same =
      replacement?.status === 'needs_author_decision' && replacement.summary === point.summary && replacement.assignee_id === point.assignee_id;
    // A decision once asked stays until it is decided; a decided one keeps its id.
    if (point.answer === undefined && !same)
      throw new BoardError('precondition_failed', 'Open decisions stay until the assignee decides them.', {
        ids: [point.id],
        details: { point, next_step: 'Send the open decision point unchanged.' },
      });
    if (point.answer !== undefined && replacement && !same)
      throw new BoardError('precondition_failed', 'A decided point keeps its id; use a new id for a new point.', { ids: [point.id] });
    if (point.answer !== undefined || same) points.set(point.id, point);
  }
  if (points.size > HANDLING_LIMITS.pointsMax)
    throw validation([fieldError('points', 'max', `At most ${HANDLING_LIMITS.pointsMax} points per answer.`)]);
  return saveHandling(command, answer, current, [...points.values()], 'question.answer_handling_recorded', { text: '' });
}

/** The assignee decides an open `needs_author_decision` point. */
export function answerDecision(
  command: QuestionCommand,
  input: { message_id?: unknown; point_id?: unknown; answer?: unknown; expected_message_revision?: unknown; expected_handling_revision?: unknown },
) {
  const answer = loadAnswer(command.ctx.draft, input.message_id);
  const current = currentHandling(command.ctx.draft, answer.message);
  checkRevisions(answer, current, input);
  const point = handlingPoints(current).find(
    (candidate): candidate is DecisionPoint => candidate.id === input.point_id && candidate.status === 'needs_author_decision',
  );
  if (!point || point.answer !== undefined)
    throw new BoardError('precondition_failed', 'No decision is open for this point.', { ids: [String(input.point_id ?? '')] });
  if (point.assignee_id !== command.actor.principalId || command.actor.role === 'read')
    throw forbidden('Only the person this decision is addressed to can decide it.', [point.id]);
  const text = typeof input.answer === 'string' ? input.answer.trim() : '';
  if (!text) throw validation([fieldError('answer', 'required', 'The decision cannot be empty.')]);
  if (text.length > Math.min(HANDLING_LIMITS.answerMax, LIMITS.bodyMax))
    throw validation([fieldError('answer', 'max', `A decision is at most ${HANDLING_LIMITS.answerMax} characters.`)]);
  const decided: DecisionPoint = { ...point, answer: text, answered_by_id: command.actor.principalId, answered_at: command.now };
  const points = handlingPoints(current).map((candidate) => (candidate.id === point.id ? decided : candidate));
  return saveHandling(command, answer, current, points, 'question.answer_decision_recorded', { text });
}

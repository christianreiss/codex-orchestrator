/**
 * The personal inbox of a principal, computed from owner state per request,
 * and the count the Needs-you signal "N questions wait for your answer" reads.
 *
 * - Waiting for your answer: open questions of live projects where you are a
 *   pending recipient, plus undecided decision points addressed to you on the
 *   current revision of an answer. This is the one rule the inbox counts, the
 *   Questions badge and the Needs-you signal share (`waitingForAnswer`).
 * - New answers: answers and replies others wrote to your questions that you
 *   have not marked read at their current revision and whose handling is
 *   absent or still `in_progress`.
 * - Asked by you, still open.
 *
 * Reading changes nothing. Read markers are set only by `inbox_mark_read`,
 * which the console calls for the answers it actually showed.
 */
import type { OwnerStateSnapshot } from '../../../control-plane/state/store.js';
import { BoardError, fieldError, validation } from '../errors.js';
import { stageInsert, stageUpdate, type BoardStateView } from '../model.js';
import { boardActorFromAdmin, type BoardActor } from '../principal.js';
import { canAnswerQuestion, isRead, questionView, type QuestionCommand } from './ask.js';
import {
  currentHandling,
  handlingPoints,
  type DecisionPoint,
  type HandlingRow,
  type QuestionMessageRow,
  type QuestionRow,
} from './blocking.js';

export const INBOX_LIMITS = { pageDefault: 100, pageMax: 200, markReadMax: 500 } as const;

const liveProject = (view: BoardStateView, projectId: number) => {
  const project = view.table('coordProjects').get(projectId);
  return project && !project.archivedAt ? project : undefined;
};

export interface DecisionForYou {
  question: Readonly<QuestionRow>;
  message: Readonly<QuestionMessageRow>;
  handling: Readonly<HandlingRow>;
  point: DecisionPoint;
}

/**
 * What waits for this principal's answer, and only what they can answer now:
 * the question is open, its project live, they are pending (or the decision
 * point's assignee), and they may write at all.
 */
export function waitingForAnswer(
  view: BoardStateView,
  actor: BoardActor,
  projectId?: number,
): { pending: Readonly<QuestionRow>[]; decisions: DecisionForYou[]; total: number } {
  if (actor.role === 'read') return { pending: [], decisions: [], total: 0 };
  const inScope = (question: Readonly<QuestionRow>) => projectId === undefined || question.projectId === projectId;
  const pending: Readonly<QuestionRow>[] = [];
  for (const recipient of view.table('boardQuestionRecipients').by('recipientId', actor.principalId)) {
    if (recipient.status !== 'pending') continue;
    const question = view.table('boardQuestions').get(recipient.questionId);
    if (question && inScope(question) && canAnswerQuestion(view, actor, question)) pending.push(question);
  }
  const decisions: DecisionForYou[] = [];
  for (const handling of view.table('boardAnswerHandling').all()) {
    const open = handlingPoints(handling).filter(
      (point): point is DecisionPoint =>
        point.status === 'needs_author_decision' && point.answer === undefined && point.assignee_id === actor.principalId,
    );
    if (!open.length) continue;
    const message = view.table('boardQuestionMessages').get(handling.messageId);
    if (!message || message.revision !== handling.messageRevision) continue;
    const question = view.table('boardQuestions').get(message.questionId);
    if (!question || question.state !== 'open' || !inScope(question) || !liveProject(view, question.projectId)) continue;
    for (const point of open) decisions.push({ question, message, handling, point });
  }
  const byAge = (a: { createdAt: string; id: string }, b: { createdAt: string; id: string }) =>
    a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
  pending.sort(byAge);
  decisions.sort((a, b) => byAge(a.message, b.message) || a.point.id.localeCompare(b.point.id));
  return { pending, decisions, total: pending.length + decisions.length };
}

/** Answers others wrote to the actor's questions that are still new to them. */
export function newAnswers(view: BoardStateView, actor: BoardActor, projectId?: number): Map<string, Readonly<QuestionMessageRow>[]> {
  const result = new Map<string, Readonly<QuestionMessageRow>[]>();
  for (const question of view.table('boardQuestions').by('authorId', actor.principalId)) {
    if ((projectId !== undefined && question.projectId !== projectId) || !liveProject(view, question.projectId)) continue;
    const fresh = view
      .table('boardQuestionMessages')
      .by('questionId', question.id)
      .filter((message) => {
        if ((message.kind !== 'answer' && message.kind !== 'reply') || message.authorId === actor.principalId) return false;
        if (isRead(view, actor.principalId, message)) return false;
        const handling = currentHandling(view, message);
        return !handling || handlingPoints(handling).some((point) => point.status === 'in_progress');
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    if (fresh.length) result.set(question.id, fresh);
  }
  return result;
}

export function inboxCounts(view: BoardStateView, actor: BoardActor, projectId?: number) {
  const waiting = waitingForAnswer(view, actor, projectId);
  let fresh = 0;
  for (const messages of newAnswers(view, actor, projectId).values()) fresh += messages.length;
  return {
    /** Questions where you are a pending recipient. */
    open_for_me: waiting.pending.length,
    /** Decision points addressed to you. */
    decisions_for_me: waiting.decisions.length,
    /** Both: the Questions badge and the Needs-you count. */
    waiting_for_you: waiting.total,
    new_answers: fresh,
  };
}

/**
 * The Needs-you count "N questions wait for your answer" of a console user:
 * zero for an inactive user or one whose role may not participate.
 */
export function needsYouQuestionCount(snapshot: OwnerStateSnapshot, userId: number): number {
  const user = snapshot.table('adminUsers').get(userId);
  if (!user || user.active !== 1) return 0;
  return waitingForAnswer(snapshot, boardActorFromAdmin({ id: user.id, name: user.name, accessLevel: user.accessLevel })).total;
}

function cardRef(view: BoardStateView, question: Readonly<QuestionRow>) {
  const card = question.cardId ? view.table('boardCards').get(question.cardId) : undefined;
  if (!card) return null;
  const column = view.table('boardColumns').get(card.columnId);
  return { id: card.id, number: card.number, title: card.title, column: column?.columnKey ?? null, archived: Boolean(card.archivedAt) };
}

/** `inbox_get`: a pure read. */
export function inbox(view: BoardStateView, actor: BoardActor, input: { projectId?: number; includeDone?: boolean; limit?: unknown }) {
  const limit = Math.min(
    Math.max(Math.floor(typeof input.limit === 'number' ? input.limit : INBOX_LIMITS.pageDefault), 1),
    INBOX_LIMITS.pageMax,
  );
  const entry = (question: Readonly<QuestionRow>) => ({ card: cardRef(view, question), question: questionView(view, actor, question) });
  const waiting = waitingForAnswer(view, actor, input.projectId);
  const fresh = newAnswers(view, actor, input.projectId);
  const asked = view
    .table('boardQuestions')
    .by('authorId', actor.principalId)
    .filter(
      (question) =>
        question.state === 'open' &&
        (input.projectId === undefined || question.projectId === input.projectId) &&
        liveProject(view, question.projectId),
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const done: Readonly<QuestionRow>[] = [];
  if (input.includeDone) {
    const byId = new Map<string, Readonly<QuestionRow>>();
    for (const recipient of view.table('boardQuestionRecipients').by('recipientId', actor.principalId)) {
      const question = view.table('boardQuestions').get(recipient.questionId);
      if (question && (recipient.status !== 'pending' || question.state === 'closed')) byId.set(question.id, question);
    }
    for (const question of view.table('boardQuestions').by('authorId', actor.principalId))
      if (question.state === 'closed') byId.set(question.id, question);
    for (const question of byId.values())
      if ((input.projectId === undefined || question.projectId === input.projectId) && liveProject(view, question.projectId)) done.push(question);
    done.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  const questions = (id: string) => view.table('boardQuestions').get(id)!;
  return {
    counts: inboxCounts(view, actor, input.projectId),
    open_for_me: waiting.pending.slice(0, limit).map(entry),
    decisions_for_me: waiting.decisions.slice(0, limit).map((decision) => ({
      ...entry(decision.question),
      message_id: decision.message.id,
      message_revision: decision.message.revision,
      handling_revision: decision.handling.revision,
      point: decision.point,
    })),
    new_answers: [...fresh.entries()].slice(0, limit).map(([questionId, messages]) => ({
      ...entry(questions(questionId)),
      unread_message_ids: messages.map((message) => message.id),
      unread_message_revisions: Object.fromEntries(messages.map((message) => [message.id, message.revision])),
    })),
    asked_by_me: asked.slice(0, limit).map(entry),
    ...(input.includeDone ? { done: done.slice(0, limit).map(entry) } : {}),
  };
}

/**
 * Marks the answers the console showed as read for the actor, at their
 * current revision. With `message_revisions`, a message edited since it was
 * shown stays unread. No feed event.
 */
export function markRead(command: QuestionCommand, input: { message_ids?: unknown; message_revisions?: unknown }) {
  const { ctx, actor } = command;
  if (actor.role === 'read') throw new BoardError('forbidden', 'You may read the board but not mark messages read.');
  if (!Array.isArray(input.message_ids) || !input.message_ids.length)
    throw validation([fieldError('message_ids', 'required', 'Name at least one message id.')]);
  if (input.message_ids.length > INBOX_LIMITS.markReadMax)
    throw validation([fieldError('message_ids', 'max', `At most ${INBOX_LIMITS.markReadMax} messages per call.`)]);
  const revisions = input.message_revisions;
  if (revisions !== undefined && (revisions === null || typeof revisions !== 'object' || Array.isArray(revisions)))
    throw validation([fieldError('message_revisions', 'format', 'message_revisions maps message ids to the revisions shown.')]);
  const unique = [...new Set(input.message_ids.map(String))];
  let marked = 0,
    alreadyRead = 0;
  const unknown: string[] = [],
    stale: string[] = [];
  for (const id of unique) {
    const message = ctx.draft.get('boardQuestionMessages', id);
    if (!message) {
      unknown.push(id);
      continue;
    }
    const shown = (revisions as Record<string, unknown> | undefined)?.[id];
    if (shown !== undefined && shown !== message.revision) {
      stale.push(id);
      continue;
    }
    const existing = ctx.draft.get('boardMessageReads', [actor.principalId, id]);
    if (existing?.messageRevision === message.revision) {
      alreadyRead++;
      continue;
    }
    if (existing) stageUpdate(ctx, 'boardMessageReads', [actor.principalId, id], { messageRevision: message.revision, readAt: command.now });
    else stageInsert(ctx, 'boardMessageReads', { readerId: actor.principalId, messageId: id, messageRevision: message.revision, readAt: command.now });
    marked++;
  }
  return { marked, already_read: alreadyRead, unknown, stale };
}

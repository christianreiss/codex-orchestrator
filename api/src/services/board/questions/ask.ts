/**
 * Addressed questions: ask, answer, reply, follow-up, close and edit, ported
 * from the original kanban board and generalised to subjects other than cards.
 *
 * Rows (owned): `board_questions` (the thread, its subject and outcome),
 * `board_question_recipients` (each recipient's own state: pending, answered,
 * or closed when the thread was closed without their answer) and
 * `board_question_messages` (question, answer, reply, followup, close; the
 * body is cold, the owner keeps a preview).
 *
 * Rules:
 * - An answer satisfies only the answering recipient. A post by someone the
 *   question was not addressed to is a `reply` and satisfies nobody.
 * - Closing ends every remaining pending state without crediting an answer.
 * - A follow-up re-pends only the recipients it names, and reopens a closed
 *   question (but not one the author already decided).
 * - No question action moves or revises a card; moving or archiving a card
 *   closes no question.
 * - Reading marks nothing (read markers are set only by `inbox_mark_read`).
 * - Every answer path (MCP, console inbox, agent portal, a group answer with
 *   the recommendations) writes the same rows; the message records who
 *   answered (`author_id`) and through which path (`channel`).
 *
 * Every function here stages into a running owner command and validates
 * against its draft before staging anything, so dry-run and commit refuse
 * alike. `stageQuestionAsk` lets another module ask inside its own command.
 */
import { randomUUID } from 'node:crypto';
import { asc, eq, inArray } from 'drizzle-orm';
import type { Database } from '../../../db/client.js';
import { boardQuestionMessages } from '../../../db/schema.js';
import type { Row } from '../../../control-plane/state/catalog.js';
import type { OwnerMutationContext } from '../../../control-plane/state/runtime.js';
import { cardAccess } from '../access.js';
import { LIMITS } from '../constants.js';
import { BoardError, fieldError, forbidden, notFound, validation } from '../errors.js';
import { stageBoardEvent } from '../feed.js';
import { isQuestionRecipient } from '../members.js';
import { stageInsert, stageUpdate, type BoardCommand, type BoardStateView, type ProjectRow } from '../model.js';
import { canAskQuestion, canCloseOrFollowUp, canReplyAsNonRecipient } from '../permissions.js';
import { actsAsManager, type BoardActor } from '../principal.js';
import {
  ANSWER_MODES,
  BOARD_SUBJECT_KINDS,
  QUESTION_KINDS,
  currentHandling,
  handlingPoints,
  openDecisionPoints,
  questionBlocks,
  questionSubject,
  questionWaitsFor,
  runQuestionResolutionHooks,
  stageQuestionNotice,
  type QuestionChange,
  type QuestionMessageRow,
  type QuestionResolution,
  type QuestionRow,
  type StageQuestionAsk,
} from './blocking.js';

/**
 * What a question change needs from a board command. Narrower than
 * `BoardCommand` so another module can stage a question with only its owner
 * context (`stageQuestionAsk`); the board feed reads no more than this.
 */
export type QuestionCommand = Pick<BoardCommand, 'ctx' | 'actor' | 'now' | 'nowMs'>;

export function questionCommand(ctx: OwnerMutationContext, actor: BoardActor, nowMs = Date.now()): QuestionCommand {
  return { ctx, actor, now: new Date(nowMs).toISOString(), nowMs };
}

// `stageBoardEvent` reads only ctx and actor of its command.
const eventCommand = (command: QuestionCommand) => command as BoardCommand;

export const QUESTION_LIMITS = {
  choicesMax: 20,
  choiceLabelMax: 255,
  /** Choice ids, batch keys and subject ids (the column widths). */
  keyMax: 64,
  reasonMax: 1000,
  batchTitleMax: 255,
  outcomeNoteMax: 1000,
  decisionTextMax: 1000,
  rationaleMax: 4000,
  groupMax: LIMITS.batchItems,
} as const;
const KEY = /^[A-Za-z0-9._:-]{1,64}$/;

export type QuestionMessageKind = 'question' | 'answer' | 'reply' | 'followup' | 'close';
interface Choice {
  id: string;
  label: string;
}

const cap = (text: string, max: number) => (text.length > max ? text.slice(0, max - 1) + '…' : text);

// ── lookups ──────────────────────────────────────────────────────────────────

export function loadQuestion(view: BoardStateView, raw: unknown, field = 'question_id'): Readonly<QuestionRow> {
  if (typeof raw !== 'string' || !raw.trim()) throw validation([fieldError(field, 'required', 'Name the question by its id.')]);
  const question = view.table('boardQuestions').get(raw.trim());
  if (!question) throw notFound('Question', raw);
  return question;
}

/** The question's project, refused once the project is archived. */
function liveProject(view: BoardStateView, projectId: number): ProjectRow {
  const project = view.table('coordProjects').get(projectId);
  if (!project || project.archivedAt) throw notFound('Project', projectId);
  return project as ProjectRow;
}

export function questionChoices(question: Readonly<QuestionRow>): Choice[] {
  return Array.isArray(question.choices) ? (question.choices as unknown as Choice[]) : [];
}

/** May this actor answer this question now: it is open, they are a pending recipient, and its project is live. */
export function canAnswerQuestion(view: BoardStateView, actor: BoardActor, question: Readonly<QuestionRow>): boolean {
  if (actor.role === 'read' || question.state !== 'open') return false;
  const project = view.table('coordProjects').get(question.projectId);
  if (!project || project.archivedAt) return false;
  return view.table('boardQuestionRecipients').get([question.id, actor.principalId])?.status === 'pending';
}

function questionMessages(view: BoardStateView, questionId: string): Readonly<QuestionMessageRow>[] {
  return [...view.table('boardQuestionMessages').by('questionId', questionId)].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
}

/** A post in the thread by someone the question was not addressed to. */
function mayReplyAsNonRecipient(view: BoardStateView, actor: BoardActor, question: Readonly<QuestionRow>): boolean {
  if (actor.role === 'read') return false;
  const card = question.cardId ? view.table('boardCards').get(question.cardId) : undefined;
  return card ? canReplyAsNonRecipient(actor, cardAccess(view, card)) : actsAsManager(actor);
}

/** Deciding (closing with a decision): the author, or a console manager. */
function mayDecide(actor: BoardActor, question: Readonly<QuestionRow>): boolean {
  return actor.role !== 'read' && (question.authorId === actor.principalId || actor.role === 'manage');
}

// ── validation ───────────────────────────────────────────────────────────────

function text(raw: unknown, field: string, label: string, max: number, required = true, ids?: string[]): string {
  if (raw !== undefined && raw !== null && typeof raw !== 'string') throw validation([fieldError(field, 'format', `${label} is text.`)], undefined, ids);
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (required && !value) throw validation([fieldError(field, 'required', `${label} cannot be empty.`)], undefined, ids);
  if (value.length > max) throw validation([fieldError(field, 'max', `${label} is at most ${max} characters.`)], undefined, ids);
  return value;
}

function optionalKey(raw: unknown, field: string, label: string): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || !KEY.test(raw))
    throw validation([fieldError(field, 'format', `${label} is 1 to 64 characters of A-Z, a-z, 0-9 and ._:-`)]);
  return raw;
}

function parseChoices(raw: unknown): Choice[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw validation([fieldError('choices', 'format', 'choices is a list of {id, label}.')]);
  if (raw.length > QUESTION_LIMITS.choicesMax)
    throw validation([fieldError('choices', 'max', `At most ${QUESTION_LIMITS.choicesMax} choices.`)]);
  const seen = new Set<string>();
  return raw.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      throw validation([fieldError(`choices.${index}`, 'format', 'Each choice is {id, label}.')]);
    const { id, label, ...rest } = entry as Record<string, unknown>;
    if (Object.keys(rest).length) throw validation([fieldError(`choices.${index}`, 'format', 'A choice has only id and label.')]);
    const key = optionalKey(id, `choices.${index}.id`, 'A choice id');
    if (!key) throw validation([fieldError(`choices.${index}.id`, 'required', 'Every choice needs an id.')]);
    if (seen.has(key)) throw validation([fieldError(`choices.${index}.id`, 'format', `The choice id "${key}" is used twice.`)]);
    seen.add(key);
    return { id: key, label: text(label, `choices.${index}.label`, 'A choice label', QUESTION_LIMITS.choiceLabelMax) };
  });
}

function checkChoice(choices: readonly Choice[], raw: unknown, field: string, ids?: string[]): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || !choices.some((choice) => choice.id === raw))
    throw validation(
      [fieldError(field, 'format', `Choose one of: ${choices.map((choice) => choice.id).join(', ') || '(this question has no choices)'}.`)],
      undefined,
      ids,
    );
  return raw;
}

/** Validates recipient ids against the members a question may be addressed to. */
export function validateRecipients(command: QuestionCommand, raw: unknown, field = 'recipient_ids'): string[] {
  if (!Array.isArray(raw) || !raw.length)
    throw validation([
      fieldError(field, 'required', 'Name at least one recipient.', 'Use the stable ids from board_members_list (agent:<uuid> or admin:<id>).'),
    ]);
  const unique = [...new Set(raw.map((id) => (typeof id === 'string' ? id.trim() : '')))];
  if (unique.length > LIMITS.recipientsMax)
    throw validation([fieldError(field, 'max', `At most ${LIMITS.recipientsMax} recipients.`)]);
  const bad = unique.filter((id) => !id || !isQuestionRecipient(command.ctx.snapshot, id));
  if (bad.length)
    throw new BoardError('validation_failed', 'Recipients must be active agents or console users who may participate.', {
      ids: bad.filter(Boolean),
      fieldErrors: bad.map((id) =>
        fieldError(
          `${field}.${raw.findIndex((entry) => (typeof entry === 'string' ? entry.trim() : '') === id)}`,
          'not_member',
          `Unknown, inactive or not allowed to answer: ${id || '(empty)'}.`,
          'Use the stable ids from board_members_list.',
        ),
      ),
    });
  if (unique.includes(command.actor.principalId))
    throw validation([fieldError(field, 'format', 'A question cannot be addressed to yourself.')]);
  return unique;
}

// ── staging ──────────────────────────────────────────────────────────────────

function stageMessage(
  command: QuestionCommand,
  question: Readonly<QuestionRow>,
  kind: QuestionMessageKind,
  body: string,
  extra: { choiceId?: string | null; targetIds?: readonly string[] } = {},
): Readonly<QuestionMessageRow> {
  const row = {
    id: randomUUID(),
    questionId: question.id,
    authorId: command.actor.principalId,
    kind,
    body,
    choiceId: extra.choiceId ?? null,
    targetIds: [...(extra.targetIds ?? [])],
    revision: 1,
    channel: command.actor.channel,
    createdAt: command.now,
    editedAt: null,
  } satisfies Row<'boardQuestionMessages'>;
  stageInsert(command.ctx, 'boardQuestionMessages', row);
  return command.ctx.draft.get('boardQuestionMessages', row.id)!;
}

function questionEvent(command: QuestionCommand, question: Readonly<QuestionRow>, type: string, data: Record<string, unknown>, entity?: { type: string; id: string }) {
  const card = question.cardId ? command.ctx.draft.get('boardCards', question.cardId) : undefined;
  stageBoardEvent(eventCommand(command), {
    projectId: question.projectId,
    type,
    cardId: question.cardId,
    cardRevision: card?.revision ?? null,
    entityType: entity?.type ?? 'question',
    entityId: entity?.id ?? question.id,
    data: { question_id: question.id, subject_kind: question.subjectKind, subject_id: question.subjectId, ...data },
  });
}

/** Writes the question row once per change: a new revision, and the outcome when it settles. */
function touchQuestion(command: QuestionCommand, question: Readonly<QuestionRow>, patch: Partial<Row<'boardQuestions'>> = {}) {
  return stageUpdate(command.ctx, 'boardQuestions', question.id, {
    ...patch,
    revision: question.revision + 1,
    updatedAt: command.now,
  }) as Readonly<QuestionRow>;
}

/**
 * After the recipients, messages or handling of an open question changed:
 * bumps its revision and, when it stopped blocking, records the `answered`
 * outcome and runs the resolution hooks inside this command.
 *
 * A recipient's answer names the outcome (its choice and text). A decided
 * `needs_author_decision` point (`keepAnswerChoice`) settles the question
 * without being an answer to it: the outcome keeps the choice of the earlier
 * answer (or of the latest answer, if none settled it before) and takes the
 * decision as its note. The hooks then see the same choice again: `answered`
 * can fire more than once for one question, and hooks treat a repeat as an
 * update of the same decision.
 */
export function settleQuestion(
  command: QuestionCommand,
  question: Readonly<QuestionRow>,
  blockedBefore: boolean,
  resolution: QuestionResolution,
  options: { keepAnswerChoice?: boolean } = {},
): { question: Readonly<QuestionRow>; settled: boolean } {
  const settled = blockedBefore && question.state === 'open' && !questionBlocks(command.ctx.draft, question);
  if (!settled) return { question: touchQuestion(command, question), settled };
  const choiceId = options.keepAnswerChoice
    ? question.outcome === 'answered'
      ? question.outcomeChoiceId
      : (questionMessages(command.ctx.draft, question.id)
          .filter((message) => message.kind === 'answer')
          .at(-1)?.choiceId ?? null)
    : resolution.choiceId;
  const updated = touchQuestion(command, question, {
    outcome: 'answered',
    outcomeChoiceId: choiceId,
    outcomeNote: resolution.text ? cap(resolution.text, QUESTION_LIMITS.outcomeNoteMax) : null,
    outcomeById: resolution.byId,
  });
  runQuestionResolutionHooks(command.ctx, updated, 'answered', { ...resolution, choiceId });
  return { question: updated, settled };
}

// ── ask ──────────────────────────────────────────────────────────────────────

export interface AskSpec {
  projectId: number;
  subjectKind: unknown;
  subjectId?: unknown;
  cardId?: unknown;
  body: unknown;
  recipientIds: unknown;
  kind?: unknown;
  answerMode?: unknown;
  choices?: unknown;
  recommendedChoiceId?: unknown;
  recommendedReason?: unknown;
  batchKey?: unknown;
  batchTitle?: unknown;
}

/** Asks a question inside the running command and returns the staged row. */
export function askQuestion(command: QuestionCommand, spec: AskSpec): Readonly<QuestionRow> {
  const { ctx, actor } = command;
  const view = ctx.draft;
  if (actor.role === 'read') throw forbidden('You may read the board but not ask questions.');
  const project = liveProject(view, spec.projectId);
  if (typeof spec.subjectKind !== 'string' || !spec.subjectKind)
    throw validation([fieldError('subject_kind', 'required', 'Name what the question is about: card, project or a registered subject kind.')]);
  const subjectKind = spec.subjectKind;
  let subjectId: string;
  let cardId: string | null = null;
  let boardId: string | null = null;
  if (subjectKind === 'card') {
    const id = spec.cardId ?? spec.subjectId;
    const card = typeof id === 'string' ? view.table('boardCards').get(id) : undefined;
    if (!card || card.projectId !== project.id) throw notFound('Card', typeof id === 'string' ? id : undefined);
    if (!canAskQuestion(actor, cardAccess(view, card)))
      throw forbidden(
        card.archivedAt ? 'The card is archived; no new questions can be asked on it.' : 'In this lane only managers and agents may ask new questions.',
        [card.id],
      );
    subjectId = card.id;
    cardId = card.id;
    boardId = card.boardId;
  } else {
    if (spec.cardId !== undefined && spec.cardId !== null)
      throw validation([fieldError('card', 'format', 'A card is the subject of card questions only.')]);
    if (subjectKind === 'project') {
      if (spec.subjectId !== undefined && spec.subjectId !== null && String(spec.subjectId) !== String(project.id))
        throw validation([fieldError('subject_id', 'format', 'A project question is about its own project; leave subject_id out.')]);
      subjectId = String(project.id);
    } else {
      const validate = questionSubject(subjectKind);
      if (!validate || (BOARD_SUBJECT_KINDS as readonly string[]).includes(subjectKind))
        throw validation([fieldError('subject_kind', 'format', `No module accepts questions about "${subjectKind}".`, 'Ask about a card or the project.')]);
      if (typeof spec.subjectId !== 'string' || !KEY.test(spec.subjectId))
        throw validation([fieldError('subject_id', spec.subjectId ? 'format' : 'required', 'subject_id is 1 to 64 characters of A-Z, a-z, 0-9 and ._:-')]);
      subjectId = spec.subjectId;
      validate(ctx, { projectId: project.id, subjectKind, subjectId, actor });
    }
    const boards = view.table('boardBoards').by('projectId', project.id).filter((board) => !board.archivedAt);
    boardId = (boards.find((board) => board.slug === 'default') ?? [...boards].sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0])?.id ?? null;
  }
  const body = text(spec.body, 'body', 'The question', LIMITS.bodyMax);
  const kind = spec.kind ?? 'question';
  if (!(QUESTION_KINDS as readonly unknown[]).includes(kind))
    throw validation([fieldError('kind', 'format', `kind is ${QUESTION_KINDS.join(' or ')}.`)]);
  const choices = parseChoices(spec.choices);
  const answerMode = spec.answerMode ?? (choices.length ? 'choice_or_text' : 'text');
  if (!(ANSWER_MODES as readonly unknown[]).includes(answerMode))
    throw validation([fieldError('answer_mode', 'format', `answer_mode is ${ANSWER_MODES.join(', ')}.`)]);
  if (answerMode === 'text' && choices.length)
    throw validation([fieldError('choices', 'format', 'A text question has no choices; use answer_mode choice or choice_or_text.')]);
  if (answerMode === 'choice' && !choices.length)
    throw validation([fieldError('choices', 'required', 'answer_mode choice needs choices.')]);
  const recommendedChoiceId = checkChoice(choices, spec.recommendedChoiceId, 'recommended_choice_id');
  const recommendedReason =
    spec.recommendedReason === undefined || spec.recommendedReason === null
      ? null
      : text(spec.recommendedReason, 'recommended_reason', 'The reason for the recommendation', QUESTION_LIMITS.reasonMax) || null;
  if (recommendedReason && !recommendedChoiceId)
    throw validation([fieldError('recommended_reason', 'format', 'A recommendation reason needs recommended_choice_id.')]);
  const batchKey = optionalKey(spec.batchKey, 'batch_key', 'batch_key');
  const batchTitle =
    spec.batchTitle === undefined || spec.batchTitle === null ? null : text(spec.batchTitle, 'batch_title', 'The batch title', QUESTION_LIMITS.batchTitleMax) || null;
  if (batchTitle && !batchKey) throw validation([fieldError('batch_title', 'format', 'A batch title needs batch_key.')]);
  const recipients = validateRecipients(command, spec.recipientIds);

  const row = {
    id: randomUUID(),
    projectId: project.id,
    boardId,
    cardId,
    subjectKind,
    subjectId,
    authorId: actor.principalId,
    kind: kind as string,
    answerMode: answerMode as string,
    choices: choices.length ? choices : null,
    recommendedChoiceId,
    recommendedReason,
    batchKey,
    batchTitle,
    state: 'open',
    outcome: null,
    outcomeChoiceId: null,
    outcomeNote: null,
    outcomeById: null,
    revision: 1,
    channel: actor.channel,
    createdAt: command.now,
    updatedAt: command.now,
    closedAt: null,
    closedById: null,
  } satisfies Row<'boardQuestions'>;
  stageInsert(ctx, 'boardQuestions', row);
  const question = view.get('boardQuestions', row.id)!;
  const message = stageMessage(command, question, 'question', body, { targetIds: recipients });
  for (const recipientId of recipients)
    stageInsert(ctx, 'boardQuestionRecipients', {
      questionId: question.id,
      recipientId,
      status: 'pending',
      round: 1,
      requestedAt: command.now,
      answeredAt: null,
      answerMessageId: null,
      closedAt: null,
    });
  questionEvent(command, question, 'question.created', {
    message_id: message.id,
    recipient_ids: recipients,
    kind,
    answer_mode: answerMode,
    batch_key: batchKey,
    body,
  });
  stageQuestionNotice(ctx, { change: 'asked', question, messageId: message.id, actor, to: recipients });
  return question;
}

/**
 * The draft-level ask for other modules (card #2, A-8): asks inside the
 * caller's owner command, so the caller's own rows and the question commit
 * together or not at all. Throws a BoardError to refuse, before staging.
 */
export const stageQuestionAsk: StageQuestionAsk = (ctx, input) => {
  const question = askQuestion(questionCommand(ctx, input.actor, input.nowMs), {
    projectId: input.projectId,
    subjectKind: input.subjectKind,
    subjectId: input.subjectKind === 'card' ? undefined : input.subjectId,
    cardId: input.subjectKind === 'card' ? (input.cardId ?? input.subjectId) : input.cardId,
    body: input.body,
    recipientIds: input.recipientIds,
    kind: input.kind,
    answerMode: input.answerMode,
    choices: input.choices,
    recommendedChoiceId: input.recommendedChoiceId,
    recommendedReason: input.recommendedReason,
    batchKey: input.batchKey,
    batchTitle: input.batchTitle,
  });
  return { question_id: question.id, revision: question.revision };
};

// ── answer ───────────────────────────────────────────────────────────────────

function checkQuestionRevision(question: Readonly<QuestionRow>, expected: unknown, field = 'expected_revision'): void {
  if (expected === undefined || expected === null) return;
  if (typeof expected !== 'number' || !Number.isSafeInteger(expected))
    throw validation([fieldError(field, 'format', 'The expected revision is a whole number.')], undefined, [question.id]);
  if (expected !== question.revision)
    throw new BoardError('version_conflict', `The question changed since it was read (expected revision ${expected}, current ${question.revision}). Read it again.`, {
      ids: [question.id],
      details: { current_revision: question.revision, expected_revision: expected },
    });
}

export interface AnswerSpec {
  body?: unknown;
  choiceId?: unknown;
  expectedRevision?: unknown;
  /** The answer takes the question's recommended choice (a group answer). */
  acceptRecommendation?: boolean;
}

export interface AnswerOutcome {
  question: Readonly<QuestionRow>;
  message: Readonly<QuestionMessageRow>;
  kind: 'answer' | 'reply';
  recipientStatus: string | null;
  settled: boolean;
}

/**
 * Answers (as a recipient) or replies (as anyone else allowed to write in the
 * thread). Only the actor's own pending state changes.
 */
export function answerQuestion(command: QuestionCommand, question: Readonly<QuestionRow>, spec: AnswerSpec): AnswerOutcome {
  const { ctx, actor } = command;
  const view = ctx.draft;
  liveProject(view, question.projectId);
  if (actor.role === 'read') throw forbidden('You may read the board but not answer.', [question.id]);
  checkQuestionRevision(question, spec.expectedRevision);
  if (question.state !== 'open')
    throw new BoardError('precondition_failed', 'The question is closed and takes no more answers.', {
      ids: [question.id],
      details: { outcome: question.outcome, next_step: 'Ask the author for a follow-up, or ask a new question.' },
    });
  const recipient = view.get('boardQuestionRecipients', [question.id, actor.principalId]);
  const kind: 'answer' | 'reply' = recipient ? 'answer' : 'reply';
  if (!recipient && !mayReplyAsNonRecipient(view, actor, question))
    throw forbidden('You are not a recipient of this question and may not write in its thread.', [question.id]);
  const choices = questionChoices(question);
  const body = text(spec.body, 'body', 'The answer', LIMITS.bodyMax, false, [question.id]);
  let choiceId: string | null = null;
  if (kind === 'reply') {
    if (spec.choiceId !== undefined && spec.choiceId !== null)
      throw validation([fieldError('choice_id', 'format', 'Only a recipient answers with a choice; send text.')], undefined, [question.id]);
    if (!body) throw validation([fieldError('body', 'required', 'The reply cannot be empty.')], undefined, [question.id]);
  } else {
    choiceId = checkChoice(choices, spec.choiceId, 'choice_id', [question.id]);
    if (question.answerMode === 'choice' && !choiceId)
      throw validation([fieldError('choice_id', 'required', 'Answer with one of the choices.')], undefined, [question.id]);
    if (question.answerMode === 'text' && choiceId)
      throw validation([fieldError('choice_id', 'format', 'This question is answered with text.')], undefined, [question.id]);
    if (!choiceId && !body) throw validation([fieldError('body', 'required', 'The answer cannot be empty.')], undefined, [question.id]);
  }
  const blockedBefore = questionBlocks(view, question);
  const message = stageMessage(command, question, kind, body, { choiceId });
  let recipientStatus = recipient?.status ?? null;
  if (recipient?.status === 'pending') {
    stageUpdate(ctx, 'boardQuestionRecipients', [question.id, actor.principalId], {
      status: 'answered',
      answeredAt: command.now,
      answerMessageId: message.id,
    });
    recipientStatus = 'answered';
  }
  const label = choiceId ? choices.find((choice) => choice.id === choiceId)!.label : '';
  const { question: updated, settled } = settleQuestion(command, question, blockedBefore, {
    messageId: message.id,
    byId: actor.principalId,
    path: actor.channel,
    choiceId,
    text: body || label,
    ...(spec.acceptRecommendation ? { acceptedRecommendation: true } : {}),
  });
  questionEvent(command, updated, kind === 'answer' ? 'question.answered' : 'question.replied', {
    message_id: message.id,
    choice_id: choiceId,
    recipient_status: recipientStatus,
    path: actor.channel,
    accepted_recommendation: spec.acceptRecommendation === true,
    settled,
  });
  stageQuestionNotice(ctx, { change: kind === 'answer' ? 'answered' : 'replied', question: updated, messageId: message.id, actor, to: [question.authorId] });
  return { question: updated, message, kind, recipientStatus, settled };
}

export type GroupSkipReason = 'not_addressed_to_you' | 'already_answered' | 'dismissed' | 'no_recommendation' | 'closed';

/**
 * "The recommendation fits" for a group: answers every open question of the
 * project's `batch_key` that waits for the actor and carries a recommendation,
 * each with its own answer (the recommended choice), in one command. Questions
 * without a recommendation, or not waiting for the actor, are skipped and
 * reported; they stay for a single answer. Nothing to answer is a refusal.
 */
export function answerQuestionGroup(
  command: QuestionCommand,
  project: ProjectRow,
  spec: { batchKey: unknown; questionIds?: unknown; note?: unknown; expectedRevisions?: unknown },
): { answered: AnswerOutcome[]; skipped: { question_id: string; reason: GroupSkipReason }[] } {
  const view = command.ctx.draft;
  const batchKey = optionalKey(spec.batchKey, 'batch_key', 'batch_key');
  if (!batchKey) throw validation([fieldError('batch_key', 'required', 'Name the group by its batch_key.')]);
  const group = view
    .table('boardQuestions')
    .by('projectId', project.id)
    .filter((question) => question.batchKey === batchKey);
  let selected: Readonly<QuestionRow>[];
  if (spec.questionIds !== undefined && spec.questionIds !== null) {
    if (!Array.isArray(spec.questionIds) || !spec.questionIds.length)
      throw validation([fieldError('question_ids', 'format', 'question_ids is a non-empty list of question ids of this group.')]);
    selected = [...new Set(spec.questionIds)].map((id, index) => {
      const found = group.find((question) => question.id === id);
      if (!found) throw validation([fieldError(`question_ids.${index}`, 'format', `Not a question of the group ${batchKey}.`)], undefined, [String(id)]);
      return found;
    });
  } else selected = group.filter((question) => question.state === 'open');
  if (!selected.length) throw notFound(`Open questions of the group ${batchKey}`);
  if (selected.length > QUESTION_LIMITS.groupMax)
    throw validation([
      fieldError('question_ids', 'max', `At most ${QUESTION_LIMITS.groupMax} questions per group answer.`, 'Send question_ids in parts of at most 25.'),
    ]);
  const expected = spec.expectedRevisions;
  if (expected !== undefined && expected !== null && (typeof expected !== 'object' || Array.isArray(expected)))
    throw validation([fieldError('expected_revisions', 'format', 'expected_revisions maps question ids to the revisions you read.')]);
  const note = text(spec.note, 'note', 'The note', LIMITS.bodyMax, false);
  const answered: AnswerOutcome[] = [];
  const skipped: { question_id: string; reason: GroupSkipReason }[] = [];
  for (const listed of [...selected].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))) {
    // Earlier answers in this command may have touched the row.
    const question = view.get('boardQuestions', listed.id)!;
    checkQuestionRevision(question, (expected as Record<string, unknown> | undefined)?.[question.id], `expected_revisions.${question.id}`);
    const recipient = view.get('boardQuestionRecipients', [question.id, command.actor.principalId]);
    const reason: GroupSkipReason | null =
      question.state !== 'open'
        ? 'closed'
        : !recipient
          ? 'not_addressed_to_you'
          : recipient.status === 'answered'
            ? 'already_answered'
            : recipient.status !== 'pending'
              ? 'dismissed'
              : !question.recommendedChoiceId
                ? 'no_recommendation'
                : null;
    if (reason) {
      skipped.push({ question_id: question.id, reason });
      continue;
    }
    answered.push(answerQuestion(command, question, { choiceId: question.recommendedChoiceId, body: note, acceptRecommendation: true }));
  }
  if (!answered.length)
    throw new BoardError('precondition_failed', `Nothing in the group ${batchKey} waits for your answer with a recommendation.`, {
      ids: skipped.map((entry) => entry.question_id),
      details: { skipped, next_step: 'Answer the questions one by one.' },
    });
  return { answered, skipped };
}

// ── follow-up, close, edit ───────────────────────────────────────────────────

/** Asks again: only the named recipients become pending (again); a closed question reopens. */
export function followUpQuestion(command: QuestionCommand, question: Readonly<QuestionRow>, input: { body: unknown; recipientIds: unknown }) {
  const { ctx, actor } = command;
  liveProject(ctx.draft, question.projectId);
  if (!canCloseOrFollowUp(actor, question.authorId))
    throw forbidden('Only the author, a manager or an agent can follow up on this question.', [question.id]);
  if (question.outcome === 'decided')
    throw new BoardError('precondition_failed', 'The question was decided; ask a new question instead of reopening it.', { ids: [question.id] });
  const body = text(input.body, 'body', 'The follow-up', LIMITS.bodyMax, true, [question.id]);
  const targets = validateRecipients(command, input.recipientIds);
  const message = stageMessage(command, question, 'followup', body, { targetIds: targets });
  for (const recipientId of targets) {
    const existing = ctx.draft.get('boardQuestionRecipients', [question.id, recipientId]);
    if (existing)
      stageUpdate(ctx, 'boardQuestionRecipients', [question.id, recipientId], {
        status: 'pending',
        round: existing.round + 1,
        requestedAt: command.now,
        answeredAt: null,
        answerMessageId: null,
        closedAt: null,
      });
    else
      stageInsert(ctx, 'boardQuestionRecipients', {
        questionId: question.id,
        recipientId,
        status: 'pending',
        round: 1,
        requestedAt: command.now,
        answeredAt: null,
        answerMessageId: null,
        closedAt: null,
      });
  }
  const updated = touchQuestion(command, question, {
    state: 'open',
    closedAt: null,
    closedById: null,
    outcome: null,
    outcomeChoiceId: null,
    outcomeNote: null,
    outcomeById: null,
  });
  questionEvent(command, updated, 'question.followup', { message_id: message.id, recipient_ids: targets, reopened: question.state === 'closed', body });
  stageQuestionNotice(ctx, { change: 'followup', question: updated, messageId: message.id, actor, to: targets });
  return { question: updated, message };
}

export interface DecisionSpec {
  choice_id?: unknown;
  text?: unknown;
  rationale?: unknown;
}

/**
 * Closes the question. Remaining pending recipients become `closed` (never
 * `answered`). With `decision`, the author records the outcome `decided` with
 * its rationale ("decided by the agent"); without one the outcome is `closed`,
 * unless an answer already settled it.
 */
export function closeQuestion(command: QuestionCommand, question: Readonly<QuestionRow>, input: { note?: unknown; decision?: unknown }) {
  const { ctx, actor } = command;
  liveProject(ctx.draft, question.projectId);
  if (!canCloseOrFollowUp(actor, question.authorId))
    throw forbidden('Only the author, a manager or an agent can close this question.', [question.id]);
  if (question.state === 'closed') throw new BoardError('precondition_failed', 'The question is already closed.', { ids: [question.id] });
  let decision: { choiceId: string | null; text: string; rationale: string } | null = null;
  if (input.decision !== undefined && input.decision !== null) {
    if (typeof input.decision !== 'object' || Array.isArray(input.decision))
      throw validation([fieldError('decision', 'format', 'decision is {choice_id?, text, rationale}.')], undefined, [question.id]);
    if (!mayDecide(actor, question)) throw forbidden('Only the author of the question (or a manager) decides it.', [question.id]);
    const { choice_id, text: decisionText, rationale, ...rest } = input.decision as Record<string, unknown>;
    if (Object.keys(rest).length) throw validation([fieldError('decision', 'format', 'decision has only choice_id, text and rationale.')], undefined, [question.id]);
    const choices = questionChoices(question);
    const choiceId = checkChoice(choices, choice_id, 'decision.choice_id', [question.id]);
    if (question.answerMode === 'choice' && !choiceId)
      throw validation([fieldError('decision.choice_id', 'required', 'Decide for one of the choices.')], undefined, [question.id]);
    if (question.answerMode === 'text' && choiceId)
      throw validation([fieldError('decision.choice_id', 'format', 'This question has no choices.')], undefined, [question.id]);
    decision = {
      choiceId,
      text: text(decisionText, 'decision.text', 'The decision', QUESTION_LIMITS.decisionTextMax, true, [question.id]),
      rationale: text(rationale, 'decision.rationale', 'The rationale', QUESTION_LIMITS.rationaleMax, true, [question.id]),
    };
  }
  if (decision && input.note !== undefined && input.note !== null)
    throw validation([fieldError('note', 'format', 'Send either a note or a decision.')], undefined, [question.id]);
  const note = decision ? '' : text(input.note, 'note', 'The note', QUESTION_LIMITS.outcomeNoteMax, false, [question.id]);
  const dismissed = ctx.draft
    .table('boardQuestionRecipients')
    .by('questionId', question.id)
    .filter((recipient) => recipient.status === 'pending')
    .map((recipient) => recipient.recipientId)
    .sort();
  for (const recipientId of dismissed)
    stageUpdate(ctx, 'boardQuestionRecipients', [question.id, recipientId], { status: 'closed', closedAt: command.now });
  const body = decision ? `Decision: ${decision.text}\n\nRationale: ${decision.rationale}` : note || 'Closed as resolved.';
  const message = stageMessage(command, question, 'close', body, { choiceId: decision?.choiceId ?? null, targetIds: dismissed });
  const change: QuestionChange = decision ? 'decided' : 'closed';
  const outcome = decision
    ? { outcome: 'decided', outcomeChoiceId: decision.choiceId, outcomeNote: decision.text, outcomeById: actor.principalId }
    : question.outcome === 'answered'
      ? {}
      : { outcome: 'closed', outcomeChoiceId: null, outcomeNote: note || null, outcomeById: actor.principalId };
  const updated = touchQuestion(command, question, { state: 'closed', closedAt: command.now, closedById: actor.principalId, ...outcome });
  questionEvent(command, updated, 'question.closed', {
    message_id: message.id,
    dismissed_ids: dismissed,
    outcome: updated.outcome,
    path: actor.channel,
    ...(decision ? { decision: { choice_id: decision.choiceId, text: decision.text, rationale: decision.rationale } } : { note: note || null }),
  });
  stageQuestionNotice(ctx, { change, question: updated, messageId: message.id, actor, to: [question.authorId, ...dismissed] });
  runQuestionResolutionHooks(ctx, updated, change, {
    messageId: message.id,
    byId: actor.principalId,
    path: actor.channel,
    choiceId: decision?.choiceId ?? null,
    text: decision ? decision.text : note,
    ...(decision ? { rationale: decision.rationale } : {}),
  });
  return { question: updated, message };
}

/**
 * Corrects one's own message. A new revision of an answer drops its recorded
 * handling and read markers (both are keyed by revision), so the author sees
 * it as new again. The previous text stays in the event. An answer carrying
 * an undecided decision point cannot be corrected until it is decided: the
 * edit would drop the point and release the question without the decision.
 */
export async function editQuestionMessage(
  command: QuestionCommand,
  db: Pick<Database, 'select'>,
  input: { messageId: unknown; body: unknown; expectedRevision: unknown },
) {
  const { ctx, actor } = command;
  if (typeof input.messageId !== 'string' || !input.messageId) throw validation([fieldError('message_id', 'required', 'Name the message.')]);
  const message = ctx.draft.get('boardQuestionMessages', input.messageId);
  if (!message) throw notFound('Message', input.messageId);
  const question = ctx.draft.get('boardQuestions', message.questionId)!;
  liveProject(ctx.draft, question.projectId);
  if (message.authorId !== actor.principalId) throw forbidden('Only your own messages can be corrected.', [message.id]);
  if (message.kind === 'close') throw forbidden('A close note cannot be edited.', [message.id]);
  if (message.kind === 'reply' && !mayReplyAsNonRecipient(ctx.draft, actor, question))
    throw forbidden('You may no longer write in this thread.', [message.id]);
  if (typeof input.expectedRevision !== 'number')
    throw validation([fieldError('expected_revision', 'required', `Send the message's revision (currently ${message.revision}).`)], undefined, [message.id]);
  if (input.expectedRevision !== message.revision)
    throw new BoardError('version_conflict', 'The message changed since it was read. Read it again.', {
      ids: [message.id],
      details: { current_revision: message.revision, expected_revision: input.expectedRevision },
    });
  // A new revision starts without handling; it must not drop a decision someone still owes.
  if (openDecisionPoints(ctx.draft, question.id).some((open) => open.message.id === message.id))
    throw new BoardError('precondition_failed', 'An open decision rests on this answer; correct it after the decision, or add another answer.', {
      ids: [message.id],
    });
  const body = text(input.body, 'body', 'The message', LIMITS.bodyMax, true, [message.id]);
  const [previous] = await db
    .select({ body: boardQuestionMessages.body })
    .from(boardQuestionMessages)
    .where(eq(boardQuestionMessages.id, message.id))
    .limit(1);
  const updated = stageUpdate(ctx, 'boardQuestionMessages', message.id, {
    body,
    revision: message.revision + 1,
    editedAt: command.now,
  }) as Readonly<QuestionMessageRow>;
  const after = touchQuestion(command, question);
  questionEvent(
    command,
    after,
    'question.message_edited',
    { message_id: message.id, revision: updated.revision, previous_body: previous?.body ?? null, body },
    { type: 'question_message', id: message.id },
  );
  return { question: after, message: updated };
}

// ── views ────────────────────────────────────────────────────────────────────

/** The question as the actor sees it, from owner state only (message bodies are previews). */
export function questionView(view: BoardStateView, actor: BoardActor, question: Readonly<QuestionRow>) {
  const recipients = [...view.table('boardQuestionRecipients').by('questionId', question.id)].sort(
    (a, b) => a.requestedAt.localeCompare(b.requestedAt) || a.recipientId.localeCompare(b.recipientId),
  );
  const messages = questionMessages(view, question.id);
  const opening = messages.find((message) => message.kind === 'question');
  const card = question.cardId ? view.table('boardCards').get(question.cardId) : undefined;
  const project = view.table('coordProjects').get(question.projectId);
  const mine = recipients.find((recipient) => recipient.recipientId === actor.principalId) ?? null;
  const isAuthor = question.authorId === actor.principalId;
  const viaOf = (messageId: string | null) => (messageId ? (messages.find((message) => message.id === messageId)?.channel ?? null) : null);
  return {
    id: question.id,
    project: project?.slug ?? null,
    project_id: question.projectId,
    board_id: question.boardId,
    card_id: question.cardId,
    card_number: card?.number ?? null,
    subject: { kind: question.subjectKind, id: question.subjectId },
    kind: question.kind,
    answer_mode: question.answerMode,
    choices: questionChoices(question),
    recommended: question.recommendedChoiceId ? { choice_id: question.recommendedChoiceId, reason: question.recommendedReason } : null,
    batch: question.batchKey ? { key: question.batchKey, title: question.batchTitle } : null,
    state: question.state,
    blocking: questionBlocks(view, question),
    waiting_for: questionWaitsFor(view, question),
    outcome: question.outcome
      ? { kind: question.outcome, choice_id: question.outcomeChoiceId, note: question.outcomeNote, by_id: question.outcomeById }
      : null,
    author_id: question.authorId,
    via: question.channel,
    revision: question.revision,
    created_at: question.createdAt,
    updated_at: question.updatedAt,
    closed_at: question.closedAt,
    closed_by_id: question.closedById,
    body_preview: opening?.bodyPreview ?? null,
    recipients: recipients.map((recipient) => ({
      id: recipient.recipientId,
      status: recipient.status,
      round: recipient.round,
      requested_at: recipient.requestedAt,
      answered_at: recipient.answeredAt,
      answer_message_id: recipient.answerMessageId,
      answered_via: viaOf(recipient.answerMessageId),
      closed_at: recipient.closedAt,
    })),
    pending_ids: question.state === 'open' ? recipients.filter((recipient) => recipient.status === 'pending').map((recipient) => recipient.recipientId) : [],
    all_answered: recipients.length > 0 && recipients.every((recipient) => recipient.status === 'answered'),
    open_decision_points: openDecisionPoints(view, question.id).map(({ message, handling, point }) => ({
      message_id: message.id,
      message_revision: message.revision,
      handling_revision: handling.revision,
      point_id: point.id,
      summary: point.summary,
      assignee_id: point.assignee_id,
    })),
    me: {
      is_author: isAuthor,
      is_recipient: Boolean(mine),
      my_status: mine?.status ?? null,
      can_answer: Boolean(mine) && question.state === 'open' && actor.role !== 'read',
      can_reply: !mine && question.state === 'open' && mayReplyAsNonRecipient(view, actor, question),
      can_close: question.state === 'open' && canCloseOrFollowUp(actor, question.authorId),
      can_follow_up: question.outcome !== 'decided' && canCloseOrFollowUp(actor, question.authorId),
      can_decide: question.state === 'open' && mayDecide(actor, question),
    },
  };
}
export type QuestionView = ReturnType<typeof questionView>;

/** Whether the actor has read this message at its current revision. */
export function isRead(view: BoardStateView, readerId: string, message: Readonly<QuestionMessageRow>): boolean {
  return view.table('boardMessageReads').get([readerId, message.id])?.messageRevision === message.revision;
}

/** The full thread of each question, oldest message first: one cold read for all of them. */
export async function questionThreads(
  db: Pick<Database, 'select'>,
  view: BoardStateView,
  actor: BoardActor,
  questions: readonly Readonly<QuestionRow>[],
): Promise<Map<string, unknown[]>> {
  const threads = new Map<string, unknown[]>(questions.map((question) => [question.id, []]));
  if (!questions.length) return threads;
  const rows = await db
    .select()
    .from(boardQuestionMessages)
    .where(inArray(boardQuestionMessages.questionId, questions.map((question) => question.id)))
    .orderBy(asc(boardQuestionMessages.createdAt), asc(boardQuestionMessages.id));
  const authors = new Map(questions.map((question) => [question.id, question.authorId]));
  for (const row of rows) {
    const current = view.table('boardQuestionMessages').get(row.id) ?? (row as unknown as QuestionMessageRow);
    const handling = currentHandling(view, current);
    const authorId = authors.get(row.questionId);
    threads.get(row.questionId)?.push({
      id: row.id,
      kind: row.kind,
      author_id: row.authorId,
      via: row.channel,
      body: row.body,
      choice_id: row.choiceId,
      target_ids: Array.isArray(row.targetIds) ? row.targetIds : [],
      revision: row.revision,
      created_at: row.createdAt,
      edited_at: row.editedAt,
      unread_for_me:
        authorId === actor.principalId &&
        (row.kind === 'answer' || row.kind === 'reply') &&
        row.authorId !== actor.principalId &&
        !isRead(view, actor.principalId, current),
      handling: handling ? { revision: handling.revision, points: handlingPoints(handling) } : null,
    });
  }
  return threads;
}

/** A keyset cursor over (created_at, id). */
export function questionCursor(question: Readonly<QuestionRow>): string {
  return Buffer.from(JSON.stringify([question.createdAt, question.id])).toString('base64url');
}

export function afterCursor(raw: unknown): ((question: Readonly<QuestionRow>) => boolean) | null {
  if (raw === undefined || raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'));
  } catch {
    throw new BoardError('cursor_invalid', 'The questions cursor is not valid.');
  }
  if (!Array.isArray(parsed) || typeof parsed[0] !== 'string' || typeof parsed[1] !== 'string')
    throw new BoardError('cursor_invalid', 'The questions cursor is not valid.');
  const [createdAt, id] = parsed as [string, string];
  return (question) => question.createdAt > createdAt || (question.createdAt === createdAt && question.id > id);
}

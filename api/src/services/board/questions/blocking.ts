/**
 * Extension points of board questions that other modules use by name. The
 * question operations themselves (ask, reply, follow-up, close, inbox) come
 * with the questions package (P4); the columns, the subject kinds and the hook
 * shapes exist from P2 on so other work can build against them.
 *
 * Subjects. A question is about a subject: `card`, `project`, `plan_step`,
 * `plan_decision`, or a kind another module registers. A registered kind
 * brings its own validation, so the board never needs to know plans.
 *
 * Resolution hooks. When a question is answered, decided or closed, the hooks
 * of its subject kind run inside the same owner command as that change, so a
 * module can unblock its own work atomically; a hook that throws rolls the
 * answer back.
 *
 * Staging into a caller's command (`StageQuestionAsk`). The ask path is a
 * function over an `OwnerMutationContext`, not a command of its own: a module
 * that records a decision and asks its question calls it inside its own
 * `mutateOwnerState`, so both commit together or not at all.
 */
import type { OwnerMutationContext } from '../../../control-plane/state/runtime.js';
import type { StateRow } from '../../../control-plane/state/catalog.js';
import type { BoardActor } from '../principal.js';
import type { BoardStateView } from '../model.js';

/** Subject kinds the board knows without registration. */
export const BUILT_IN_SUBJECT_KINDS = ['card', 'project', 'plan_step', 'plan_decision'] as const;
export const QUESTION_KINDS = ['question', 'decision'] as const;
export const ANSWER_MODES = ['text', 'choice', 'choice_or_text'] as const;
export const QUESTION_OUTCOMES = ['answered', 'decided', 'closed'] as const;
export type QuestionChange = 'answered' | 'closed' | 'decided';
export type QuestionRow = StateRow<'boardQuestions'>;

/**
 * Validates a subject inside the asking command: throw a BoardError to refuse.
 * `subjectId` fits `board_questions.subject_id` (64 characters).
 */
export type QuestionSubjectValidator = (
  ctx: OwnerMutationContext,
  subject: { projectId: number; subjectKind: string; subjectId: string; actor: BoardActor },
) => void;
export type QuestionResolutionHook = (ctx: OwnerMutationContext, question: Readonly<QuestionRow>, change: QuestionChange) => void;

const subjects = new Map<string, QuestionSubjectValidator>();
const resolutionHooks = new Map<string, QuestionResolutionHook[]>();

export function registerQuestionSubject(kind: string, validate: QuestionSubjectValidator): void {
  if (!/^[a-z][a-z0-9_]{0,15}$/.test(kind)) throw new Error(`Invalid question subject kind ${kind}`);
  subjects.set(kind, validate);
}

/** The validator of a subject kind; built-in kinds without one are validated by the questions package. */
export function questionSubject(kind: string): QuestionSubjectValidator | undefined {
  return subjects.get(kind);
}

export function isQuestionSubjectKind(kind: string): boolean {
  return subjects.has(kind) || (BUILT_IN_SUBJECT_KINDS as readonly string[]).includes(kind);
}

export function registerQuestionResolutionHook(kind: string, hook: QuestionResolutionHook): void {
  resolutionHooks.set(kind, [...(resolutionHooks.get(kind) ?? []), hook]);
}

/** Runs the hooks of the question's subject kind inside the running command. */
export function runQuestionResolutionHooks(ctx: OwnerMutationContext, question: Readonly<QuestionRow>, change: QuestionChange): void {
  for (const hook of resolutionHooks.get(question.subjectKind) ?? []) hook(ctx, question, change);
}

/** Input of the draft-level ask; the questions package implements `stageQuestionAsk`. */
export interface StageQuestionAskInput {
  actor: BoardActor;
  projectId: number;
  subjectKind: string;
  subjectId: string;
  cardId?: string | null;
  body: string;
  recipientIds: readonly string[];
  kind?: (typeof QUESTION_KINDS)[number];
  answerMode?: (typeof ANSWER_MODES)[number];
  choices?: readonly { id: string; label: string }[];
  recommendedChoiceId?: string | null;
  recommendedReason?: string | null;
  batchKey?: string | null;
  batchTitle?: string | null;
}
export type StageQuestionAsk = (
  ctx: OwnerMutationContext,
  input: StageQuestionAskInput,
) => { question_id: string; revision: number };

/**
 * Whether an open question still waits on someone. P2's rule: a recipient is
 * pending. The questions package extends it with unanswered decision points.
 */
export type QuestionBlockingRule = (view: BoardStateView, question: Readonly<QuestionRow>) => boolean;
let blockingRule: QuestionBlockingRule = (view, question) =>
  question.state === 'open' &&
  view
    .table('boardQuestionRecipients')
    .by('questionId', question.id)
    .some((recipient) => recipient.status === 'pending');

export function setQuestionBlockingRule(rule: QuestionBlockingRule): void {
  blockingRule = rule;
}

export function questionBlocks(view: BoardStateView, question: Readonly<QuestionRow>): boolean {
  return blockingRule(view, question);
}

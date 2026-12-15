/**
 * Extension points of board questions that other modules use by name, and the
 * one rule that says whether a question still waits on someone.
 *
 * Subjects. A question is about a subject: `card`, `project`, or a kind another
 * module registers (`plan_step`, `plan_decision`, ...). The board validates
 * `card` and `project` itself; every other kind needs a registered validator,
 * so the board never needs to know plans and never stores a dangling subject.
 *
 * Blocking. `questionBlocks` is true while an open question waits on someone:
 * a recipient is pending, or the asker recorded a `needs_author_decision`
 * point on the current revision of an answer and nobody has decided it yet.
 * The Questions lane, the inbox, the Needs-you count and card #2's "a decision
 * is answered" all read this one rule.
 *
 * Resolution hooks. The hooks of the question's subject kind run inside the
 * same owner command as the change that settles it, after the question row,
 * its recipients and its messages are staged, so a hook reads the settled row
 * from the draft. A hook that throws rolls the whole change back.
 *   - `answered`: an answer, a group answer or a decision on a
 *     `needs_author_decision` point made `questionBlocks` turn from true to false.
 *     The question stays open; `outcome` is `answered` with the answer's choice
 *     (`outcome_choice_id`), the settling text (`outcome_note`) and who settled
 *     it (`outcome_by_id`). A decision point recorded after the question was
 *     answered makes it block again without a hook; deciding that point fires
 *     `answered` a second time with the same choice, so hooks treat a repeat
 *     as an update.
 *   - `decided`: the author (or a manager) closed it with a decision and a
 *     rationale; `outcome` is `decided`.
 *   - `closed`: it was closed without a decision. If it had been answered
 *     before, `outcome` stays `answered` and the hook sees `closed` after an
 *     earlier `answered`; hooks must treat a repeat as a no-op.
 * A follow-up reopens a question and clears its outcome; no hook runs then.
 *
 * Staging into a caller's command (`StageQuestionAsk`). The ask path is a
 * function over an `OwnerMutationContext`, not a command of its own: a module
 * that records a decision and asks its question calls it inside its own
 * `mutateOwnerState`, so both commit together or not at all.
 *
 * Notices. Ask, answer, follow-up and close report themselves to a notice
 * sink inside the same command; the transport package registers the sink that
 * enqueues `BOARD-QUESTION/1` as an outbox effect. Without one, nothing is sent.
 */
import type { OwnerMutationContext } from '../../../control-plane/state/runtime.js';
import type { StateRow } from '../../../control-plane/state/catalog.js';
import type { BoardActor } from '../principal.js';
import type { BoardStateView } from '../model.js';

/** Subject kinds the board knows by name; `card` and `project` it validates itself. */
export const BUILT_IN_SUBJECT_KINDS = ['card', 'project', 'plan_step', 'plan_decision'] as const;
/** Kinds the board validates without a registered validator. */
export const BOARD_SUBJECT_KINDS = ['card', 'project'] as const;
export const QUESTION_KINDS = ['question', 'decision'] as const;
export const ANSWER_MODES = ['text', 'choice', 'choice_or_text'] as const;
export const QUESTION_OUTCOMES = ['answered', 'decided', 'closed'] as const;
export type QuestionChange = 'answered' | 'closed' | 'decided';
export type QuestionRow = StateRow<'boardQuestions'>;
export type QuestionMessageRow = StateRow<'boardQuestionMessages'>;
export type HandlingRow = StateRow<'boardAnswerHandling'>;

/**
 * Validates a subject inside the asking command: throw a BoardError to refuse.
 * `subjectId` fits `board_questions.subject_id` (64 characters).
 */
export type QuestionSubjectValidator = (
  ctx: OwnerMutationContext,
  subject: { projectId: number; subjectKind: string; subjectId: string; actor: BoardActor },
) => void;

/** What settled the question, for hooks that need more than the row (the full decision text and rationale). */
export interface QuestionResolution {
  /** The message that settled it: the answer, the close note or the answered decision point's answer. */
  readonly messageId: string | null;
  /** Who settled it, and through which path (`console`, `portal`, `mcp`, `chatty`). */
  readonly byId: string;
  readonly path: string;
  readonly choiceId: string | null;
  /** The full answer, decision or close text (the row's `outcome_note` is capped at 1000). */
  readonly text: string;
  /** The rationale of a `decided` outcome. */
  readonly rationale?: string;
  /** The answer accepted the question's recommendation. */
  readonly acceptedRecommendation?: boolean;
}
export type QuestionResolutionHook = (
  ctx: OwnerMutationContext,
  question: Readonly<QuestionRow>,
  change: QuestionChange,
  resolution?: QuestionResolution,
) => void;

const subjects = new Map<string, QuestionSubjectValidator>();
const resolutionHooks = new Map<string, QuestionResolutionHook[]>();

export function registerQuestionSubject(kind: string, validate: QuestionSubjectValidator): void {
  if (!/^[a-z][a-z0-9_]{0,15}$/.test(kind)) throw new Error(`Invalid question subject kind ${kind}`);
  if ((BOARD_SUBJECT_KINDS as readonly string[]).includes(kind)) throw new Error(`The board validates ${kind} subjects itself`);
  subjects.set(kind, validate);
}

/** The validator of a subject kind; `card` and `project` have none (the board validates them). */
export function questionSubject(kind: string): QuestionSubjectValidator | undefined {
  return subjects.get(kind);
}

/** A kind a question may be asked about right now: the board's own, or one with a registered validator. */
export function isQuestionSubjectKind(kind: string): boolean {
  return subjects.has(kind) || (BOARD_SUBJECT_KINDS as readonly string[]).includes(kind);
}

export function registerQuestionResolutionHook(kind: string, hook: QuestionResolutionHook): void {
  resolutionHooks.set(kind, [...(resolutionHooks.get(kind) ?? []), hook]);
}

/** Runs the hooks of the question's subject kind inside the running command. */
export function runQuestionResolutionHooks(
  ctx: OwnerMutationContext,
  question: Readonly<QuestionRow>,
  change: QuestionChange,
  resolution?: QuestionResolution,
): void {
  for (const hook of resolutionHooks.get(question.subjectKind) ?? []) hook(ctx, question, change, resolution);
}

/** Input of the draft-level ask (`stageQuestionAsk` in ask.ts). */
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
  /** The command's clock; Date.now() when omitted. */
  nowMs?: number;
}
export type StageQuestionAsk = (
  ctx: OwnerMutationContext,
  input: StageQuestionAskInput,
) => { question_id: string; revision: number };

// ── answer handling points (read by the blocking rule) ──────────────────────

interface PointBase {
  id: string;
  summary: string;
}
export interface DecisionPoint extends PointBase {
  status: 'needs_author_decision';
  /** Who must decide: the question's author or a console user who may participate. */
  assignee_id: string;
  answer?: string;
  answered_by_id?: string;
  answered_at?: string;
}
export type HandlingPoint =
  | (PointBase & { status: 'in_progress' | 'resolved' })
  | (PointBase & { status: 'waiting_on_other'; followup_message_id: string })
  | DecisionPoint;

/** The handling recorded for the current revision of an answer, if any. */
export function currentHandling(view: BoardStateView, message: Readonly<QuestionMessageRow>): Readonly<HandlingRow> | undefined {
  return view.table('boardAnswerHandling').get([message.id, message.revision]);
}

export function handlingPoints(row: Readonly<HandlingRow> | undefined): HandlingPoint[] {
  return Array.isArray(row?.points) ? (row.points as unknown as HandlingPoint[]) : [];
}

/** Undecided `needs_author_decision` points on the current revisions of a question's answers. */
export function openDecisionPoints(
  view: BoardStateView,
  questionId: string,
): { message: Readonly<QuestionMessageRow>; handling: Readonly<HandlingRow>; point: DecisionPoint }[] {
  const open: { message: Readonly<QuestionMessageRow>; handling: Readonly<HandlingRow>; point: DecisionPoint }[] = [];
  for (const message of view.table('boardQuestionMessages').by('questionId', questionId)) {
    if (message.kind !== 'answer' && message.kind !== 'reply') continue;
    const handling = currentHandling(view, message);
    if (!handling) continue;
    for (const point of handlingPoints(handling))
      if (point.status === 'needs_author_decision' && point.answer === undefined) open.push({ message, handling, point });
  }
  return open;
}

/** Whether an open question still waits on someone. */
export type QuestionBlockingRule = (view: BoardStateView, question: Readonly<QuestionRow>) => boolean;

const defaultBlockingRule: QuestionBlockingRule = (view, question) =>
  question.state === 'open' &&
  (view
    .table('boardQuestionRecipients')
    .by('questionId', question.id)
    .some((recipient) => recipient.status === 'pending') ||
    openDecisionPoints(view, question.id).length > 0);

let blockingRule: QuestionBlockingRule = defaultBlockingRule;

/** Replaces the rule (tests); `null` restores the default. */
export function setQuestionBlockingRule(rule: QuestionBlockingRule | null): void {
  blockingRule = rule ?? defaultBlockingRule;
}

export function questionBlocks(view: BoardStateView, question: Readonly<QuestionRow>): boolean {
  return blockingRule(view, question);
}

/** Who an open question waits on: pending recipients and the assignees of undecided points. */
export function questionWaitsFor(view: BoardStateView, question: Readonly<QuestionRow>): string[] {
  if (question.state !== 'open') return [];
  const ids = new Set<string>();
  for (const recipient of view.table('boardQuestionRecipients').by('questionId', question.id))
    if (recipient.status === 'pending') ids.add(recipient.recipientId);
  for (const { point } of openDecisionPoints(view, question.id)) ids.add(point.assignee_id);
  return [...ids].sort();
}

// ── notices ──────────────────────────────────────────────────────────────────

export type QuestionNoticeChange = 'asked' | 'answered' | 'replied' | 'followup' | 'closed' | 'decided';
export interface QuestionNotice {
  readonly change: QuestionNoticeChange;
  readonly question: Readonly<QuestionRow>;
  readonly messageId: string;
  readonly actor: BoardActor;
  /** Who the change is for: new or re-pended recipients on ask and follow-up, the author otherwise. */
  readonly to: readonly string[];
}
export type QuestionNoticeSink = (ctx: OwnerMutationContext, notice: QuestionNotice) => void;
let noticeSink: QuestionNoticeSink | null = null;

/** The transport package registers the sink that stages `BOARD-QUESTION/1` notices; `null` removes it. */
export function setQuestionNoticeSink(sink: QuestionNoticeSink | null): void {
  noticeSink = sink;
}

export function stageQuestionNotice(ctx: OwnerMutationContext, notice: QuestionNotice): void {
  const to = notice.to.filter((id) => id !== notice.actor.principalId);
  if (noticeSink && to.length) noticeSink(ctx, { ...notice, to });
}

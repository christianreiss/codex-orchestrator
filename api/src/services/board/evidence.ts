/**
 * Evidence per card version (cycle). Rows are never deleted; only evidence of
 * the card's current cycle counts, so a reopened card's older releases,
 * acceptances, QA results and verifications stay in its history without
 * confirming anything. An acceptance counts only for the release it refers to.
 *
 * Every template records verifications and decisions; free boards never gate
 * on them. The evidence template adds the rows its transitions record
 * (release, acceptance, test return, QA finding, abort, discard and correction
 * reasons) and two kinds of its own through `registerEvidenceKind`: `qa`, the
 * QA result of a card in the QA lane, and `test_note`, feedback in the test
 * lane that moves nothing.
 *
 * Bodies are cold: owner memory keeps `bodyPreview` and `bodyLength`, so every
 * check here reads those, never `body`.
 */
import { randomUUID } from 'node:crypto';
import type { Row, StateRow } from '../../control-plane/state/catalog.js';
import { BoardError, fieldError, forbidden, notFound, validation, type FieldError } from './errors.js';
import { stageBoardEvent } from './feed.js';
import { stageInsert, writeCard, type BoardCommand, type BoardRow, type BoardStateView, type CardRow } from './model.js';
import { canAddTestNote, canManageCard } from './permissions.js';
import { cardAccess } from './access.js';
import { LIMITS, QA_RESULTS, VERIFICATION_KINDS, VERIFICATION_RESULTS } from './constants.js';
import { optionalText } from './fields.js';

export type EvidenceRow = StateRow<'boardEvidence'>;

/** Oldest first. `createdAt` is unique per card (see `evidenceTime`), so the order survives a restart. */
export function cardEvidence(view: BoardStateView, cardId: string): EvidenceRow[] {
  return [...view.table('boardEvidence').by('cardId', cardId)].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Evidence of the card's current version, oldest first. */
export function currentEvidence(view: BoardStateView, card: Pick<CardRow, 'id' | 'cycle'>, kind?: string): EvidenceRow[] {
  return cardEvidence(view, card.id).filter((row) => row.cycle === card.cycle && (!kind || row.kind === kind));
}

const newest = (rows: EvidenceRow[]) => rows[rows.length - 1] ?? null;

/** The newest production confirmation of the current version. */
export function currentRelease(view: BoardStateView, card: Pick<CardRow, 'id' | 'cycle'>): EvidenceRow | null {
  return newest(currentEvidence(view, card, 'release'));
}

/** The newest acceptance of the current version, if it refers to the current release. */
export function currentAcceptance(view: BoardStateView, card: Pick<CardRow, 'id' | 'cycle'>): EvidenceRow | null {
  const acceptance = newest(currentEvidence(view, card, 'acceptance'));
  if (!acceptance) return null;
  const release = currentRelease(view, card);
  if (release && acceptance.releaseId && acceptance.releaseId !== release.id) return null;
  return acceptance;
}

/** The newest QA result of the current version. */
export function currentQa(view: BoardStateView, card: Pick<CardRow, 'id' | 'cycle'>): EvidenceRow | null {
  return newest(currentEvidence(view, card, 'qa'));
}

export interface VerificationState {
  /** The current version is verified: no newest check failed, and one passed or is reasoned not applicable. */
  ok: boolean;
  /** Why not, in one sentence. */
  problem: string | null;
  count: number;
  passed: number;
  failed: number;
  latest: EvidenceRow | null;
}

/**
 * The verification state of the current version. The newest entry per kind of
 * check decides for that kind: none may be `failed`, and at least one must be
 * `passed` or `not_applicable` with a reason. A failed check is overcome only by
 * a newer check of the same kind.
 */
export function verificationState(view: BoardStateView, card: Pick<CardRow, 'id' | 'cycle'>): VerificationState {
  const rows = currentEvidence(view, card, 'verification');
  const latestByKind = new Map<string, EvidenceRow>();
  for (const row of rows) latestByKind.set(row.verificationKind ?? 'other', row);
  const latest = [...latestByKind.values()];
  const failed = latest.filter((row) => row.result === 'failed');
  const good = latest.filter((row) => row.result === 'passed' || (row.result === 'not_applicable' && reasoned(row)));
  const problem = failed.length
    ? `The newest "${failed[0]!.verificationKind ?? 'other'}" check failed.`
    : !good.length
      ? 'No passed check, and none reasoned as not applicable, for the current version.'
      : null;
  return {
    ok: problem === null,
    problem,
    count: rows.length,
    passed: rows.filter((row) => row.result === 'passed').length,
    failed: rows.filter((row) => row.result === 'failed').length,
    latest: newest(rows),
  };
}

const reasoned = (row: EvidenceRow) => row.bodyLength > 0 && Boolean(row.bodyPreview.trim());

/**
 * The time of a new evidence row: the command's time, or one millisecond after
 * the card's newest row when that is not earlier. "Newest" then never depends on
 * insertion order, which is lost when owner state is hydrated from SQL.
 */
function evidenceTime(command: BoardCommand, cardId: string): string {
  const last = newest(cardEvidence(command.ctx.draft, cardId));
  if (!last || last.createdAt < command.now) return command.now;
  return new Date(Date.parse(last.createdAt) + 1).toISOString();
}

export interface RecordEvidence {
  kind: string;
  body: string;
  result?: string | null;
  verificationKind?: string | null;
  basis?: 'confirmed' | 'customer' | 'recorded' | null;
  version?: string | null;
  checkedRef?: string | null;
  releaseId?: string | null;
  questionId?: string | null;
  messageId?: string | null;
}

/**
 * Stages one evidence row for the card's current cycle. Nothing else: no card
 * revision and no event, so a transition can record several rows and still
 * raise the revision once. Inputs are validated by the caller.
 */
export function recordEvidence(command: BoardCommand, board: BoardRow, card: CardRow, input: RecordEvidence): EvidenceRow {
  const row = {
    id: randomUUID(),
    boardId: board.id,
    cardId: card.id,
    cycle: card.cycle,
    kind: input.kind,
    result: input.result ?? null,
    verificationKind: input.verificationKind ?? null,
    basis: input.basis ?? null,
    version: input.version ?? null,
    checkedRef: input.checkedRef ?? null,
    releaseId: input.releaseId ?? null,
    questionId: input.questionId ?? null,
    messageId: input.messageId ?? null,
    body: input.body,
    createdById: command.actor.principalId,
    channel: command.actor.channel,
    createdAt: evidenceTime(command, card.id),
  } satisfies Row<'boardEvidence'>;
  stageInsert(command.ctx, 'boardEvidence', row);
  return command.ctx.draft.get('boardEvidence', row.id)!;
}

/** The `evidence.added` event data of a row (the body only when the caller has it). */
export function evidenceEventData(row: EvidenceRow, body?: string): Record<string, unknown> {
  return {
    kind: row.kind,
    cycle: row.cycle,
    ...(row.result ? { result: row.result } : {}),
    ...(row.verificationKind ? { verification_kind: row.verificationKind } : {}),
    ...(row.basis ? { basis: row.basis } : {}),
    ...(row.version ? { version: row.version } : {}),
    ...(row.checkedRef ? { checked_ref: row.checkedRef } : {}),
    ...(row.releaseId ? { release_id: row.releaseId } : {}),
    ...(body !== undefined ? { body } : {}),
  };
}

export interface EvidenceInput {
  kind?: unknown;
  result?: unknown;
  verification_kind?: unknown;
  checked_ref?: unknown;
  body?: unknown;
  question_id?: unknown;
  message_id?: unknown;
}

/** Kinds a template adds beyond verification and decision (the evidence template's `qa` and `test_note`). */
type EvidenceKindHandler = (command: BoardCommand, board: BoardRow, card: CardRow, input: EvidenceInput) => EvidenceRow;
const EXTRA_KINDS = new Map<string, { templates: readonly string[]; handler: EvidenceKindHandler }>();
export function registerEvidenceKind(kind: string, templates: readonly string[], handler: EvidenceKindHandler): void {
  EXTRA_KINDS.set(kind, { templates, handler });
}

/** The kinds `board_evidence_add` accepts on a board of this template. */
export function evidenceKinds(template: string): string[] {
  return ['verification', 'decision', ...[...EXTRA_KINDS].filter(([, entry]) => entry.templates.includes(template)).map(([kind]) => kind)];
}

const uuidOrNull = (field: string, value: unknown, errors: FieldError[]) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/i.test(value)) {
    errors.push(fieldError(field, 'format', `${field} is a UUID.`));
    return null;
  }
  return value.toLowerCase();
};

/** A decision may cite the question or the answer it came from, of this card only. */
function citedQuestion(view: BoardStateView, card: CardRow, questionId: string | null, messageId: string | null): void {
  if (questionId) {
    const question = view.table('boardQuestions').get(questionId);
    if (!question || question.cardId !== card.id) throw notFound('Question on this card', questionId);
  }
  if (messageId) {
    const message = view.table('boardQuestionMessages').get(messageId);
    const question = message ? view.table('boardQuestions').get(message.questionId) : undefined;
    if (!question || question.cardId !== card.id) throw notFound('Message on this card', messageId);
  }
}

/**
 * `board_evidence_add`: a verification or decision on the current version of
 * the card, or a kind the board's template registered. The card revision rises:
 * evidence is part of what a reader must see (a test note excepted).
 */
export function addEvidence(command: BoardCommand, board: BoardRow, card: CardRow, input: EvidenceInput): EvidenceRow {
  const kind = input.kind;
  const extra = typeof kind === 'string' ? EXTRA_KINDS.get(kind) : undefined;
  if (extra?.templates.includes(board.template)) return extra.handler(command, board, card, input);
  if (kind !== 'verification' && kind !== 'decision')
    throw validation([fieldError('kind', 'format', `kind is ${evidenceKinds(board.template).join(', ')} on this board.`)], undefined, [card.id]);
  if (!canManageCard(command.actor, cardAccess(command.ctx.draft, card)))
    throw forbidden(card.archivedAt ? 'The card is archived; restore it first.' : 'Only managers and agents add evidence.', [card.id]);
  const errors: FieldError[] = [];
  const body = optionalText('body', input.body, LIMITS.bodyMax, errors, true);
  let result: string | null = null;
  let verificationKind: string | null = null;
  if (kind === 'verification') {
    if (typeof input.result !== 'string' || !(VERIFICATION_RESULTS as readonly string[]).includes(input.result))
      errors.push(fieldError('result', 'required', `result is one of ${VERIFICATION_RESULTS.join(', ')}.`, 'State what the check actually showed.'));
    else result = input.result;
    if (input.verification_kind !== undefined && input.verification_kind !== null) {
      if (typeof input.verification_kind !== 'string' || !(VERIFICATION_KINDS as readonly string[]).includes(input.verification_kind))
        errors.push(fieldError('verification_kind', 'format', `verification_kind is one of ${VERIFICATION_KINDS.join(', ')}.`));
      else verificationKind = input.verification_kind;
    }
  }
  const checkedRef = optionalText('checked_ref', input.checked_ref, 255, errors);
  const questionId = uuidOrNull('question_id', input.question_id, errors);
  const messageId = uuidOrNull('message_id', input.message_id, errors);
  if (errors.length) throw validation(errors, undefined, [card.id]);
  if (!body) throw new BoardError('validation_failed', 'body is required.', { ids: [card.id] });
  citedQuestion(command.ctx.draft, card, questionId, messageId);
  const row = recordEvidence(command, board, card, { kind, body, result, verificationKind, checkedRef, questionId, messageId });
  const updated = writeCard(command, card, {});
  stageBoardEvent(command, {
    projectId: board.projectId,
    type: 'evidence.added',
    cardId: card.id,
    cardRevision: updated.revision,
    entityType: 'evidence',
    entityId: row.id,
    data: evidenceEventData(row, body),
  });
  return row;
}

/**
 * `qa`: the QA result of the current version, recorded by a manager or an
 * agent while the card is in the QA lane. It names the release it checked. A
 * passed result is what lets `qa_passed` archive the card.
 */
export function addQaResult(command: BoardCommand, board: BoardRow, card: CardRow, input: EvidenceInput): EvidenceRow {
  const access = cardAccess(command.ctx.draft, card);
  if (!canManageCard(command.actor, access))
    throw forbidden(card.archivedAt ? 'The card is archived; restore it first.' : 'QA results are recorded by managers and agents.', [card.id]);
  if (access.columnKey !== 'qa')
    throw new BoardError('precondition_failed', 'QA results are recorded for cards in the QA lane.', {
      ids: [card.id],
      fieldErrors: [
        fieldError('column', 'locked', `The card is in "${access.columnKey}".`, 'Move the accepted card to QA first (board_card_transition to "qa").'),
      ],
    });
  const errors: FieldError[] = [];
  if (typeof input.result !== 'string' || !(QA_RESULTS as readonly string[]).includes(input.result))
    errors.push(fieldError('result', 'required', `result is one of ${QA_RESULTS.join(', ')}.`, 'Record the result the QA actually showed.'));
  const body = optionalText('body', input.body, LIMITS.bodyMax, errors, true);
  const checkedRef = optionalText('checked_ref', input.checked_ref, 255, errors);
  if (errors.length || !body) throw validation(errors, undefined, [card.id]);
  const release = currentRelease(command.ctx.draft, card);
  const row = recordEvidence(command, board, card, {
    kind: 'qa',
    body,
    result: input.result as string,
    checkedRef,
    releaseId: release?.id ?? null,
    version: release?.version ?? null,
  });
  const updated = writeCard(command, card, {});
  stageBoardEvent(command, {
    projectId: board.projectId,
    type: 'evidence.added',
    cardId: card.id,
    cardRevision: updated.revision,
    entityType: 'evidence',
    entityId: row.id,
    data: evidenceEventData(row, body),
  });
  return row;
}

/**
 * `test_note`: feedback on the released change while the card is in the test
 * lane, by anyone who may write. Communication, like a comment: no lease, no
 * card revision, and it moves nothing.
 */
export function addTestNote(command: BoardCommand, board: BoardRow, card: CardRow, input: EvidenceInput): EvidenceRow {
  if (!canAddTestNote(command.actor, cardAccess(command.ctx.draft, card)))
    throw forbidden('Test notes are possible while the card is in the To test lane.', [card.id]);
  const errors: FieldError[] = [];
  const body = optionalText('body', input.body, LIMITS.bodyMax, errors, true);
  if (errors.length || !body) throw validation(errors, undefined, [card.id]);
  const release = currentRelease(command.ctx.draft, card);
  const row = recordEvidence(command, board, card, { kind: 'test_note', body, releaseId: release?.id ?? null, version: release?.version ?? null });
  stageBoardEvent(command, {
    projectId: board.projectId,
    type: 'evidence.added',
    cardId: card.id,
    entityType: 'evidence',
    entityId: row.id,
    data: evidenceEventData(row, body),
  });
  return row;
}

export function evidenceView(row: EvidenceRow) {
  return {
    id: row.id,
    kind: row.kind,
    cycle: row.cycle,
    result: row.result,
    verification_kind: row.verificationKind,
    basis: row.basis,
    version: row.version,
    checked_ref: row.checkedRef,
    release_id: row.releaseId,
    question_id: row.questionId,
    message_id: row.messageId,
    body_preview: row.bodyPreview,
    body_length: row.bodyLength,
    created_by: row.createdById,
    channel: row.channel,
    created_at: row.createdAt,
  };
}

const brief = (row: EvidenceRow | null) =>
  row
    ? {
        id: row.id,
        result: row.result,
        basis: row.basis,
        version: row.version,
        release_id: row.releaseId,
        body_preview: row.bodyPreview,
        created_by: row.createdById,
        created_at: row.createdAt,
      }
    : null;

/** What confirms the card's current version: release, acceptance, QA and the verification state. */
export function evidenceState(view: BoardStateView, card: Pick<CardRow, 'id' | 'cycle'>) {
  const verification = verificationState(view, card);
  return {
    cycle: card.cycle,
    release: brief(currentRelease(view, card)),
    acceptance: brief(currentAcceptance(view, card)),
    qa: brief(currentQa(view, card)),
    verification: { ok: verification.ok, problem: verification.problem, count: verification.count, passed: verification.passed, failed: verification.failed },
  };
}

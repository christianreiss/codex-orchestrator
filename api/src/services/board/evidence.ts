/**
 * Evidence per card version (cycle). Rows are never deleted; only evidence of
 * the card's current cycle counts, so a reopened card's older evidence stays in
 * its history without confirming anything.
 *
 * This is the part every template shares: verifications and decisions, which
 * free boards record without gating anything. The evidence template (P3) adds
 * releases, acceptances, QA, test notes and the checks its rules read.
 */
import { randomUUID } from 'node:crypto';
import type { Row, StateRow } from '../../control-plane/state/catalog.js';
import { BoardError, fieldError, forbidden, validation, type FieldError } from './errors.js';
import { stageBoardEvent } from './feed.js';
import { stageInsert, writeCard, type BoardCommand, type BoardRow, type BoardStateView, type CardRow } from './model.js';
import { canManageCard } from './permissions.js';
import { cardAccess } from './access.js';
import { LIMITS, VERIFICATION_KINDS, VERIFICATION_RESULTS } from './constants.js';
import { optionalText } from './fields.js';

export type EvidenceRow = StateRow<'boardEvidence'>;

export function cardEvidence(view: BoardStateView, cardId: string): EvidenceRow[] {
  return [...view.table('boardEvidence').by('cardId', cardId)].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Evidence of the card's current version. */
export function currentEvidence(view: BoardStateView, card: CardRow, kind?: string): EvidenceRow[] {
  return cardEvidence(view, card.id).filter((row) => row.cycle === card.cycle && (!kind || row.kind === kind));
}

/** The newest verification per kind of check decides; `failed` anywhere is a failure. */
export function verificationState(view: BoardStateView, card: CardRow): { count: number; passed: number; failed: number; latest: EvidenceRow | null } {
  const rows = currentEvidence(view, card, 'verification');
  return {
    count: rows.length,
    passed: rows.filter((row) => row.result === 'passed').length,
    failed: rows.filter((row) => row.result === 'failed').length,
    latest: rows[rows.length - 1] ?? null,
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

/** Kinds a template adds beyond verification and decision (the evidence template, P3). */
type EvidenceKindHandler = (command: BoardCommand, board: BoardRow, card: CardRow, input: EvidenceInput) => EvidenceRow;
const EXTRA_KINDS = new Map<string, EvidenceKindHandler>();
export function registerEvidenceKind(kind: string, handler: EvidenceKindHandler): void {
  EXTRA_KINDS.set(kind, handler);
}

const uuidOrNull = (field: string, value: unknown, errors: FieldError[]) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/i.test(value)) {
    errors.push(fieldError(field, 'format', `${field} is a UUID.`));
    return null;
  }
  return value;
};

/**
 * Adds a verification or decision to the card's current version. The card
 * revision rises: evidence is part of what a reader must see.
 */
export function addEvidence(command: BoardCommand, board: BoardRow, card: CardRow, input: EvidenceInput): EvidenceRow {
  const kind = input.kind;
  if (typeof kind === 'string' && EXTRA_KINDS.has(kind)) return EXTRA_KINDS.get(kind)!(command, board, card, input);
  if (kind !== 'verification' && kind !== 'decision')
    throw validation([
      fieldError('kind', 'format', `kind is ${['verification', 'decision', ...EXTRA_KINDS.keys()].join(', ')} on this board.`),
    ], undefined, [card.id]);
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
  const row = {
    id: randomUUID(),
    boardId: board.id,
    cardId: card.id,
    cycle: card.cycle,
    kind,
    result,
    verificationKind,
    basis: null,
    version: null,
    checkedRef,
    releaseId: null,
    questionId,
    messageId,
    body,
    createdById: command.actor.principalId,
    channel: command.actor.channel,
    createdAt: command.now,
  } satisfies Row<'boardEvidence'>;
  stageInsert(command.ctx, 'boardEvidence', row);
  const updated = writeCard(command, card, {});
  stageBoardEvent(command, {
    projectId: board.projectId,
    type: 'evidence.added',
    cardId: card.id,
    cardRevision: updated.revision,
    entityType: 'evidence',
    entityId: row.id,
    data: { kind, result, verification_kind: verificationKind, cycle: card.cycle, checked_ref: checkedRef, body },
  });
  return command.ctx.draft.get('boardEvidence', row.id)!;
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

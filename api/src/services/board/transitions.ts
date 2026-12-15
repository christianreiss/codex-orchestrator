/**
 * Applying a transition: an optional patch first, then the move, archive or
 * restore the template allows, all in one command and one card revision.
 */
import type { Row } from '../../control-plane/state/catalog.js';
import { BoardError, fieldError, validation, type FieldError } from './errors.js';
import { stageBoardEvent } from './feed.js';
import { activeLease, endLease, withCardLease } from './leases.js';
import { applyPatch, preparePatch, type PatchResult } from './cards.js';
import {
  endPosition,
  expectRevision,
  loadCard,
  writeCard,
  type BoardCommand,
  type BoardRow,
  type CardRow,
} from './model.js';
import { boardTemplate, type Advisory, type TransitionEvaluation } from './templates/index.js';
import { actsAsManager } from './principal.js';
import { LIMITS } from './constants.js';

export interface TransitionInput {
  card?: unknown;
  expected_revision?: unknown;
  lease?: unknown;
  to?: unknown;
  params?: unknown;
  patch?: unknown;
  correction?: unknown;
}

export interface TransitionOutcome {
  card: CardRow;
  rule: string;
  advisories: Advisory[];
}

function params(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw validation([fieldError('params', 'format', 'params is an object.')]);
  return raw as Record<string, unknown>;
}

/** The template's verdict for the card as it stands in the draft. */
export function evaluateTransition(
  command: BoardCommand,
  board: BoardRow,
  card: CardRow,
  to: string,
  given: Record<string, unknown>,
  correction: boolean,
): TransitionEvaluation {
  const view = command.ctx.draft;
  const column = view.table('boardColumns').get(card.columnId)!;
  const lease = activeLease(view, card.id);
  return boardTemplate(board.template).evaluate({
    view,
    board,
    card,
    column,
    to,
    params: given,
    actor: command.actor,
    leaseRole: lease?.holderId === command.actor.principalId ? lease.role : null,
    correction,
  });
}

function refusal(card: CardRow, evaluation: TransitionEvaluation): BoardError {
  const unknownLane = evaluation.missing.some((error) => error.field === 'to' && error.reason === 'format');
  return new BoardError(
    unknownLane ? 'validation_failed' : 'transition_not_allowed',
    unknownLane
      ? (evaluation.missing[0]?.message ?? 'Unknown target.')
      : `"${evaluation.label}" is not allowed for card #${card.number} now.`,
    { ids: [card.id], fieldErrors: evaluation.missing, details: { rule: evaluation.rule, to: evaluation.to } },
  );
}

/** One transition of one card, inside the running command. */
export function transitionCard(command: BoardCommand, board: BoardRow, input: TransitionInput): TransitionOutcome {
  const view = command.ctx.draft;
  const card = loadCard(view, board, input.card);
  const errors: FieldError[] = [];
  if (typeof input.to !== 'string' || !input.to) errors.push(fieldError('to', 'required', 'Name the target: a lane key, "next", "archive" or "restore".'));
  if (input.correction !== undefined && typeof input.correction !== 'boolean')
    errors.push(fieldError('correction', 'format', 'correction is true or false.'));
  if (errors.length) throw validation(errors, undefined, [card.id]);
  expectRevision(card, input.expected_revision);
  const given = params(input.params);
  const correction = input.correction === true;
  if (correction) {
    if (!actsAsManager(command.actor)) throw new BoardError('forbidden', 'Only managers and agents correct a card\'s lane.', { ids: [card.id] });
    if (typeof given.reason !== 'string' || !given.reason.trim() || given.reason.length > LIMITS.reasonMax)
      throw validation([fieldError('params.reason', 'required', 'A correction needs a reason.')], undefined, [card.id]);
  }
  return withCardLease(command, board, card, input.lease, () => {
    let patch: PatchResult | undefined;
    if (input.patch !== undefined && input.patch !== null) patch = preparePatch(command, board, card, input.patch);
    // The template judges the card with the patch applied.
    const candidate = patch ? ({ ...card, ...patch.values } as CardRow) : card;
    const evaluation = evaluateTransition(command, board, candidate, input.to as string, given, correction);
    if (!evaluation.allowed || !evaluation.target) throw refusal(card, evaluation);
    const from = view.table('boardColumns').get(card.columnId)!;
    const target = evaluation.target;
    // Rows the template records with the move, on the card's version before it.
    const effects = evaluation.effects?.(command, card);
    const move: Partial<Row<'boardCards'>> = {};
    let type = 'card.moved';
    let toKey: string;
    if (target.kind === 'archive') {
      type = 'card.archived';
      toKey = 'archive';
      Object.assign(move, {
        archivedAt: command.now,
        archivedById: command.actor.principalId,
        archiveKind: target.archiveKind,
        archiveReason: typeof given.reason === 'string' ? given.reason.slice(0, LIMITS.reasonMax) : null,
        archivedFromColumnId: card.columnId,
      });
      // An archived card is read-only: its lease ends with it.
      const lease = activeLease(view, card.id);
      if (lease) endLease(command, lease, 'transitioned');
    } else {
      const column = view.table('boardColumns').get(target.columnId)!;
      toKey = column.columnKey;
      Object.assign(move, {
        columnId: column.id,
        enteredColumnAt: command.now,
        position: endPosition(view, board.id, column.id),
      });
      if (target.kind === 'restore') {
        type = 'card.restored';
        Object.assign(move, { archivedAt: null, archivedById: null, archiveKind: null, archiveReason: null, archivedFromColumnId: null });
      }
    }
    if (evaluation.reopens) move.cycle = card.cycle + 1;
    const updated = patch
      ? applyPatch(command, board, card, patch, move)
      : writeCard(command, card, move);
    stageBoardEvent(command, {
      projectId: board.projectId,
      type,
      cardId: card.id,
      cardRevision: updated.revision,
      data: {
        from: card.archivedAt ? 'archive' : from.columnKey,
        to: toKey,
        rule: evaluation.rule,
        ...(evaluation.advisories.length ? { advisories: evaluation.advisories } : {}),
        ...(correction ? { correction: true, reason: given.reason } : {}),
        ...(evaluation.reopens ? { cycle: updated.cycle } : {}),
        ...(Object.keys(given).length ? { params: given } : {}),
        ...(effects?.data ?? {}),
      },
    });
    for (const event of effects?.events ?? [])
      stageBoardEvent(command, { projectId: board.projectId, cardId: card.id, cardRevision: updated.revision, ...event });
    return { card: updated, rule: evaluation.rule, advisories: evaluation.advisories };
  });
}

/** Runs one item function per batch entry; the first refusal fails the whole batch. */
export function runBatch<T>(items: unknown, run: (item: Record<string, unknown>, index: number) => T): T[] {
  if (!Array.isArray(items) || !items.length)
    throw validation([fieldError('items', 'required', 'items is a non-empty list.')]);
  if (items.length > LIMITS.batchItems)
    throw validation([fieldError('items', 'max', `At most ${LIMITS.batchItems} items per call.`)]);
  return items.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      throw batchFailed(index, validation([fieldError(`items.${index}`, 'format', 'Each item is an object.')]));
    try {
      return run(item as Record<string, unknown>, index);
    } catch (error) {
      if (error instanceof BoardError) throw batchFailed(index, error);
      throw error;
    }
  });
}

function batchFailed(index: number, error: BoardError): BoardError {
  return new BoardError('batch_failed', `Item ${index} was refused (${error.boardCode}); nothing was changed.`, {
    ids: error.ids,
    retryable: error.retryable,
    details: {
      items: [{ index, code: error.boardCode, message: error.message, field_errors: error.fieldErrors ?? [], ...(error.details ? { details: error.details } : {}) }],
    },
  });
}

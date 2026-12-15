/**
 * Card creation, field patches, dependencies and order. Every function runs in
 * a board command and checks rights, revision and rules before it stages
 * anything; the caller raises the card revision once per command.
 */
import { randomUUID } from 'node:crypto';
import type { Row } from '../../control-plane/state/catalog.js';
import { stageDelete } from '../../control-plane/state/rows.js';
import { BoardError, fieldError, forbidden, validation, type FieldError } from './errors.js';
import { stageBoardEvent } from './feed.js';
import {
  boardColumns,
  columnByKey,
  endPosition,
  loadCard,
  stageInsert,
  stageUpdate,
  writeCard,
  type BoardCommand,
  type BoardRow,
  type CardRow,
  type ColumnRow,
} from './model.js';
import { cardAccess } from './access.js';
import { canCreateCardIn, canEditField, canManageCard, FIELD_DEFS } from './permissions.js';
import { FIELD_COLUMNS, normalizeBlockedReason, normalizeDue, normalizeField, normalizeNames } from './fields.js';
import { findDependencyCycle } from './templates/free.js';
import { LIMITS, POSITION_STEP } from './constants.js';

/** Fields a create call may set, beyond the lane. */
const CREATE_FIELDS = [
  'title',
  'description',
  'problem',
  'goal',
  'repro_steps',
  'acceptance_criteria',
  'card_type',
  'prio',
  'area',
  'affected_version',
] as const;

export interface CreateCardInput {
  column?: unknown;
  labels?: unknown;
  due_at?: unknown;
  depends_on?: unknown;
  [field: string]: unknown;
}

export function intakeColumn(columns: readonly ColumnRow[]): ColumnRow | undefined {
  return columns.find((column) => column.kind === 'intake') ?? columns[0];
}

export function createCard(command: BoardCommand, board: BoardRow, input: CreateCardInput): CardRow {
  const view = command.ctx.draft;
  const columns = boardColumns(view, board.id);
  const errors: FieldError[] = [];
  let column: ColumnRow | undefined;
  if (input.column !== undefined && input.column !== null) {
    column = typeof input.column === 'string' ? columnByKey(view, board.id, input.column) : undefined;
    if (!column) errors.push(fieldError('column', 'format', `This board has no lane "${String(input.column)}".`, 'Read board_get for the lane keys.'));
  } else column = intakeColumn(columns);
  if (!column && !errors.length) throw new BoardError('precondition_failed', 'The board has no lanes.');
  if (column && !canCreateCardIn(command.actor, column.kind))
    throw forbidden(`You may create cards only in the intake lane, not in "${column.title}".`);
  const values: Record<string, unknown> = {};
  for (const key of CREATE_FIELDS) {
    if (input[key] === undefined) continue;
    const def = FIELD_DEFS.find((field) => field.key === key)!;
    if (command.actor.role === 'participate' && !def.userEditable) {
      errors.push(fieldError(key, 'locked', `${def.label} is set by a manager or an agent.`));
      continue;
    }
    const value = normalizeField(view, board.id, key, input[key], errors);
    if (value !== undefined) values[FIELD_COLUMNS[key]!] = value;
  }
  if (input.title === undefined) errors.push(fieldError('title', 'required', 'A card needs a title.'));
  const managed = input.labels !== undefined || input.due_at !== undefined || input.depends_on !== undefined;
  if (managed && command.actor.role === 'participate')
    errors.push(fieldError('labels', 'locked', 'Labels, due dates and dependencies are set by a manager or an agent.'));
  const labels = input.labels === undefined ? [] : normalizeNames('labels', input.labels, errors);
  const dueAt = input.due_at === undefined ? null : normalizeDue(input.due_at, errors);
  const dependsOn = input.depends_on === undefined ? [] : resolveDependencies(command, board, null, input.depends_on, errors);
  if (errors.length || !column) throw validation(errors);
  const number = board.nextCardNumber;
  const id = randomUUID();
  stageUpdate(command.ctx, 'boardBoards', board.id, { nextCardNumber: number + 1, updatedAt: command.now });
  const row = {
    id,
    projectId: board.projectId,
    boardId: board.id,
    number,
    columnId: column.id,
    position: endPosition(view, board.id, column.id),
    prio: (values.prio as string | undefined) ?? 'normal',
    cardType: (values.cardType as string | null | undefined) ?? null,
    title: values.title as string,
    description: (values.description as string | null | undefined) ?? null,
    problem: (values.problem as string | null | undefined) ?? null,
    goal: (values.goal as string | null | undefined) ?? null,
    solution: null,
    solutionCycle: null,
    reproSteps: (values.reproSteps as string | null | undefined) ?? null,
    acceptanceCriteria: (values.acceptanceCriteria as string | null | undefined) ?? null,
    affectedVersion: (values.affectedVersion as string | null | undefined) ?? null,
    fixedIn: null,
    refs: [],
    labels: labels ?? [],
    area: (values.area as string | null | undefined) ?? null,
    manualAffected: 'unknown',
    manualTopics: [],
    manualNote: null,
    dueAt: dueAt ?? null,
    blockedReason: null,
    revision: 1,
    cycle: 1,
    leaseGeneration: 0,
    createdById: command.actor.principalId,
    updatedById: command.actor.principalId,
    createdAt: command.now,
    updatedAt: command.now,
    enteredColumnAt: command.now,
    archivedAt: null,
    archivedById: null,
    archiveKind: null,
    archiveReason: null,
    archivedFromColumnId: null,
    sourceKind: null,
    sourceId: null,
    sourceNumber: null,
    importedRevision: null,
    importedHash: null,
  } satisfies Row<'boardCards'>;
  stageInsert(command.ctx, 'boardCards', row);
  replaceDependencies(command, board, id, dependsOn ?? []);
  // The full original text stays in this cold event; the card sheet reads it from here.
  stageBoardEvent(command, {
    projectId: board.projectId,
    type: 'card.created',
    cardId: id,
    cardRevision: 1,
    data: {
      number,
      column: column.columnKey,
      title: row.title,
      description: row.description,
      problem: row.problem,
      goal: row.goal,
      repro_steps: row.reproSteps,
      card_type: row.cardType,
      prio: row.prio,
      labels: row.labels,
      depends_on: (dependsOn ?? []).map((card) => card.number),
    },
  });
  return command.ctx.draft.get('boardCards', id)!;
}

// ── dependencies ─────────────────────────────────────────────────────────────

/** The cards named in `depends_on`, refusing self-dependencies and cycles. */
export function resolveDependencies(
  command: BoardCommand,
  board: BoardRow,
  cardId: string | null,
  raw: unknown,
  errors: FieldError[],
): CardRow[] | undefined {
  if (raw === null) return [];
  if (!Array.isArray(raw)) {
    errors.push(fieldError('depends_on', 'format', 'depends_on is a list of card numbers.'));
    return undefined;
  }
  const view = command.ctx.draft;
  const cards: CardRow[] = [];
  for (const [index, ref] of raw.entries()) {
    try {
      const card = loadCard(view, board, ref, `depends_on.${index}`);
      if (card.id === cardId) {
        errors.push(fieldError(`depends_on.${index}`, 'format', 'A card cannot wait on itself.'));
        continue;
      }
      if (!cards.some((existing) => existing.id === card.id)) cards.push(card);
    } catch (error) {
      if (error instanceof BoardError)
        errors.push(fieldError(`depends_on.${index}`, 'format', error.message));
      else throw error;
    }
  }
  if (cardId && cards.length) {
    const adjacency = new Map<string, string[]>();
    for (const edge of view.table('boardCardDeps').by('boardId', board.id))
      if (edge.cardId !== cardId) adjacency.set(edge.cardId, [...(adjacency.get(edge.cardId) ?? []), edge.dependsOnCardId]);
    adjacency.set(cardId, cards.map((card) => card.id));
    const cycle = findDependencyCycle(adjacency, cardId);
    if (cycle) {
      const numbers = cycle.map((id) => '#' + (view.table('boardCards').get(id)?.number ?? '?'));
      errors.push(fieldError('depends_on', 'format', `This would make a dependency cycle: ${numbers.join(' → ')}.`));
      return undefined;
    }
  }
  return cards;
}

export function replaceDependencies(command: BoardCommand, board: BoardRow, cardId: string, cards: readonly CardRow[]): void {
  const view = command.ctx.draft;
  const existing = view.table('boardCardDeps').by('cardId', cardId);
  const wanted = new Set(cards.map((card) => card.id));
  for (const edge of existing) if (!wanted.has(edge.dependsOnCardId)) stageDelete(command.ctx, 'boardCardDeps', edge.id);
  const kept = new Set(existing.map((edge) => edge.dependsOnCardId));
  for (const card of cards)
    if (!kept.has(card.id))
      stageInsert(command.ctx, 'boardCardDeps', {
        id: randomUUID(),
        projectId: board.projectId,
        boardId: board.id,
        cardId,
        dependsOnCardId: card.id,
        createdAt: command.now,
      });
}

// ── patches ──────────────────────────────────────────────────────────────────

export interface CardPatch {
  [field: string]: unknown;
  labels?: unknown;
  labels_add?: unknown;
  labels_remove?: unknown;
  depends_on?: unknown;
  due_at?: unknown;
  blocked_reason?: unknown;
}

const MANAGED_PATCH_FIELDS = ['labels', 'labels_add', 'labels_remove', 'depends_on', 'due_at', 'blocked_reason'] as const;

export interface PatchResult {
  /** Column values to write, without the revision. */
  values: Partial<Row<'boardCards'>>;
  /** Changed fields as {from, to}, for the event. */
  changes: Record<string, { from: unknown; to: unknown }>;
  dependencies?: CardRow[];
}

/**
 * Validates a patch against the card's current state and the actor's rights.
 * Stages nothing; `applyPatch` writes what this returns.
 */
export function preparePatch(command: BoardCommand, board: BoardRow, card: CardRow, raw: unknown): PatchResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw validation([fieldError('patch', 'format', 'patch is an object of card fields.')], undefined, [card.id]);
  const patch = raw as CardPatch;
  const view = command.ctx.draft;
  const access = cardAccess(view, card);
  const errors: FieldError[] = [];
  const values: Record<string, unknown> = {};
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  const keys = Object.keys(patch);
  if (!keys.length) throw validation([fieldError('patch', 'required', 'The patch changes nothing.')], undefined, [card.id]);
  for (const key of keys) {
    if ((MANAGED_PATCH_FIELDS as readonly string[]).includes(key)) continue;
    if (!FIELD_DEFS.some((field) => field.key === key)) {
      errors.push(fieldError(key, 'format', `"${key}" is not a card field.`));
      continue;
    }
    if (!canEditField(command.actor, access, key)) {
      errors.push(
        fieldError(key, 'locked', card.archivedAt ? 'The card is archived; restore it first.' : 'You may not change this field on this card.'),
      );
      continue;
    }
    const value = normalizeField(view, board.id, key, patch[key], errors);
    if (value === undefined) continue;
    const column = FIELD_COLUMNS[key]!;
    values[column] = value;
    if (key === 'solution') values.solutionCycle = value === null ? null : card.cycle;
    changes[key] = { from: (card as Record<string, unknown>)[column] ?? null, to: value };
  }
  const managed = MANAGED_PATCH_FIELDS.filter((key) => patch[key] !== undefined);
  if (managed.length && !canManageCard(command.actor, access))
    for (const key of managed) errors.push(fieldError(key, 'locked', 'Only managers and agents change this.'));
  let dependencies: CardRow[] | undefined;
  if (!errors.length) {
    if (patch.labels !== undefined || patch.labels_add !== undefined || patch.labels_remove !== undefined) {
      const current = Array.isArray(card.labels) ? (card.labels as string[]) : [];
      let next = patch.labels !== undefined ? (normalizeNames('labels', patch.labels, errors) ?? current) : [...current];
      const add = patch.labels_add === undefined ? [] : (normalizeNames('labels_add', patch.labels_add, errors) ?? []);
      const remove = patch.labels_remove === undefined ? [] : (normalizeNames('labels_remove', patch.labels_remove, errors) ?? []);
      next = [...next.filter((label) => !remove.includes(label)), ...add.filter((label) => !next.includes(label) && !remove.includes(label))];
      if (next.length > LIMITS.labelsMax) errors.push(fieldError('labels', 'max', `At most ${LIMITS.labelsMax} labels.`));
      values.labels = next;
      changes.labels = { from: current, to: next };
    }
    if (patch.due_at !== undefined) {
      const due = normalizeDue(patch.due_at, errors);
      if (due !== undefined) {
        values.dueAt = due;
        changes.due_at = { from: card.dueAt, to: due };
      }
    }
    if (patch.blocked_reason !== undefined) {
      const reason = normalizeBlockedReason(patch.blocked_reason, errors);
      if (reason !== undefined) {
        values.blockedReason = reason;
        changes.blocked_reason = { from: card.blockedReason, to: reason };
      }
    }
    if (patch.depends_on !== undefined) {
      dependencies = resolveDependencies(command, board, card.id, patch.depends_on, errors);
      if (dependencies)
        changes.depends_on = {
          from: view
            .table('boardCardDeps')
            .by('cardId', card.id)
            .map((edge) => view.table('boardCards').get(edge.dependsOnCardId)?.number ?? null),
          to: dependencies.map((dependency) => dependency.number),
        };
    }
  }
  if (errors.length) throw validation(errors, undefined, [card.id]);
  return { values: values as Partial<Row<'boardCards'>>, changes, dependencies };
}

/** Writes a prepared patch, raising the revision once, and stages `card.updated`. */
export function applyPatch(command: BoardCommand, board: BoardRow, card: CardRow, patch: PatchResult, extra: Partial<Row<'boardCards'>> = {}): CardRow {
  if (patch.dependencies) replaceDependencies(command, board, card.id, patch.dependencies);
  const updated = writeCard(command, card, { ...patch.values, ...extra });
  if (Object.keys(patch.changes).length)
    stageBoardEvent(command, {
      projectId: board.projectId,
      type: 'card.updated',
      cardId: card.id,
      cardRevision: updated.revision,
      data: { changes: patch.changes },
    });
  return updated;
}

// ── order ────────────────────────────────────────────────────────────────────

export interface ReorderInput {
  before?: unknown;
  after?: unknown;
  column?: unknown;
}

/** Positions a card before or after a neighbour in its lane, or at its end. */
export function reorderCard(command: BoardCommand, board: BoardRow, card: CardRow, input: ReorderInput): CardRow {
  const view = command.ctx.draft;
  if (!canManageCard(command.actor, cardAccess(view, card))) throw forbidden('Only managers and agents reorder cards.', [card.id]);
  const column = view.table('boardColumns').get(card.columnId)!;
  if (input.column !== undefined && input.column !== null && input.column !== column.columnKey)
    throw validation(
      [fieldError('column', 'format', 'A reorder stays in the card\'s lane.', 'Move it with board_card_transition first.')],
      undefined,
      [card.id],
    );
  if (input.before !== undefined && input.after !== undefined && input.before !== null && input.after !== null)
    throw validation([fieldError('before', 'format', 'Name before or after, not both.')], undefined, [card.id]);
  const lane = view
    .table('boardCards')
    .by('boardId', board.id)
    .filter((row) => row.columnId === card.columnId && !row.archivedAt && row.id !== card.id)
    .sort((a, b) => a.position - b.position || a.number - b.number);
  let position: number;
  const anchorRef = input.before ?? input.after;
  if (anchorRef === undefined || anchorRef === null) position = (lane[lane.length - 1]?.position ?? 0) + POSITION_STEP;
  else {
    const anchor = loadCard(view, board, anchorRef, input.before !== undefined && input.before !== null ? 'before' : 'after');
    const index = lane.findIndex((row) => row.id === anchor.id);
    if (index < 0)
      throw validation([fieldError('before', 'format', `#${anchor.number} is not in the same lane.`)], undefined, [card.id]);
    if (input.before !== undefined && input.before !== null) {
      const previous = lane[index - 1]?.position ?? anchor.position - 2 * POSITION_STEP;
      position = (previous + anchor.position) / 2;
    } else {
      const next = lane[index + 1]?.position ?? anchor.position + 2 * POSITION_STEP;
      position = (anchor.position + next) / 2;
    }
    const neighbours = lane.map((row) => row.position);
    if (neighbours.some((value) => Math.abs(value - position) < 1e-6)) {
      // The gap is exhausted: spread the lane out again (no revision; order is unchanged).
      const ordered = [...lane];
      const insertAt = input.before !== undefined && input.before !== null ? index : index + 1;
      ordered.splice(insertAt, 0, card);
      ordered.forEach((row, i) => {
        if (row.id !== card.id) stageUpdate(command.ctx, 'boardCards', row.id, { position: (i + 1) * POSITION_STEP });
      });
      position = (insertAt + 1) * POSITION_STEP;
    }
  }
  const updated = writeCard(command, card, { position });
  stageBoardEvent(command, {
    projectId: board.projectId,
    type: 'card.reordered',
    cardId: card.id,
    cardRevision: updated.revision,
    data: { column: column.columnKey, from_position: card.position, to_position: position },
  });
  return updated;
}

/**
 * Board administration the console's settings sheet needs (P7): lanes and the
 * label and area vocabulary. Console-only `manage` operations; agents never
 * edit lanes (design D4).
 *
 * Lanes. A free board's lanes are rows the manager edits: title, meaning,
 * kind, WIP limit, the roles a lane expects, the lane a bare release advances
 * to, a colour name and the order. A lane the template fixes (`template_locked`,
 * every lane of a template whose lanes are not editable) keeps its key, kind,
 * roles, next lane and place; only its title, WIP limit and colour change
 * (design D6). A board has at most one intake, one terminal and one blocked
 * lane, because card creation and the release precedence look them up by kind.
 * A lane that still holds a card, active or archived, is not deleted: archived
 * cards keep their lane as their place, and a restore returns them there.
 *
 * Labels and areas. Cards keep label names as free text; a definition adds a
 * colour name, an order and the area vocabulary. Defining a name again changes
 * it; `archived: true` retires it from the pickers without touching cards.
 *
 * Every refusal happens in `prepare` against the draft (dry-run parity), and
 * every change raises the board revision and records `board.settings_changed`.
 */
import { randomUUID } from 'node:crypto';
import type { Json } from '../../../control-plane/commands.js';
import type { Row } from '../../../control-plane/state/catalog.js';
import { stageDelete } from '../../../control-plane/state/rows.js';
import { BoardError, fieldError, forbidden, validation, type FieldError } from '../errors.js';
import { stageBoardEvent } from '../feed.js';
import { boardColumns, stageInsert, stageUpdate, type BoardCommand, type BoardRow, type ColumnRow } from '../model.js';
import { canAdministerBoard } from '../permissions.js';
import { boardTemplate } from '../templates/index.js';
import { COLUMN_KINDS, LIMITS, type ColumnKind } from '../constants.js';
import { PROJECT_BOARD_ROLES } from '../../project-board-roles.js';
import { boardView, columnView, type ViewContext } from '../views.js';
import { scope } from './core.js';
import { S, writeInput } from './schema.js';
import type { BoardOp } from './types.js';

const json = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;

const LANE_KEY = /^[a-z][a-z0-9_]{0,63}$/;
const COLOR_NAME = /^[a-z][a-z0-9-]{0,15}$/;
/** Kinds a board holds at most once: card creation and the release precedence find them by kind. */
const SINGLE_KINDS: readonly ColumnKind[] = ['intake', 'terminal', 'blocked'];
const LABEL_KINDS = ['label', 'area'] as const;
const LOCKED_LANE_FIELDS = ['title', 'wip_limit', 'color'] as const;

function viewContext(command: BoardCommand): ViewContext {
  return { view: command.ctx.draft, runtime: command.runtime, actor: command.actor, nowMs: command.nowMs };
}

function requireManager(command: BoardCommand, what: string): void {
  if (!canAdministerBoard(command.actor)) throw forbidden(`${what} is for project managers.`);
}

/** Raises the board revision and records what changed. */
function settingsChanged(command: BoardCommand, board: BoardRow, data: Record<string, unknown>): BoardRow {
  const updated = stageUpdate(command.ctx, 'boardBoards', board.id, {
    revision: board.revision + 1,
    updatedAt: command.now,
  }) as BoardRow;
  stageBoardEvent(command, {
    projectId: board.projectId,
    type: 'board.settings_changed',
    entityType: 'board',
    entityId: board.id,
    data: { ...data, revision: updated.revision },
  });
  return updated;
}

/** Whether the template lets this lane change beyond its title, WIP limit and colour. */
function laneLocked(board: BoardRow, column: ColumnRow | undefined): boolean {
  if (!boardTemplate(board.template).lanesEditable) return true;
  return column ? column.templateLocked === 1 : false;
}

interface LaneValues {
  title?: string;
  meaning?: string | null;
  kind?: ColumnKind;
  wipLimit?: number | null;
  allowedRoles?: string[] | null;
  next?: string | null;
  color?: string | null;
}

/** Validates the lane fields of an upsert; collects every error before refusing. */
function laneValues(input: Record<string, unknown>, errors: FieldError[]): LaneValues {
  const values: LaneValues = {};
  if (input.title !== undefined) {
    if (typeof input.title !== 'string' || !input.title.trim() || input.title.trim().length > 255)
      errors.push(fieldError('title', 'format', 'title is text of 1 to 255 characters.'));
    else values.title = input.title.trim();
  }
  if (input.meaning !== undefined) {
    if (input.meaning === null || input.meaning === '') values.meaning = null;
    else if (typeof input.meaning !== 'string' || input.meaning.length > 500)
      errors.push(fieldError('meaning', 'max', 'meaning is text of at most 500 characters.'));
    else values.meaning = input.meaning.trim() || null;
  }
  if (input.kind !== undefined) {
    if (!(COLUMN_KINDS as readonly unknown[]).includes(input.kind))
      errors.push(fieldError('kind', 'format', `kind is one of ${COLUMN_KINDS.join(', ')}.`));
    else values.kind = input.kind as ColumnKind;
  }
  if (input.wip_limit !== undefined) {
    if (input.wip_limit === null || input.wip_limit === 0) values.wipLimit = null;
    else if (typeof input.wip_limit !== 'number' || !Number.isInteger(input.wip_limit) || input.wip_limit < 1 || input.wip_limit > 999)
      errors.push(fieldError('wip_limit', 'format', 'wip_limit is a whole number from 1 to 999, or null for no limit.'));
    else values.wipLimit = input.wip_limit;
  }
  if (input.allowed_roles !== undefined) {
    if (input.allowed_roles === null) values.allowedRoles = null;
    else if (
      !Array.isArray(input.allowed_roles) ||
      input.allowed_roles.some((role) => !(PROJECT_BOARD_ROLES as readonly unknown[]).includes(role))
    )
      errors.push(fieldError('allowed_roles', 'format', `allowed_roles is a list of ${PROJECT_BOARD_ROLES.join(', ')}, or null for anyone.`));
    else values.allowedRoles = input.allowed_roles.length ? [...new Set(input.allowed_roles as string[])] : null;
  }
  if (input.next !== undefined) {
    if (input.next === null || input.next === '') values.next = null;
    else if (typeof input.next !== 'string') errors.push(fieldError('next', 'format', 'next is a lane key, or null.'));
    else values.next = input.next;
  }
  if (input.color !== undefined) {
    if (input.color === null || input.color === '') values.color = null;
    else if (typeof input.color !== 'string' || !COLOR_NAME.test(input.color))
      errors.push(fieldError('color', 'format', 'color is a colour name of up to 16 lower-case letters, digits and dashes.'));
    else values.color = input.color;
  }
  return values;
}

const LANE_FIELD_NAMES: Record<keyof LaneValues, string> = {
  title: 'title',
  meaning: 'meaning',
  kind: 'kind',
  wipLimit: 'wip_limit',
  allowedRoles: 'allowed_roles',
  next: 'next',
  color: 'color',
};

/** Places `column` one step up or down; renumbers the board's lanes 0..n-1. */
function moveLane(command: BoardCommand, board: BoardRow, column: ColumnRow, direction: unknown): { from: number; to: number } | null {
  const lanes = boardColumns(command.ctx.draft, board.id);
  const index = lanes.findIndex((lane) => lane.id === column.id);
  const target = direction === 'up' ? index - 1 : index + 1;
  if (target < 0 || target >= lanes.length) return null;
  const neighbour = lanes[target]!;
  if (laneLocked(board, neighbour))
    throw validation([fieldError('move', 'locked', `"${neighbour.title}" keeps its place on this board.`)], undefined, [column.id]);
  const order = [...lanes];
  order.splice(index, 1);
  order.splice(target, 0, column);
  order.forEach((lane, position) => {
    if (lane.position !== position) stageUpdate(command.ctx, 'boardColumns', lane.id, { position, updatedAt: command.now });
  });
  return { from: index, to: target };
}

export function upsertLane(command: BoardCommand, board: BoardRow, input: Record<string, unknown>): ColumnRow {
  requireManager(command, 'Changing lanes');
  const view = command.ctx.draft;
  const lanes = boardColumns(view, board.id);
  const errors: FieldError[] = [];
  const existing = input.column !== undefined && input.column !== null ? lanes.find((lane) => lane.columnKey === input.column) : undefined;
  if (input.column !== undefined && input.column !== null && !existing)
    throw validation([fieldError('column', 'format', `This board has no lane "${String(input.column)}".`, 'Read board_get for the lane keys.')]);
  const creating = !existing;
  if (input.move !== undefined && input.move !== 'up' && input.move !== 'down')
    errors.push(fieldError('move', 'format', 'move is "up" or "down".'));
  const values = laneValues(input, errors);
  if (creating) {
    if (!boardTemplate(board.template).lanesEditable)
      throw validation([fieldError('column', 'locked', 'This board template has fixed lanes; rename or limit them instead.')]);
    if (typeof input.key !== 'string' || !LANE_KEY.test(input.key))
      errors.push(fieldError('key', input.key === undefined ? 'required' : 'format', 'A new lane needs a key: a lower-case letter, then letters, digits or underscores (at most 64).'));
    else if (lanes.some((lane) => lane.columnKey === input.key))
      errors.push(fieldError('key', 'format', `The board already has a lane "${input.key}".`));
    if (values.title === undefined) errors.push(fieldError('title', 'required', 'A new lane needs a title.'));
    if (input.move !== undefined) errors.push(fieldError('move', 'format', 'A new lane is added at the end; move it afterwards.'));
  } else if (input.key !== undefined && input.key !== existing.columnKey) {
    errors.push(fieldError('key', 'locked', 'A lane keeps its key: agents and links name the lane by it.', 'Change the title instead.'));
  }
  if (!creating && laneLocked(board, existing)) {
    for (const [field, name] of Object.entries(LANE_FIELD_NAMES) as [keyof LaneValues, string][])
      if (values[field] !== undefined && !(LOCKED_LANE_FIELDS as readonly string[]).includes(name))
        errors.push(fieldError(name, 'locked', `The board template fixes the ${name.replace('_', ' ')} of "${existing.title}"; only its title, WIP limit and colour change.`));
    if (input.move !== undefined) errors.push(fieldError('move', 'locked', `"${existing.title}" keeps its place on this board.`));
  }
  // A fixed lane's other fields were refused above; their values are not judged again.
  const fixed = !creating && laneLocked(board, existing);
  let nextId: string | null | undefined;
  if (values.next !== undefined && !fixed) {
    if (values.next === null) nextId = null;
    else {
      const target = lanes.find((lane) => lane.columnKey === values.next);
      if (!target) errors.push(fieldError('next', 'format', `This board has no lane "${values.next}".`));
      else if (existing && target.id === existing.id) errors.push(fieldError('next', 'format', 'A lane cannot advance to itself.'));
      else nextId = target.id;
    }
  }
  if (values.kind !== undefined && !fixed && SINGLE_KINDS.includes(values.kind)) {
    const holder = lanes.find((lane) => lane.kind === values.kind && lane.id !== existing?.id);
    if (holder)
      errors.push(
        fieldError('kind', 'format', `The board already has a ${values.kind} lane: "${holder.title}".`, `Change "${holder.title}" to a work lane first.`),
      );
  }
  if (!creating && !errors.length && input.move === undefined) {
    const unchanged = (Object.keys(values) as (keyof LaneValues)[]).every((field) => {
      if (field === 'next') return nextId === existing.defaultNextColumnId;
      const current = { title: existing.title, meaning: existing.meaning, kind: existing.kind, wipLimit: existing.wipLimit, allowedRoles: existing.allowedRoles, color: existing.color }[field];
      return JSON.stringify(current ?? null) === JSON.stringify(values[field] ?? null);
    });
    if (unchanged) errors.push(fieldError('column', 'required', 'Nothing to change.'));
  }
  if (errors.length) throw validation(errors, undefined, existing ? [existing.id] : undefined);

  if (creating) {
    const id = randomUUID();
    const row = {
      id,
      boardId: board.id,
      projectId: board.projectId,
      columnKey: input.key as string,
      title: values.title!,
      meaning: values.meaning ?? null,
      position: lanes.length,
      kind: values.kind ?? 'work',
      wipLimit: values.wipLimit ?? null,
      allowedRoles: values.allowedRoles ?? null,
      defaultNextColumnId: nextId ?? null,
      color: values.color ?? null,
      userWritable: values.kind === 'intake' ? 1 : 0,
      templateLocked: 0,
      createdAt: command.now,
      updatedAt: command.now,
    } satisfies Row<'boardColumns'>;
    stageInsert(command.ctx, 'boardColumns', row);
    settingsChanged(command, board, { change: 'lane.created', lane: row.columnKey });
    return command.ctx.draft.get('boardColumns', id)!;
  }

  const patch: Partial<Row<'boardColumns'>> = {};
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  const note = <K extends keyof Row<'boardColumns'>>(field: K, name: string, to: Row<'boardColumns'>[K], from: unknown) => {
    if (JSON.stringify(from ?? null) === JSON.stringify(to ?? null)) return;
    patch[field] = to;
    changes[name] = { from, to };
  };
  if (values.title !== undefined) note('title', 'title', values.title, existing.title);
  if (values.meaning !== undefined) note('meaning', 'meaning', values.meaning, existing.meaning);
  if (values.kind !== undefined) {
    note('kind', 'kind', values.kind, existing.kind);
    // The intake lane is where participants write (KB USER columns on a free board).
    if (values.kind !== existing.kind) patch.userWritable = values.kind === 'intake' ? 1 : 0;
  }
  if (values.wipLimit !== undefined) note('wipLimit', 'wip_limit', values.wipLimit, existing.wipLimit);
  if (values.allowedRoles !== undefined) note('allowedRoles', 'allowed_roles', values.allowedRoles, existing.allowedRoles);
  if (nextId !== undefined)
    note('defaultNextColumnId', 'next', nextId, existing.defaultNextColumnId);
  if (values.color !== undefined) note('color', 'color', values.color, existing.color);
  if (Object.keys(patch).length) stageUpdate(command.ctx, 'boardColumns', existing.id, { ...patch, updatedAt: command.now });
  const moved = input.move !== undefined ? moveLane(command, board, existing, input.move) : null;
  if (input.move !== undefined && !moved && !Object.keys(changes).length)
    throw validation([fieldError('move', 'format', `"${existing.title}" is already the ${input.move === 'up' ? 'first' : 'last'} lane.`)], undefined, [existing.id]);
  // `next` is reported by key, not id, so the event reads without a lookup.
  if (changes.next) {
    const key = (id: unknown) => (typeof id === 'string' ? (lanes.find((lane) => lane.id === id)?.columnKey ?? null) : null);
    changes.next = { from: key(changes.next.from), to: key(changes.next.to) };
  }
  settingsChanged(command, board, {
    change: moved && !Object.keys(changes).length ? 'lane.moved' : 'lane.updated',
    lane: existing.columnKey,
    ...(Object.keys(changes).length ? { changes } : {}),
    ...(moved ? { moved } : {}),
  });
  return command.ctx.draft.get('boardColumns', existing.id)!;
}

export function deleteLane(command: BoardCommand, board: BoardRow, key: unknown): void {
  requireManager(command, 'Deleting lanes');
  const view = command.ctx.draft;
  const lanes = boardColumns(view, board.id);
  if (typeof key !== 'string' || !key) throw validation([fieldError('column', 'required', 'Name the lane by its key.')]);
  const column = lanes.find((lane) => lane.columnKey === key);
  if (!column) throw validation([fieldError('column', 'format', `This board has no lane "${key}".`, 'Read board_get for the lane keys.')]);
  if (laneLocked(board, column))
    throw validation([fieldError('column', 'locked', `The board template fixes "${column.title}"; it cannot be deleted.`)], undefined, [column.id]);
  if (lanes.length === 1) throw new BoardError('precondition_failed', 'A board keeps at least one lane.', { ids: [column.id] });
  const cards = view.table('boardCards').by('boardId', board.id).filter((card) => card.columnId === column.id);
  const active = cards.filter((card) => !card.archivedAt).length;
  if (active)
    throw new BoardError('precondition_failed', `"${column.title}" still holds ${active} ${active === 1 ? 'card' : 'cards'}.`, {
      ids: [column.id],
      fieldErrors: [fieldError('column', 'format', 'The lane is not empty.', 'Move its cards to another lane first.')],
    });
  if (cards.length)
    throw new BoardError(
      'precondition_failed',
      `${cards.length} archived ${cards.length === 1 ? 'card keeps' : 'cards keep'} "${column.title}" as ${cards.length === 1 ? 'its' : 'their'} place.`,
      {
        ids: [column.id],
        fieldErrors: [
          fieldError('column', 'format', 'Archived cards return to this lane when restored.', 'Rename the lane or clear its WIP limit instead of deleting it.'),
        ],
      },
    );
  for (const lane of lanes)
    if (lane.defaultNextColumnId === column.id)
      stageUpdate(command.ctx, 'boardColumns', lane.id, { defaultNextColumnId: null, updatedAt: command.now });
  stageDelete(command.ctx, 'boardColumns', column.id);
  boardColumns(command.ctx.draft, board.id).forEach((lane, position) => {
    if (lane.position !== position) stageUpdate(command.ctx, 'boardColumns', lane.id, { position, updatedAt: command.now });
  });
  settingsChanged(command, board, { change: 'lane.deleted', lane: column.columnKey });
}

export function defineLabel(command: BoardCommand, board: BoardRow, input: Record<string, unknown>) {
  requireManager(command, 'Defining labels and areas');
  const errors: FieldError[] = [];
  if (!(LABEL_KINDS as readonly unknown[]).includes(input.kind)) errors.push(fieldError('kind', 'format', 'kind is "label" or "area".'));
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > LIMITS.labelMax)
    errors.push(fieldError('name', name ? 'max' : 'required', `name is text of 1 to ${LIMITS.labelMax} characters.`));
  if (input.color !== undefined && input.color !== null && (typeof input.color !== 'string' || !COLOR_NAME.test(input.color)))
    errors.push(fieldError('color', 'format', 'color is a colour name of up to 16 lower-case letters, digits and dashes.'));
  if (input.position !== undefined && (typeof input.position !== 'number' || !Number.isInteger(input.position) || input.position < 0 || input.position > 9999))
    errors.push(fieldError('position', 'format', 'position is a whole number from 0 to 9999.'));
  if (input.archived !== undefined && typeof input.archived !== 'boolean') errors.push(fieldError('archived', 'format', 'archived is true or false.'));
  if (errors.length) throw validation(errors);
  const kind = input.kind as (typeof LABEL_KINDS)[number];
  const all = command.ctx.draft.table('boardLabels').by('boardId', board.id);
  const existing = all.find((row) => row.kind === kind && row.name === name);
  const color = input.color === undefined ? undefined : ((input.color as string | null) || null);
  const archivedAt = input.archived === undefined ? undefined : input.archived ? (existing?.archivedAt ?? command.now) : null;
  if (!existing) {
    if (input.archived === true) throw validation([fieldError('name', 'format', `There is no ${kind} "${name}" to archive.`)]);
    const position = (input.position as number | undefined) ?? all.filter((row) => row.kind === kind).reduce((max, row) => Math.max(max, row.position + 1), 0);
    const row = { id: randomUUID(), boardId: board.id, kind, name, color: color ?? null, position, archivedAt: null, createdAt: command.now } satisfies Row<'boardLabels'>;
    stageInsert(command.ctx, 'boardLabels', row);
    settingsChanged(command, board, { change: `${kind}.defined`, name });
    return command.ctx.draft.get('boardLabels', row.id)!;
  }
  const patch: Partial<Row<'boardLabels'>> = {};
  if (color !== undefined && color !== existing.color) patch.color = color;
  if (input.position !== undefined && input.position !== existing.position) patch.position = input.position as number;
  if (archivedAt !== undefined && archivedAt !== existing.archivedAt) patch.archivedAt = archivedAt;
  if (!Object.keys(patch).length) throw validation([fieldError('name', 'required', `The ${kind} "${name}" already reads like this; nothing to change.`)]);
  stageUpdate(command.ctx, 'boardLabels', existing.id, patch);
  settingsChanged(command, board, {
    change: patch.archivedAt !== undefined ? (patch.archivedAt ? `${kind}.archived` : `${kind}.restored`) : `${kind}.defined`,
    name,
  });
  return command.ctx.draft.get('boardLabels', existing.id)!;
}

const laneInput = {
  title: { type: 'string', minLength: 1, maxLength: 255 },
  meaning: { type: ['string', 'null'], maxLength: 500 },
  kind: { type: 'string', enum: [...COLUMN_KINDS] },
  wip_limit: { type: ['integer', 'null'], minimum: 0, maximum: 999 },
  allowed_roles: { type: ['array', 'null'], items: { type: 'string', enum: [...PROJECT_BOARD_ROLES] } },
  next: { type: ['string', 'null'], description: 'The lane key a bare release advances to, or null.' },
  color: { type: ['string', 'null'], maxLength: 16 },
};

export const SETTINGS_OPS: readonly BoardOp[] = [
  {
    name: 'board_column_upsert',
    kind: 'write',
    tier: 'manage',
    surfaces: ['console'],
    title: 'Change lane',
    description:
      'Adds a lane (key and title) or changes one named by column: title, meaning, kind, WIP limit, expected roles, next lane, colour, and move up or down. Template lanes change only title, WIP limit and colour.',
    input: writeInput(
      {
        slug: S.slug,
        board: S.board,
        column: { type: 'string', description: 'The key of the lane to change; omit to add a lane.' },
        key: { type: 'string', maxLength: 64, description: 'The key of a new lane.' },
        ...laneInput,
        move: { type: 'string', enum: ['up', 'down'] },
      },
      ['slug'],
    ),
    prepare(command, input) {
      const { board } = scope(command.ctx.draft, input);
      const column = upsertLane(command, board, input);
      const view = command.ctx.draft;
      return json({
        column: columnView(view, column, view.table('boardCards').by('boardId', board.id)),
        board: boardView(viewContext(command), view.get('boardBoards', board.id)!),
      });
    },
  },
  {
    name: 'board_column_delete',
    kind: 'write',
    tier: 'manage',
    surfaces: ['console'],
    title: 'Delete lane',
    description: 'Deletes an empty lane that no card, active or archived, still has as its place. Lanes that pointed to it as their next lane no longer advance anywhere.',
    input: writeInput({ slug: S.slug, board: S.board, column: { type: 'string' } }, ['slug', 'column']),
    prepare(command, input) {
      const { board } = scope(command.ctx.draft, input);
      deleteLane(command, board, input.column);
      return json({ deleted: input.column, board: boardView(viewContext(command), command.ctx.draft.get('boardBoards', board.id)!) });
    },
  },
  {
    name: 'board_label_define',
    kind: 'write',
    tier: 'manage',
    surfaces: ['console'],
    title: 'Define label or area',
    description: 'Adds or changes a label or area of the board (colour name, order), or archives it from the pickers. Cards keep the names they carry.',
    input: writeInput(
      {
        slug: S.slug,
        board: S.board,
        kind: { type: 'string', enum: [...LABEL_KINDS] },
        name: { type: 'string', minLength: 1, maxLength: LIMITS.labelMax },
        color: { type: ['string', 'null'], maxLength: 16 },
        position: { type: 'integer', minimum: 0, maximum: 9999 },
        archived: { type: 'boolean' },
      },
      ['slug', 'kind', 'name'],
    ),
    prepare(command, input) {
      const { board } = scope(command.ctx.draft, input);
      const label = defineLabel(command, board, input);
      return json({
        label: { kind: label.kind, name: label.name, color: label.color, position: label.position, archived: Boolean(label.archivedAt) },
        board: boardView(viewContext(command), command.ctx.draft.get('boardBoards', board.id)!),
      });
    },
  },
];

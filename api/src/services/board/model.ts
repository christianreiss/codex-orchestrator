/**
 * Board rows in owner state: lookups that read a snapshot or a command's draft
 * alike, and the staging helpers every slice writes through. No permission
 * checks live here; those are in permissions.ts and the templates.
 */
import * as schema from '../../db/schema.js';
import type { OwnedTableName, Row, StateRow } from '../../control-plane/state/catalog.js';
import type { EntityView } from '../../control-plane/state/store.js';
import type { OwnerMutationContext, OwnerRuntime } from '../../control-plane/state/runtime.js';
import { stageUpdate } from '../../control-plane/state/rows.js';
import { BoardError, fieldError, notFound, validation } from './errors.js';
import type { BoardActor } from './principal.js';
import { POSITION_STEP } from './constants.js';

/** A snapshot or a draft: both answer `table()` with the committed or staged rows. */
export interface BoardStateView {
  table<K extends OwnedTableName>(name: K): EntityView<K>;
}

export type BoardRow = StateRow<'boardBoards'>;
export type ColumnRow = StateRow<'boardColumns'>;
export type CardRow = StateRow<'boardCards'>;
export type LeaseRow = StateRow<'boardLeases'>;
export type ProjectRow = StateRow<'coordProjects'>;

/** One running board write: its owner context, the actor and the command's clock. */
export interface BoardCommand {
  readonly ctx: OwnerMutationContext;
  readonly runtime: OwnerRuntime;
  readonly actor: BoardActor;
  /** RFC3339 time of the command. */
  readonly now: string;
  readonly nowMs: number;
}

export function boardCommand(ctx: OwnerMutationContext, runtime: OwnerRuntime, actor: BoardActor, nowMs = Date.now()): BoardCommand {
  return { ctx, runtime, actor, now: new Date(nowMs).toISOString(), nowMs };
}

/** Inserts an owned row: staged in the draft, written in the command's transaction. */
export function stageInsert<K extends OwnedTableName>(ctx: OwnerMutationContext, name: K, row: Row<K>): void {
  ctx.draft.upsert(name, row);
  ctx.write(async (tx) => {
    await tx.insert(schema[name]).values(row as never);
  });
}

/** Writes a row to SQL only: history the owner does not keep (a released console lease). */
export function stageColdInsert<K extends OwnedTableName>(ctx: OwnerMutationContext, name: K, row: Row<K>): void {
  ctx.write(async (tx) => {
    await tx.insert(schema[name]).values(row as never);
  });
}

export { stageUpdate };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

export function projectBySlug(view: BoardStateView, slug: unknown): ProjectRow {
  if (typeof slug !== 'string' || !slug.trim())
    throw validation([fieldError('slug', 'required', 'Name the project by its slug.')]);
  const project = view.table('coordProjects').by('slug', slug.trim()).find((row) => !row.archivedAt);
  if (!project) throw notFound('Project', slug);
  return project as ProjectRow;
}

/** The project's board by slug, or its default board (`default`, else the oldest). */
export function projectBoard(view: BoardStateView, projectId: number, boardSlug?: unknown): BoardRow {
  const boards = view
    .table('boardBoards')
    .by('projectId', projectId)
    .filter((row) => !row.archivedAt);
  if (boardSlug !== undefined && boardSlug !== null) {
    const found = boards.find((row) => row.slug === boardSlug);
    if (!found) throw notFound('Board', String(boardSlug));
    return found;
  }
  const found =
    boards.find((row) => row.slug === 'default') ??
    [...boards].sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
  if (!found) throw notFound('Board of this project');
  return found;
}

export function boardColumns(view: BoardStateView, boardId: string): ColumnRow[] {
  return [...view.table('boardColumns').by('boardId', boardId)].sort((a, b) => a.position - b.position);
}

export function columnById(view: BoardStateView, id: string): ColumnRow {
  const column = view.table('boardColumns').get(id);
  if (!column) throw notFound('Lane', id);
  return column;
}

export function columnByKey(view: BoardStateView, boardId: string, key: string): ColumnRow | undefined {
  return view.table('boardColumns').by('boardId', boardId).find((row) => row.columnKey === key);
}

/** `#17`, `17`, 17 or the card UUID. */
export function parseCardRef(raw: unknown): { id: string } | { number: number } | null {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw > 0 ? { number: raw } : null;
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (UUID.test(text)) return { id: text.toLowerCase() };
  const digits = text.startsWith('#') ? text.slice(1) : text;
  if (/^\d+$/.test(digits)) {
    const number = Number(digits);
    if (Number.isSafeInteger(number) && number > 0) return { number };
  }
  return null;
}

export function loadCard(view: BoardStateView, board: BoardRow, raw: unknown, field = 'card'): CardRow {
  const ref = parseCardRef(raw);
  if (!ref) throw validation([fieldError(field, 'format', 'A card is named by its number (17 or "#17") or its UUID.')]);
  const card =
    'id' in ref
      ? view.table('boardCards').get(ref.id)
      : view.table('boardCards').by('boardId', board.id).find((row) => row.number === ref.number);
  if (!card || card.boardId !== board.id) throw notFound(`Card ${typeof raw === 'number' ? '#' + raw : String(raw)}`);
  return card;
}

/** Optimistic concurrency: the caller states the revision it read. */
export function expectRevision(card: CardRow, expected: unknown): void {
  if (expected === undefined || expected === null)
    throw new BoardError('validation_failed', 'expected_revision is missing.', {
      ids: [card.id],
      fieldErrors: [
        fieldError(
          'expected_revision',
          'required',
          'Required for every card change.',
          `Read the card and send its revision (currently ${card.revision}).`,
        ),
      ],
    });
  if (typeof expected !== 'number' || !Number.isSafeInteger(expected))
    throw validation([fieldError('expected_revision', 'format', 'expected_revision is a whole number.')], undefined, [card.id]);
  if (expected !== card.revision)
    throw new BoardError(
      'version_conflict',
      `The card changed since it was read (expected revision ${expected}, current ${card.revision}). Read it again and check your change.`,
      {
        ids: [card.id],
        details: {
          current_revision: card.revision,
          expected_revision: expected,
          updated_at: card.updatedAt,
          updated_by: card.updatedById,
          next_step:
            'Read the current card, check whether your intent still holds, then send it again with a new request_id. Do not just copy the newest revision.',
        },
      },
    );
}

/** Writes card fields and raises the revision once. */
export function writeCard(command: BoardCommand, card: CardRow, patch: Partial<Row<'boardCards'>>): CardRow {
  return stageUpdate(command.ctx, 'boardCards', card.id, {
    ...patch,
    revision: card.revision + 1,
    updatedAt: command.now,
    updatedById: command.actor.principalId,
  }) as CardRow;
}

/** The position after the last active card of a lane. */
export function endPosition(view: BoardStateView, boardId: string, columnId: string): number {
  let max = 0;
  for (const card of view.table('boardCards').by('boardId', boardId))
    if (card.columnId === columnId && !card.archivedAt && card.position > max) max = card.position;
  return max + POSITION_STEP;
}

export function activeCards(view: BoardStateView, boardId: string): CardRow[] {
  return view
    .table('boardCards')
    .by('boardId', boardId)
    .filter((card) => !card.archivedAt);
}

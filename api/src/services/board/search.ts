/**
 * Card search over owner state, with a stable keyset cursor.
 *
 * Sort `board` (default): the Questions lane first, then lane order, prio
 * (urgent first, someday last), manual position, number. Sort `updated`:
 * newest change first. The cursor holds the sort key of the last card and a
 * hash of the filters; a cursor with other filters is refused. A card that
 * changes its sort position between two pages can be skipped or repeated; the
 * change feed is the reliable way to stay in sync.
 */
import { createHash } from 'node:crypto';
import { canonicalCommand, type Json } from '../../control-plane/commands.js';
import { BoardError, fieldError, validation, type FieldError } from './errors.js';
import { activeLease, leaseLive } from './leases.js';
import { boardColumns, type BoardRow, type CardRow } from './model.js';
import { CARD_PRIOS, LIMITS, PRIO_ORDER, type CardPrio } from './constants.js';
import { cardQuestionState, cardSummary, type CardSummary, type ViewContext } from './views.js';
import { unmetDependencies } from './templates/free.js';

export interface SearchInput {
  columns?: unknown;
  prio?: unknown;
  labels?: unknown;
  asking?: unknown;
  waiting_for_me?: unknown;
  mine?: unknown;
  unclaimed?: unknown;
  ready?: unknown;
  archived?: unknown;
  text?: unknown;
  sort?: unknown;
  cursor?: unknown;
  limit?: unknown;
}

type SortKey = (number | string)[];

const bool = (field: string, value: unknown, errors: FieldError[]) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') {
    errors.push(fieldError(field, 'format', `${field} is true or false.`));
    return undefined;
  }
  return value;
};

function compare(a: SortKey, b: SortKey, descending: boolean): number {
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!,
      y = b[i]!;
    if (x === y) continue;
    const order = x < y ? -1 : 1;
    return descending ? -order : order;
  }
  return 0;
}

export function searchCards(context: ViewContext, board: BoardRow, input: SearchInput): { cards: CardSummary[]; next_cursor: string | null; total: number } {
  const errors: FieldError[] = [];
  const { view } = context;
  const columns = boardColumns(view, board.id);
  let columnIds: Set<string> | undefined;
  if (input.columns !== undefined && input.columns !== null) {
    if (!Array.isArray(input.columns)) errors.push(fieldError('columns', 'format', 'columns is a list of lane keys.'));
    else {
      columnIds = new Set();
      for (const key of input.columns) {
        const column = columns.find((row) => row.columnKey === key);
        if (!column) errors.push(fieldError('columns', 'format', `This board has no lane "${String(key)}".`));
        else columnIds.add(column.id);
      }
    }
  }
  if (input.prio !== undefined && input.prio !== null && !(CARD_PRIOS as readonly unknown[]).includes(input.prio))
    errors.push(fieldError('prio', 'format', `prio is one of ${CARD_PRIOS.join(', ')}.`));
  let labels: string[] = [];
  if (input.labels !== undefined && input.labels !== null) {
    if (!Array.isArray(input.labels) || input.labels.some((label) => typeof label !== 'string'))
      errors.push(fieldError('labels', 'format', 'labels is a list of label names.'));
    else labels = input.labels as string[];
  }
  const asking = bool('asking', input.asking, errors);
  const waitingForMe = bool('waiting_for_me', input.waiting_for_me, errors);
  const mine = bool('mine', input.mine, errors);
  const unclaimed = bool('unclaimed', input.unclaimed, errors);
  const ready = bool('ready', input.ready, errors);
  const archived = bool('archived', input.archived, errors) ?? false;
  if (input.text !== undefined && input.text !== null && typeof input.text !== 'string')
    errors.push(fieldError('text', 'format', 'text is a string.'));
  const sort = input.sort ?? (archived ? 'updated' : 'board');
  if (sort !== 'board' && sort !== 'updated') errors.push(fieldError('sort', 'format', 'sort is "board" or "updated".'));
  const limitRaw = input.limit ?? 50;
  if (typeof limitRaw !== 'number' || !Number.isInteger(limitRaw) || limitRaw < 1)
    errors.push(fieldError('limit', 'format', 'limit is a positive whole number.'));
  if (errors.length) throw validation(errors);
  const limit = Math.min(limitRaw as number, LIMITS.searchPageMax);
  const text = typeof input.text === 'string' ? input.text.trim().toLowerCase() : '';
  const numberQuery = /^#?\d+$/.test(text) ? Number(text.replace('#', '')) : null;
  const order = new Map(columns.map((column, index) => [column.id, index]));
  const principal = context.actor.principalId;

  const keyOf = (card: CardRow, isAsking: boolean): SortKey =>
    sort === 'updated'
      ? [card.updatedAt, card.number]
      : [isAsking ? -1 : (order.get(card.columnId) ?? 99), PRIO_ORDER[card.prio as CardPrio] ?? 1, card.position, card.number];

  const matched: { card: CardRow; key: SortKey }[] = [];
  for (const card of view.table('boardCards').by('boardId', board.id)) {
    if (Boolean(card.archivedAt) !== archived) continue;
    if (columnIds && !columnIds.has(card.columnId)) continue;
    if (input.prio && card.prio !== input.prio) continue;
    if (labels.length) {
      const own = Array.isArray(card.labels) ? (card.labels as string[]) : [];
      if (!labels.every((label) => own.includes(label))) continue;
    }
    const questions = card.archivedAt ? { asking: false, waitingFor: [] as string[] } : cardQuestionState(view, card.id);
    if (asking !== undefined && questions.asking !== asking) continue;
    if (waitingForMe !== undefined && questions.waitingFor.includes(principal) !== waitingForMe) continue;
    if (mine !== undefined || unclaimed !== undefined) {
      const lease = activeLease(view, card.id);
      const live = lease && leaseLive(context.runtime, lease, context.nowMs) ? lease : undefined;
      if (mine !== undefined && (live?.holderId === principal) !== mine) continue;
      if (unclaimed !== undefined && !live !== unclaimed) continue;
    }
    if (ready !== undefined && (unmetDependencies(view, card.id).length === 0) !== ready) continue;
    if (text) {
      if (numberQuery !== null) {
        if (card.number !== numberQuery && card.sourceNumber !== numberQuery) continue;
      } else {
        const haystack = [card.title, card.description, card.problem, card.goal, card.solution, card.reproSteps]
          .filter((value): value is string => typeof value === 'string')
          .join('\n')
          .toLowerCase();
        if (!haystack.includes(text)) continue;
      }
    }
    matched.push({ card, key: keyOf(card, questions.asking) });
  }
  const descending = sort === 'updated';
  matched.sort((a, b) => compare(a.key, b.key, descending));
  const filters = { ...input, cursor: undefined, limit: undefined, sort } as Record<string, unknown>;
  const hash = createHash('sha256')
    .update(canonicalCommand(JSON.parse(JSON.stringify(filters)) as Json))
    .digest('hex')
    .slice(0, 16);
  let start = 0;
  if (input.cursor !== undefined && input.cursor !== null) {
    let cursor: { h?: unknown; k?: unknown };
    try {
      cursor = JSON.parse(Buffer.from(String(input.cursor), 'base64url').toString('utf8')) as typeof cursor;
    } catch {
      throw new BoardError('cursor_invalid', 'The search cursor is not valid.');
    }
    if (cursor.h !== hash || !Array.isArray(cursor.k))
      throw new BoardError('cursor_invalid', 'The cursor belongs to other filters or another sort. Start the search again without a cursor.');
    const last = cursor.k as SortKey;
    start = matched.findIndex((entry) => compare(entry.key, last, descending) > 0);
    if (start < 0) start = matched.length;
  }
  const page = matched.slice(start, start + limit);
  const hasMore = start + limit < matched.length;
  const last = page[page.length - 1];
  return {
    cards: page.map((entry) => cardSummary(context, entry.card)),
    next_cursor: hasMore && last ? Buffer.from(JSON.stringify({ h: hash, k: last.key })).toString('base64url') : null,
    total: matched.length,
  };
}

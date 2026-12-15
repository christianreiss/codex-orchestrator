import type { CardAccess } from './permissions.js';
import type { BoardStateView, CardRow } from './model.js';

/** The facts the permission rules read about a card. */
export function cardAccess(view: BoardStateView, card: CardRow): CardAccess {
  const column = view.table('boardColumns').get(card.columnId);
  return {
    columnKey: column?.columnKey ?? '',
    columnKind: column?.kind ?? 'work',
    userWritable: column?.userWritable === 1,
    createdById: card.createdById,
    archivedAt: card.archivedAt,
  };
}

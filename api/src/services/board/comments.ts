/**
 * Free comments on a card. A comment is communication: it needs no lease and
 * does not change the card revision. Each comment has its own revision for
 * corrections, and the edit event keeps the previous text.
 */
import { randomUUID } from 'node:crypto';
import { and, asc, eq, gt, or } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { boardComments } from '../../db/schema.js';
import type { Row, StateRow } from '../../control-plane/state/catalog.js';
import { BoardError, fieldError, forbidden, notFound, validation } from './errors.js';
import { stageBoardEvent } from './feed.js';
import { stageInsert, stageUpdate, type BoardCommand, type BoardRow, type CardRow } from './model.js';
import { canComment } from './permissions.js';
import { cardAccess } from './access.js';
import { LIMITS } from './constants.js';

export type CommentRow = StateRow<'boardComments'>;

function body(raw: unknown, id?: string): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) throw validation([fieldError('body', 'required', 'A comment cannot be empty.')], undefined, id ? [id] : undefined);
  if (text.length > LIMITS.bodyMax)
    throw validation([fieldError('body', 'max', `A comment is at most ${LIMITS.bodyMax} characters.`)], undefined, id ? [id] : undefined);
  return text;
}

export function addComment(command: BoardCommand, board: BoardRow, card: CardRow, raw: unknown): CommentRow {
  if (!canComment(command.actor, cardAccess(command.ctx.draft, card)))
    throw forbidden(
      card.archivedAt
        ? 'The card is archived; it is read-only for you.'
        : 'Comments in this lane are for managers and agents. Answers to questions addressed to you are still possible.',
      [card.id],
    );
  const text = body(raw, card.id);
  const row = {
    id: randomUUID(),
    boardId: board.id,
    cardId: card.id,
    authorId: command.actor.principalId,
    body: text,
    revision: 1,
    channel: command.actor.channel,
    createdAt: command.now,
    editedAt: null,
  } satisfies Row<'boardComments'>;
  stageInsert(command.ctx, 'boardComments', row);
  stageBoardEvent(command, {
    projectId: board.projectId,
    type: 'comment.added',
    cardId: card.id,
    cardRevision: card.revision,
    entityType: 'comment',
    entityId: row.id,
    data: { comment_id: row.id, body: text },
  });
  return command.ctx.draft.get('boardComments', row.id)!;
}

/** Edits one's own comment. The previous text is a cold read, kept in the event. */
export async function editComment(
  command: BoardCommand,
  db: Pick<Database, 'select'>,
  board: BoardRow,
  commentId: unknown,
  raw: unknown,
  expectedRevision: unknown,
): Promise<CommentRow> {
  if (typeof commentId !== 'string') throw validation([fieldError('comment_id', 'required', 'Name the comment.')]);
  const comment = command.ctx.draft.get('boardComments', commentId);
  if (!comment || comment.boardId !== board.id) throw notFound('Comment', commentId);
  if (comment.authorId !== command.actor.principalId) throw forbidden('Only your own comments can be edited.', [commentId]);
  const card = command.ctx.draft.get('boardCards', comment.cardId);
  if (!card || !canComment(command.actor, cardAccess(command.ctx.draft, card)))
    throw forbidden('You may not write in this lane.', [commentId]);
  if (typeof expectedRevision !== 'number')
    throw validation([fieldError('expected_revision', 'required', `Send the comment's revision (currently ${comment.revision}).`)], undefined, [commentId]);
  if (expectedRevision !== comment.revision)
    throw new BoardError('version_conflict', 'The comment changed since it was read. Read it again.', {
      ids: [commentId],
      details: { current_revision: comment.revision, expected_revision: expectedRevision },
    });
  const text = body(raw, commentId);
  const [previous] = await db.select({ body: boardComments.body }).from(boardComments).where(eq(boardComments.id, commentId)).limit(1);
  const updated = stageUpdate(command.ctx, 'boardComments', commentId, {
    body: text,
    revision: comment.revision + 1,
    editedAt: command.now,
  }) as CommentRow;
  stageBoardEvent(command, {
    projectId: board.projectId,
    type: 'comment.edited',
    cardId: card.id,
    cardRevision: card.revision,
    entityType: 'comment',
    entityId: commentId,
    data: { comment_id: commentId, revision: updated.revision, previous_body: previous?.body ?? null, body: text },
  });
  return updated;
}

export function commentView(row: CommentRow, bodyText?: string) {
  return {
    id: row.id,
    card_id: row.cardId,
    author_id: row.authorId,
    channel: row.channel,
    revision: row.revision,
    created_at: row.createdAt,
    edited_at: row.editedAt,
    ...(bodyText !== undefined ? { body: bodyText } : { body_preview: row.bodyPreview, body_length: row.bodyLength }),
  };
}

/** A page of a card's comments with their full text, oldest first. */
export async function listComments(
  db: Pick<Database, 'select'>,
  card: CardRow,
  input: { cursor?: unknown; limit?: unknown },
): Promise<{ comments: ReturnType<typeof commentView>[]; next_cursor: string | null }> {
  const limit = Math.min(Math.max(Math.floor(typeof input.limit === 'number' ? input.limit : 100), 1), LIMITS.commentsPageMax);
  const conditions = [eq(boardComments.cardId, card.id)];
  if (input.cursor !== undefined && input.cursor !== null) {
    let parsed: [string, string];
    try {
      parsed = JSON.parse(Buffer.from(String(input.cursor), 'base64url').toString('utf8')) as [string, string];
      if (!Array.isArray(parsed) || typeof parsed[0] !== 'string' || typeof parsed[1] !== 'string') throw new Error();
    } catch {
      throw new BoardError('cursor_invalid', 'The comments cursor is not valid.');
    }
    conditions.push(
      or(gt(boardComments.createdAt, parsed[0]), and(eq(boardComments.createdAt, parsed[0]), gt(boardComments.id, parsed[1])))!,
    );
  }
  const rows = await db
    .select()
    .from(boardComments)
    .where(and(...conditions))
    .orderBy(asc(boardComments.createdAt), asc(boardComments.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    comments: page.map((row) =>
      commentView({ ...row, bodyPreview: row.body.slice(0, 280), bodyLength: row.body.length } as unknown as CommentRow, row.body),
    ),
    next_cursor: rows.length > limit && last ? Buffer.from(JSON.stringify([last.createdAt, last.id])).toString('base64url') : null,
  };
}

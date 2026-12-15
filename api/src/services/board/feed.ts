/**
 * Board events and the change feed.
 *
 * A board event is a `coord_project_events` row (`event_type` board), staged in
 * the same owner command as the change it records, so a refused or dry-run
 * change leaves none. The per-project `seq` is allocated inside that command and
 * the owner serializes commands, so `seq` is gap-free in commit order: a cursor
 * on it loses nothing. `project_changes` keeps seeing board activity.
 *
 * Cursors are opaque: base64url of {v:1, p:<project id>, s:<seq>, e:<feed epoch>}.
 * The epoch (versions key `board_feed_epoch`, written once by migration 0200)
 * names the data set, so a cursor from another database is refused as expired.
 * Project events are never pruned, so there is no retention bound.
 *
 * The 1.0 board wrote its card events as `event_type` card; they are mapped to
 * the new names on read.
 */
import { and, asc, desc, eq, gt, lt, or } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { coordProjectEvents } from '../../db/schema.js';
import type { OwnerMutationContext } from '../../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { stageProjectEvent } from '../../control-plane/state/projects.js';
import { BoardError } from './errors.js';
import { LIMITS } from './constants.js';
import type { BoardCommand, CardRow, ProjectRow } from './model.js';
import { legacyHostId, legacyHostPrincipal } from './principal.js';

export const FEED_EPOCH_SETTING = 'board_feed_epoch';

export interface PlannedBoardEvent {
  type: string;
  card_id: string | null;
  card_revision: number | null;
  entity_type: string | null;
  entity_id: string | null;
  data: Record<string, unknown>;
}

const planned = new WeakMap<OwnerMutationContext, PlannedBoardEvent[]>();

/** A staged event with its project and seq: what the transports publish once the command committed. */
export interface StagedBoardEvent {
  projectId: number;
  seq: number;
  type: string;
  cardId: string | null;
  entityType: string | null;
  entityId: string | null;
  data: Record<string, unknown>;
}
const staged = new WeakMap<OwnerMutationContext, StagedBoardEvent[]>();

/** The board events a command staged so far, with project and seq. */
export function stagedBoardEvents(ctx: OwnerMutationContext): StagedBoardEvent[] {
  return [...(staged.get(ctx) ?? [])];
}

/** The board events a command staged so far (a dry-run's preview). */
export function plannedEvents(ctx: OwnerMutationContext): PlannedBoardEvent[] {
  return [...(planned.get(ctx) ?? [])];
}

export interface BoardEventInput {
  projectId: number;
  type: string;
  cardId?: string | null;
  cardRevision?: number | null;
  entityType?: string | null;
  entityId?: string | null;
  data?: Record<string, unknown>;
}

/** Stages one board event in the running command and returns its seq. */
export function stageBoardEvent(command: BoardCommand, input: BoardEventInput): number {
  const cardId = input.cardId ?? null;
  const entityType = input.entityType ?? (cardId ? 'card' : null);
  const entityId = input.entityId ?? cardId;
  const data = { ...(input.data ?? {}), channel: command.actor.channel };
  const event = stageProjectEvent(
    command.ctx,
    input.projectId,
    'board',
    input.type,
    entityType,
    entityId,
    data,
    command.actor.binding?.hostId ?? legacyHostId(command.actor.principalId),
    { actorId: command.actor.principalId, cardId, cardRevision: input.cardRevision ?? null },
  );
  const list = planned.get(command.ctx) ?? [];
  list.push({
    type: input.type,
    card_id: cardId,
    card_revision: input.cardRevision ?? null,
    entity_type: entityType,
    entity_id: entityId,
    data,
  });
  planned.set(command.ctx, list);
  const all = staged.get(command.ctx) ?? [];
  all.push({ projectId: input.projectId, seq: event.seq, type: input.type, cardId, entityType, entityId, data });
  staged.set(command.ctx, all);
  return event.seq;
}

// ── cursor ───────────────────────────────────────────────────────────────────

const RESYNC = {
  steps: [
    'Call board_changes_since without a cursor and keep the next_cursor it returns.',
    'Read the cards completely with board_cards_search (and board_cards_get where needed).',
    'Then catch up with board_changes_since from the kept cursor; recognise duplicates by event id.',
  ],
};

export function feedEpoch(snapshot: OwnerStateSnapshot): string {
  return snapshot.setting(FEED_EPOCH_SETTING) ?? 'unset';
}

export function encodeCursor(projectId: number, seq: number, epoch: string): string {
  return Buffer.from(JSON.stringify({ v: 1, p: projectId, s: seq, e: epoch })).toString('base64url');
}

/** The seq a cursor stands for, after checking it belongs to this project and data set. */
export function decodeCursor(cursor: string, projectId: number, epoch: string, head: number): number {
  let parsed: { v?: unknown; p?: unknown; s?: unknown; e?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as typeof parsed;
  } catch {
    throw new BoardError('cursor_invalid', 'The cursor is not valid.', { details: { resync: RESYNC } });
  }
  if (
    !parsed ||
    parsed.v !== 1 ||
    typeof parsed.s !== 'number' ||
    !Number.isSafeInteger(parsed.s) ||
    parsed.s < 0 ||
    typeof parsed.e !== 'string' ||
    typeof parsed.p !== 'number'
  )
    throw new BoardError('cursor_invalid', 'The cursor is not valid.', { details: { resync: RESYNC } });
  if (parsed.p !== projectId)
    throw new BoardError('cursor_invalid', 'The cursor belongs to another project.', { details: { resync: RESYNC } });
  if (parsed.e !== epoch)
    throw new BoardError('cursor_expired', 'The cursor belongs to another data set. Synchronise again.', {
      details: { resync: RESYNC },
    });
  if (parsed.s > head)
    throw new BoardError(
      'cursor_expired',
      'The cursor is ahead of the stored events (for example after a restore). Synchronise again.',
      { details: { resync: RESYNC } },
    );
  return parsed.s;
}

// ── reading ──────────────────────────────────────────────────────────────────

/** 1.0 card actions and their names in the feed. */
export const LEGACY_CARD_ACTIONS: Readonly<Record<string, string>> = {
  create: 'card.created',
  move: 'card.moved',
  claim: 'claim.acquired',
  // The same session claiming again, and a retried claim clearing its uncertainty:
  // both recorded the claim anew.
  claim_renew: 'claim.acquired',
  claim_recovered: 'claim.acquired',
  claim_expired: 'claim.expired',
  release: 'claim.released',
  reclaim: 'claim.released',
  // An operator took the claim back from the console.
  force_release: 'claim.taken_over',
  update: 'card.updated',
  archive: 'card.archived',
  // The 1.0 console's delete archived the card.
  delete: 'card.archived',
};

export interface FeedEvent {
  id: number;
  seq: number;
  type: string;
  card_id: string | null;
  card_number: number | null;
  card_revision: number | null;
  actor_id: string | null;
  channel: string | null;
  created_at: string;
  data: Record<string, unknown>;
}

type EventRow = typeof coordProjectEvents.$inferSelect;

function mapEvent(snapshot: OwnerStateSnapshot, row: EventRow): FeedEvent {
  const board = row.eventType === 'board';
  const data =
    row.payloadJson && typeof row.payloadJson === 'object' && !Array.isArray(row.payloadJson)
      ? (row.payloadJson as Record<string, unknown>)
      : typeof row.payloadJson === 'string'
        ? (JSON.parse(row.payloadJson) as Record<string, unknown>)
        : {};
  const cardId = row.cardId ?? (row.entityType === 'card' ? row.entityId : null);
  return {
    id: Number(row.id),
    seq: Number(row.seq),
    type: board ? row.action : (LEGACY_CARD_ACTIONS[row.action] ?? `card.${row.action}`),
    card_id: cardId,
    card_number: cardId ? (snapshot.table('boardCards').get(cardId)?.number ?? null) : null,
    card_revision: row.cardRevision ?? null,
    actor_id: row.actorId ?? (board ? null : legacyHostPrincipal(row.sourceHostId)),
    channel: typeof data.channel === 'string' ? data.channel : board ? null : 'legacy',
    created_at: row.createdAt,
    data: board || !(row.action in LEGACY_CARD_ACTIONS) ? data : { ...data, legacy_action: row.action },
  };
}

const boardEvents = () =>
  or(eq(coordProjectEvents.eventType, 'board'), and(eq(coordProjectEvents.eventType, 'card'), eq(coordProjectEvents.entityType, 'card')));

export interface ChangesSinceInput {
  cursor?: string | null;
  fromBeginning?: boolean;
  cardId?: string | null;
  limit?: number;
}

/**
 * Board events after the cursor, ascending. Without a cursor: no events, but a
 * `next_cursor` at the head (step one of a gap-free initial sync); with
 * `fromBeginning` from the first event.
 */
export async function changesSince(
  db: Pick<Database, 'select'>,
  snapshot: OwnerStateSnapshot,
  project: ProjectRow,
  input: ChangesSinceInput,
): Promise<{ events: FeedEvent[]; next_cursor: string; head_cursor: string; has_more: boolean }> {
  const epoch = feedEpoch(snapshot);
  const head = project.latestEventSeq;
  const headCursor = encodeCursor(project.id, head, epoch);
  const limit = Math.min(Math.max(Math.floor(input.limit ?? 100), 1), LIMITS.feedPageMax);
  let after: number;
  if (input.cursor) after = decodeCursor(input.cursor, project.id, epoch, head);
  else if (input.fromBeginning) after = 0;
  else return { events: [], next_cursor: headCursor, head_cursor: headCursor, has_more: false };
  const conditions = [eq(coordProjectEvents.projectId, project.id), gt(coordProjectEvents.seq, after), boardEvents()];
  if (input.cardId) conditions.push(eq(coordProjectEvents.cardId, input.cardId));
  const rows = await db
    .select()
    .from(coordProjectEvents)
    .where(and(...conditions))
    .orderBy(asc(coordProjectEvents.seq))
    .limit(limit + 1);
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page.length ? Number(page[page.length - 1]!.seq) : after;
  // A full page continues from its last event; otherwise nothing board-related lies
  // between it and the head this read started from.
  const next = hasMore ? last : Math.max(last, head);
  return {
    events: page.map((row) => mapEvent(snapshot, row)),
    next_cursor: encodeCursor(project.id, next, epoch),
    head_cursor: headCursor,
    has_more: hasMore,
  };
}

/** A card's history, newest first, including the 1.0 board's events for it. */
export async function cardHistory(
  db: Pick<Database, 'select'>,
  snapshot: OwnerStateSnapshot,
  card: CardRow,
  input: { cursor?: string | null; limit?: number },
): Promise<{ events: FeedEvent[]; next_cursor: string | null }> {
  const limit = Math.min(Math.max(Math.floor(input.limit ?? 50), 1), LIMITS.historyPageMax);
  const conditions = [eq(coordProjectEvents.projectId, card.projectId), eq(coordProjectEvents.cardId, card.id)];
  if (input.cursor) {
    const before = Number(Buffer.from(input.cursor, 'base64url').toString('utf8'));
    if (!Number.isSafeInteger(before) || before < 1)
      throw new BoardError('cursor_invalid', 'The history cursor is not valid.');
    conditions.push(lt(coordProjectEvents.id, before));
  }
  const rows = await db
    .select()
    .from(coordProjectEvents)
    .where(and(...conditions))
    .orderBy(desc(coordProjectEvents.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  return {
    events: page.map((row) => mapEvent(snapshot, row)),
    next_cursor:
      rows.length > limit ? Buffer.from(String(page[page.length - 1]!.id)).toString('base64url') : null,
  };
}

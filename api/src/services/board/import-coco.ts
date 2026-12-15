/**
 * Import of the 1.0 project boards (`coco_v1`, design §3.4 and §7).
 *
 * The 1.0 board lives in `coord_project_boards`, `_board_columns`, `_cards`
 * and `_card_deps`; all four are owned, so the import reads them from the
 * command's draft and needs no SQL. One import is one owner command per
 * project: every board of the project, its lanes, cards, dependencies and live
 * claims, and at most one `board.imported` event with the counts (0026's reason
 * against flooding `project_changes` with a row per card).
 *
 * Kept from the old rows: the board, lane, card and dependency ids, and the
 * card numbers. `coord_project_changelog.card_id`, todo ids (= card numbers),
 * deep links and the 1.0 card events (`coord_project_events`, whose `card_id`
 * migration 0201 backfilled) therefore keep resolving.
 *
 * Repeatable and free of duplicates. Each imported row names its source
 * (`source_kind` `coco_v1`, `source_id` the old id). Per old card:
 *   - missing on the new board: created;
 *   - present, not changed here (`revision = imported_revision`) but changed in
 *     the old table (`imported_hash` differs): the old fields flow in, and
 *     `imported_hash` and `imported_revision` advance in the same write;
 *   - changed on both sides: a `locally_modified` conflict, nothing written;
 *   - changed only here, or on neither side: unchanged.
 * The hash covers the content and the card's dependencies, never the claim
 * columns or `updated_at`, which the 1.0 board rewrote on every claim.
 *
 * A live 1.0 claim becomes a lease (generation 1) only on a card that never had
 * one, bound to the claim's native instance. Its holder is the agent address of
 * the claiming session, else `legacy:host:<id>:<username>`. A claim whose holder
 * is not attached now (or was already uncertain) is stamped disconnected and
 * lapses one grace period (`disconnect_grace_seconds`, default 1 h) after the
 * import; an attached holder keeps it while it stays attached.
 *
 * Every unique key is checked here, against the draft, so a preview (dry-run)
 * reports what the real import would refuse: a board slug already taken, a
 * card number in use (the card is renumbered), a card id that exists without
 * a source link, a card whose old lane has no counterpart.
 *
 * The old tables are never written.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Row } from '../../control-plane/state/catalog.js';
import { ownerPresence } from '../../control-plane/presence.js';
import { mutateOwnerState, type OwnerRuntime } from '../../control-plane/state/runtime.js';
import { ownerDryRun } from '../../control-plane/state/dry-run.js';
import { adminAudit } from '../../control-plane/state/admin.js';
import { boardWrite } from './contract.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { normalizeProjectBoardRole } from '../project-board-roles.js';
import { POSITION_STEP, type CardPrio, type ColumnKind } from './constants.js';
import { BoardError, forbidden, notFound, toBoardErrorBody } from './errors.js';
import { ImportProgress, type ImportProgressSink } from './import-progress.js';
import { stageBoardEvent } from './feed.js';
import { leasePolicy, activeLease } from './leases.js';
import { boardCommand, stageInsert, stageUpdate, type BoardCommand, type BoardRow, type BoardStateView, type CardRow, type ProjectRow } from './model.js';
import { canAdministerBoard } from './permissions.js';
import { agentPrincipal, legacyHostPrincipal, SYSTEM_ACTOR, type BoardActor } from './principal.js';
import { BOARD_TEMPLATES } from './templates/free.js';
import { stageDelete } from '../../control-plane/state/rows.js';

export const COCO_SOURCE = 'coco_v1';

type OldBoard = Readonly<Row<'coordProjectBoards'>>;
type OldColumn = Readonly<Row<'coordProjectBoardColumns'>>;
type OldCard = Readonly<Row<'coordProjectCards'>>;

/** The system as the importer: attribution `system`, channel `import`. */
export const IMPORT_ACTOR: BoardActor = Object.freeze({ ...SYSTEM_ACTOR, channel: 'import' as const });

export type ImportConflictReason =
  | 'locally_modified'
  | 'id_taken'
  | 'column_missing'
  | 'board_slug_taken';

export interface ImportConflict {
  reason: ImportConflictReason;
  card_id: string | null;
  number: number | null;
  board_id: string;
  message: string;
}

export interface ImportedLease {
  card_id: string;
  number: number;
  lease_id: string;
  holder_id: string;
  connected: boolean;
  /** When the lease lapses unless its holder reattaches; null while the holder is attached. */
  lapses_at: string | null;
}

export interface CocoImportReport {
  kind: typeof COCO_SOURCE;
  project: { id: number; slug: string };
  at: string;
  boards: { old_board_id: string; board_id: string | null; slug: string; created: boolean; preset: string | null }[];
  counts: {
    boards_created: number;
    columns_created: number;
    cards_created: number;
    cards_updated: number;
    cards_unchanged: number;
    conflicts: number;
    renumbered: number;
    deps_created: number;
    deps_removed: number;
    leases_created: number;
  };
  /** Old lanes whose new counterpart differs; the import never changes a lane it did not create. */
  columns_differ: { column_id: string; key: string; fields: string[] }[];
  conflicts: ImportConflict[];
  /** Cards whose number was taken on the new board. Their old todo id no longer resolves. */
  renumbered: { card_id: string; old_number: number; new_number: number }[];
  /** Cards imported earlier whose old row is gone; nothing is removed. */
  missing_in_source: { card_id: string; number: number }[];
  dependencies_skipped: { card_id: string; depends_on_card_id: string; reason: string }[];
  leases: ImportedLease[];
  /** The 1.0 integer priority of every card created or updated with a nonzero one; it set the lane order. */
  priorities: { card_id: string; number: number; priority: number }[];
  /** The import before this one, if any: changes made on the new board since then stay there. */
  previous_import_at: string | null;
  /** True when this run changed board data (the `board.imported` event was written). */
  changed: boolean;
}

// ── old-row helpers ──────────────────────────────────────────────────────────

/**
 * Every imported card is `normal`. The 1.0 integer priority only ordered a
 * lane (production mixes a 1-3 and a 10-100 scale), while `urgent` is a call
 * to action here, so the integer becomes the card's position in its lane and
 * is kept in the import event and report.
 */
export const IMPORTED_PRIO: CardPrio = 'normal';

export function columnKind(column: Pick<OldColumn, 'isIntake' | 'isTerminal' | 'isBlocked'>): ColumnKind {
  if (column.isIntake) return 'intake';
  if (column.isTerminal) return 'terminal';
  if (column.isBlocked) return 'blocked';
  return 'work';
}

/** `software` or `migration` when the lane keys are exactly a preset's, else null. */
export function guessPreset(keys: readonly string[]): string | null {
  for (const [name, lanes] of Object.entries(BOARD_TEMPLATES))
    if (lanes.length === keys.length && lanes.every((lane, index) => lane.key === keys[index])) return name;
  return null;
}

function stringList(value: unknown): string[] {
  const parsed = typeof value === 'string' ? safeParse(value) : value;
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function rolesOf(value: unknown): string[] | null {
  if (value === null || value === undefined) return null;
  return stringList(value);
}

/** The content fingerprint of an old card: what an import copies, nothing the claims touch. */
export function oldCardHash(card: OldCard, dependsOn: readonly string[]): string {
  const canonical = JSON.stringify([
    card.columnId,
    card.title,
    card.detail,
    stringList(card.labels),
    card.priority,
    card.blockedReason ?? null,
    card.dueAt ?? null,
    card.archivedAt ?? null,
    [...dependsOn].sort(),
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

/** The 1.0 lane order: higher priority first, then the earlier arrival. */
const oldOrder = (a: OldCard, b: OldCard) =>
  b.priority - a.priority || a.enteredColumnAt.localeCompare(b.enteredColumnAt) || a.cardNumber - b.cardNumber;

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// ── planning ─────────────────────────────────────────────────────────────────

/** Old boards of a project that no new board names as its source yet. */
export function unimportedBoards(view: BoardStateView, projectId: number): OldBoard[] {
  return view
    .table('coordProjectBoards')
    .by('projectId', projectId)
    .filter((old) => !sourceBoard(view, old.id));
}

function sourceBoard(view: BoardStateView, oldId: string): BoardRow | undefined {
  return view
    .table('boardBoards')
    .by('sourceId', oldId)
    .find((row) => row.sourceKind === COCO_SOURCE);
}

/** Projects with a 1.0 board that has not been imported: the boot import's work list. */
export function pendingCocoImports(snapshot: OwnerStateSnapshot): ProjectRow[] {
  const ids = new Set<number>();
  for (const old of snapshot.table('coordProjectBoards').all()) if (!sourceBoard(snapshot, old.id)) ids.add(old.projectId);
  return [...ids]
    .sort((a, b) => a - b)
    .map((id) => snapshot.table('coordProjects').get(id))
    .filter((project): project is ProjectRow => Boolean(project));
}

interface Holder {
  id: string;
}

/** The agent address of the claiming session, else the claim's address, else the legacy host principal. */
function claimHolder(view: BoardStateView, card: OldCard): Holder {
  const session = card.claimSessionId ? view.table('agentSessions').get(card.claimSessionId) : undefined;
  for (const addressId of [session?.agentBusAddressId, card.claimedAgentBusAddressId])
    if (addressId && view.table('agentBusAddresses').get(addressId)) return { id: agentPrincipal(addressId) };
  return { id: legacyHostPrincipal(card.claimedByHostId ?? null, card.claimedByUsername ?? null) };
}

function claimAttached(runtime: OwnerRuntime, card: OldCard): boolean {
  if (!card.claimSessionId || card.claimBindingGeneration === null || !card.claimNativeInstanceId) return false;
  return ownerPresence(runtime)
    .session(card.claimSessionId, card.claimBindingGeneration, 'session')
    .some((attachment) => attachment.scope.native_instance_id === card.claimNativeInstanceId);
}

/**
 * Imports every 1.0 board of a project into the running command. All checks
 * read the draft, so a dry-run of this function reports exactly what the real
 * import would do. Returns the report; the caller records it.
 */
export function stageCocoImport(command: BoardCommand, project: ProjectRow): CocoImportReport {
  if (!canAdministerBoard(command.actor)) throw forbidden('Importing the previous board is for project managers.');
  const view = command.ctx.draft;
  const oldBoards = [...view.table('coordProjectBoards').by('projectId', project.id)].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
  if (!oldBoards.length)
    throw new BoardError('precondition_failed', `Project ${project.slug} has no board from the previous release to import.`);
  const previous = view
    .table('boardImports')
    .by('projectId', project.id)
    .filter((row) => row.status === 'executed' && row.kind === COCO_SOURCE)
    .map((row) => row.executedAt ?? row.createdAt)
    .sort()
    .pop();
  const report: CocoImportReport = {
    kind: COCO_SOURCE,
    project: { id: project.id, slug: project.slug },
    at: command.now,
    boards: [],
    counts: {
      boards_created: 0,
      columns_created: 0,
      cards_created: 0,
      cards_updated: 0,
      cards_unchanged: 0,
      conflicts: 0,
      renumbered: 0,
      deps_created: 0,
      deps_removed: 0,
      leases_created: 0,
    },
    columns_differ: [],
    conflicts: [],
    renumbered: [],
    missing_in_source: [],
    dependencies_skipped: [],
    leases: [],
    priorities: [],
    previous_import_at: previous ?? null,
    changed: false,
  };
  const oldDeps = view.table('coordProjectCardDeps').by('projectId', project.id);
  const depsOf = new Map<string, string[]>();
  for (const dep of oldDeps) depsOf.set(dep.cardId, [...(depsOf.get(dep.cardId) ?? []), dep.dependsOnCardId]);
  /** New card id → old card, for the cards whose dependencies follow the old side in this run. */
  const syncDeps = new Map<string, { board: BoardRow; old: OldCard }>();

  for (const oldBoard of oldBoards) {
    const board = importBoard(command, project, oldBoard, report);
    if (!board) continue;
    const columnMap = importColumns(command, project, board, oldBoard, report);
    const oldCards = [...view.table('coordProjectCards').by('boardId', oldBoard.id)];
    const byColumn = new Map<string, OldCard[]>();
    for (const card of oldCards) byColumn.set(card.columnId, [...(byColumn.get(card.columnId) ?? []), card]);
    for (const lane of byColumn.values()) lane.sort(oldOrder);
    const fresh = report.boards.some((entry) => entry.board_id === board.id && entry.created);
    const seen = new Set<string>();
    // A renumbered card gets a number above everything the old board handed out,
    // so it cannot take the number of a later old card in the same run.
    const floor = Math.max(oldBoard.nextCardNumber, ...oldCards.map((card) => card.cardNumber + 1));
    for (const old of [...oldCards].sort((a, b) => a.cardNumber - b.cardNumber)) {
      seen.add(old.id);
      const outcome = importCard(command, project, board, old, { columns: columnMap, lane: byColumn.get(old.columnId) ?? [old], fresh, floor }, depsOf.get(old.id) ?? [], report);
      if (outcome === 'created' || outcome === 'updated') syncDeps.set(old.id, { board, old });
      if ((outcome === 'created' || outcome === 'updated') && old.priority !== 0)
        report.priorities.push({ card_id: old.id, number: old.cardNumber, priority: old.priority });
      importClaim(command, board, old, report);
    }
    for (const card of view.table('boardCards').by('boardId', board.id))
      if (card.sourceKind === COCO_SOURCE && card.sourceId && !seen.has(card.sourceId))
        report.missing_in_source.push({ card_id: card.id, number: card.number });
    allocateNumbers(command, board, oldBoard);
  }

  for (const [cardId, { board, old }] of syncDeps) syncDependencies(command, project, board, cardId, depsOf.get(old.id) ?? [], report);

  report.counts.conflicts = report.conflicts.length;
  report.counts.renumbered = report.renumbered.length;
  report.counts.leases_created = report.leases.length;
  const c = report.counts;
  report.changed =
    c.boards_created + c.columns_created + c.cards_created + c.cards_updated + c.deps_created + c.deps_removed + c.leases_created > 0;
  if (report.changed)
    stageBoardEvent(command, {
      projectId: project.id,
      type: 'board.imported',
      entityType: 'board',
      entityId: report.boards.find((b) => b.board_id)?.board_id ?? null,
      data: {
        source: COCO_SOURCE,
        boards: report.boards,
        counts: report.counts,
        renumbered: report.renumbered,
        conflicts: report.conflicts.map(({ reason, card_id, number }) => ({ reason, card_id, number })),
        leases: report.leases.map(({ card_id, holder_id, lapses_at }) => ({ card_id, holder_id, lapses_at })),
        // The 1.0 integer priorities; the new cards are all normal and ordered by them instead.
        priorities: report.priorities,
      },
    });
  return report;
}

function importBoard(command: BoardCommand, project: ProjectRow, old: OldBoard, report: CocoImportReport): BoardRow | null {
  const view = command.ctx.draft;
  const existing = sourceBoard(view, old.id);
  if (existing) {
    report.boards.push({ old_board_id: old.id, board_id: existing.id, slug: existing.slug, created: false, preset: existing.preset });
    return existing;
  }
  const taken = view.table('boardBoards').by('projectId', project.id).find((row) => row.slug === old.slug);
  if (taken) {
    report.boards.push({ old_board_id: old.id, board_id: null, slug: old.slug, created: false, preset: null });
    report.conflicts.push({
      reason: 'board_slug_taken',
      card_id: null,
      number: null,
      board_id: taken.id,
      message: `The project already has a board "${old.slug}" that was not imported; rename or archive it, then import again.`,
    });
    return null;
  }
  const keys = [...view.table('coordProjectBoardColumns').by('boardId', old.id)]
    .sort((a, b) => a.position - b.position)
    .map((column) => column.columnKey);
  const preset = guessPreset(keys);
  const id = view.table('boardBoards').get(old.id) ? randomUUID() : old.id;
  stageInsert(command.ctx, 'boardBoards', {
    id,
    projectId: project.id,
    slug: old.slug,
    title: old.title,
    template: 'free',
    preset,
    nextCardNumber: old.nextCardNumber,
    leaseTtlSeconds: null,
    disconnectGraceSeconds: null,
    revision: 1,
    sourceKind: COCO_SOURCE,
    sourceId: old.id,
    archivedAt: old.archivedAt ?? null,
    createdAt: old.createdAt,
    updatedAt: command.now,
  });
  report.counts.boards_created++;
  report.boards.push({ old_board_id: old.id, board_id: id, slug: old.slug, created: true, preset });
  return view.get('boardBoards', id)!;
}

/** Old lane id → new lane id. Lanes are matched by id, then by key; missing ones are created with the old id. */
function importColumns(command: BoardCommand, project: ProjectRow, board: BoardRow, oldBoard: OldBoard, report: CocoImportReport) {
  const view = command.ctx.draft;
  const oldColumns = [...view.table('coordProjectBoardColumns').by('boardId', oldBoard.id)].sort((a, b) => a.position - b.position);
  const map = new Map<string, string>();
  const created: OldColumn[] = [];
  for (const old of oldColumns) {
    const byId = view.table('boardColumns').get(old.id);
    const match =
      byId && byId.boardId === board.id ? byId : view.table('boardColumns').by('boardId', board.id).find((row) => row.columnKey === old.columnKey);
    if (match) {
      map.set(old.id, match.id);
      continue;
    }
    map.set(old.id, byId ? randomUUID() : old.id);
    created.push(old);
  }
  for (const old of oldColumns) {
    const id = map.get(old.id)!;
    const next = old.defaultNextColumnId ? (map.get(old.defaultNextColumnId) ?? null) : null;
    if (created.includes(old)) {
      stageInsert(command.ctx, 'boardColumns', {
        id,
        boardId: board.id,
        projectId: project.id,
        columnKey: old.columnKey,
        title: old.title,
        meaning: null,
        position: old.position,
        kind: columnKind(old),
        wipLimit: old.wipLimit ?? null,
        allowedRoles: rolesOf(old.allowedRoles),
        defaultNextColumnId: next,
        color: null,
        userWritable: 0,
        templateLocked: 0,
        createdAt: old.createdAt,
        updatedAt: command.now,
      });
      report.counts.columns_created++;
      continue;
    }
    const current = view.get('boardColumns', id)!;
    const fields: string[] = [];
    if (current.title !== old.title) fields.push('title');
    if (current.position !== old.position) fields.push('position');
    if ((current.wipLimit ?? null) !== (old.wipLimit ?? null)) fields.push('wip_limit');
    if (!sameJson(current.allowedRoles, rolesOf(old.allowedRoles))) fields.push('allowed_roles');
    if ((current.defaultNextColumnId ?? null) !== next) fields.push('default_next_column_id');
    if (current.kind !== columnKind(old)) fields.push('kind');
    if (fields.length) report.columns_differ.push({ column_id: id, key: old.columnKey, fields });
  }
  return map;
}

type CardOutcome = 'created' | 'updated' | 'unchanged' | 'conflict';

function importCard(
  command: BoardCommand,
  project: ProjectRow,
  board: BoardRow,
  old: OldCard,
  place: { columns: Map<string, string>; lane: readonly OldCard[]; fresh: boolean; floor: number },
  dependsOn: readonly string[],
  report: CocoImportReport,
): CardOutcome {
  const { columns } = place;
  const view = command.ctx.draft;
  const hash = oldCardHash(old, dependsOn);
  const linked = view
    .table('boardCards')
    .by('sourceId', old.id)
    .find((row) => row.sourceKind === COCO_SOURCE);
  const conflict = (reason: ImportConflictReason, message: string, number = old.cardNumber): CardOutcome => {
    report.conflicts.push({ reason, card_id: old.id, number, board_id: board.id, message });
    return 'conflict';
  };
  if (!linked && view.get('boardCards', old.id))
    return conflict('id_taken', `Card ${old.id} already exists on the new board without a link to the previous board; it was left alone.`);
  const columnId = columns.get(old.columnId);
  if (!columnId)
    return conflict('column_missing', `The lane of card #${old.cardNumber} on the previous board has no counterpart on the new board.`);
  const labels = stringList(old.labels);
  const archived = old.archivedAt ?? null;
  const fields = {
    title: old.title,
    description: old.detail === '' ? null : old.detail,
    labels,
    prio: IMPORTED_PRIO,
    blockedReason: old.blockedReason ?? null,
    dueAt: old.dueAt ?? null,
  };
  if (!linked) {
    const number = freeNumber(command, board, old.cardNumber, place.floor);
    if (number !== old.cardNumber) report.renumbered.push({ card_id: old.id, old_number: old.cardNumber, new_number: number });
    stageInsert(command.ctx, 'boardCards', {
      id: old.id,
      projectId: project.id,
      boardId: board.id,
      number,
      columnId,
      position: lanePosition(view, board, columnId, place.lane, old, place.fresh),
      cardType: null,
      ...fields,
      problem: null,
      goal: null,
      solution: null,
      solutionCycle: null,
      reproSteps: null,
      acceptanceCriteria: null,
      affectedVersion: null,
      fixedIn: null,
      refs: [],
      area: null,
      manualAffected: 'unknown',
      manualTopics: [],
      manualNote: null,
      revision: 1,
      cycle: 1,
      leaseGeneration: 0,
      createdById: old.createdByHostId ? legacyHostPrincipal(old.createdByHostId) : null,
      updatedById: null,
      createdAt: old.createdAt,
      updatedAt: old.updatedAt,
      enteredColumnAt: old.enteredColumnAt,
      archivedAt: archived,
      archivedById: null,
      archiveKind: archived ? 'legacy' : null,
      archiveReason: null,
      archivedFromColumnId: archived ? columnId : null,
      sourceKind: COCO_SOURCE,
      sourceId: old.id,
      sourceNumber: old.cardNumber,
      importedRevision: 1,
      importedHash: hash,
    });
    report.counts.cards_created++;
    return 'created';
  }
  if (linked.importedHash === hash) {
    report.counts.cards_unchanged++;
    return 'unchanged';
  }
  if (linked.revision !== linked.importedRevision)
    return conflict(
      'locally_modified',
      `Card #${linked.number} changed on both boards since the last import; compare them and carry the change over by hand.`,
      linked.number,
    );
  const moved = linked.columnId !== columnId;
  const patch: Partial<Row<'boardCards'>> = {
    ...fields,
    // Not changed on this side (a reorder here raises the revision and makes it a conflict),
    // so the old lane order decides its place again.
    position: lanePosition(view, board, columnId, place.lane, old, false),
    revision: linked.revision + 1,
    importedRevision: linked.revision + 1,
    importedHash: hash,
    updatedAt: command.now,
    updatedById: command.actor.principalId,
  };
  if (moved) {
    patch.columnId = columnId;
    patch.enteredColumnAt = old.enteredColumnAt;
  }
  if (Boolean(archived) !== Boolean(linked.archivedAt)) {
    patch.archivedAt = archived;
    patch.archiveKind = archived ? 'legacy' : null;
    patch.archivedById = archived ? command.actor.principalId : null;
    patch.archivedFromColumnId = archived ? columnId : null;
    patch.archiveReason = null;
  }
  const changes = Object.keys(patch).filter(
    (key) => !['revision', 'importedRevision', 'importedHash', 'updatedAt', 'updatedById'].includes(key) && !sameJson(linked[key as keyof CardRow], patch[key as keyof typeof patch]),
  );
  stageUpdate(command.ctx, 'boardCards', linked.id, patch);
  stageBoardEvent(command, {
    projectId: project.id,
    type: 'card.updated',
    cardId: linked.id,
    cardRevision: linked.revision + 1,
    data: { source: COCO_SOURCE, fields: changes, dependencies: true },
  });
  report.counts.cards_updated++;
  return 'updated';
}

/**
 * Where an imported card goes in its lane: the 1.0 lane order (old priority
 * descending, then arrival). On a board this import creates, that is the rank
 * itself; on an existing board the card goes between its nearest old-order
 * neighbours already there, so the cards around it keep their places.
 */
function lanePosition(
  view: BoardStateView,
  board: BoardRow,
  columnId: string,
  lane: readonly OldCard[],
  old: OldCard,
  fresh: boolean,
): number {
  const index = lane.findIndex((card) => card.id === old.id);
  if (fresh) return (index + 1) * POSITION_STEP;
  const placed = (card: OldCard | undefined) => {
    if (!card || card.id === old.id) return undefined;
    const row = view.table('boardCards').get(card.id);
    return row && row.boardId === board.id && row.sourceKind === COCO_SOURCE && row.columnId === columnId && !row.archivedAt
      ? row.position
      : undefined;
  };
  let previous: number | undefined, next: number | undefined;
  for (let i = index - 1; i >= 0 && previous === undefined; i--) previous = placed(lane[i]);
  for (let i = index + 1; i < lane.length && next === undefined; i++) next = placed(lane[i]);
  if (previous !== undefined && next !== undefined) return (previous + next) / 2;
  if (previous !== undefined) return previous + POSITION_STEP;
  if (next !== undefined) return next - POSITION_STEP;
  return (index + 1) * POSITION_STEP;
}

/** The old number if the new board has no card with it, else the next free number (allocated now). */
function freeNumber(command: BoardCommand, board: BoardRow, wanted: number, floor: number): number {
  const view = command.ctx.draft;
  const used = new Set(view.table('boardCards').by('boardId', board.id).map((card) => card.number));
  if (!used.has(wanted)) return wanted;
  const current = view.get('boardBoards', board.id)!;
  let next = Math.max(current.nextCardNumber, floor, 1);
  while (used.has(next)) next++;
  stageUpdate(command.ctx, 'boardBoards', board.id, { nextCardNumber: next + 1 });
  return next;
}

/** `next_card_number` above every number on either side, so neither board hands out a used one. */
function allocateNumbers(command: BoardCommand, board: BoardRow, oldBoard: OldBoard): void {
  const view = command.ctx.draft;
  const current = view.get('boardBoards', board.id)!;
  let max = 0;
  for (const card of view.table('boardCards').by('boardId', board.id)) if (card.number > max) max = card.number;
  const next = Math.max(current.nextCardNumber, oldBoard.nextCardNumber, max + 1);
  if (next !== current.nextCardNumber) stageUpdate(command.ctx, 'boardBoards', board.id, { nextCardNumber: next });
}

/** Makes a card's dependency edges match the old side: missing ones are added, extra ones removed. */
function syncDependencies(
  command: BoardCommand,
  project: ProjectRow,
  board: BoardRow,
  cardId: string,
  dependsOn: readonly string[],
  report: CocoImportReport,
): void {
  const view = command.ctx.draft;
  const wanted = new Set<string>();
  for (const target of dependsOn) {
    const card = view.get('boardCards', target);
    if (!card || card.sourceKind !== COCO_SOURCE || card.sourceId !== target) {
      report.dependencies_skipped.push({
        card_id: cardId,
        depends_on_card_id: target,
        reason: 'The card it waits on was not imported (missing, or in conflict).',
      });
      continue;
    }
    wanted.add(target);
  }
  const current = view.table('boardCardDeps').by('cardId', cardId);
  for (const edge of current)
    if (!wanted.has(edge.dependsOnCardId)) {
      stageDelete(command.ctx, 'boardCardDeps', edge.id);
      report.counts.deps_removed++;
    }
  const have = new Set(current.map((edge) => edge.dependsOnCardId));
  const oldEdges = view.table('coordProjectCardDeps').by('cardId', cardId);
  for (const target of wanted) {
    if (have.has(target)) continue;
    const old = oldEdges.find((edge) => edge.dependsOnCardId === target);
    const id = old && !view.get('boardCardDeps', old.id) ? old.id : randomUUID();
    stageInsert(command.ctx, 'boardCardDeps', {
      id,
      projectId: project.id,
      boardId: board.id,
      cardId,
      dependsOnCardId: target,
      createdAt: old?.createdAt ?? command.now,
    });
    report.counts.deps_created++;
  }
}

/**
 * A live 1.0 claim becomes the card's first lease. Only on a card that never
 * had one (generation 0): released leases leave owner memory, so the
 * generation is the only exact record of an earlier lease.
 */
function importClaim(command: BoardCommand, board: BoardRow, old: OldCard, report: CocoImportReport): void {
  if (!old.claimedAt || old.claimReleasedAt) return;
  const view = command.ctx.draft;
  const card = view
    .table('boardCards')
    .by('sourceId', old.id)
    .find((row) => row.sourceKind === COCO_SOURCE);
  if (!card || card.leaseGeneration !== 0 || activeLease(view, card.id)) return;
  const holder = claimHolder(view, old);
  const bound = Boolean(old.claimSessionId && old.claimBindingGeneration !== null && old.claimNativeInstanceId);
  const connected = !old.claimUncertaintyReason && claimAttached(command.runtime, old);
  const grace = leasePolicy(view.get('boardBoards', board.id)!).grace;
  const expiresAt = new Date(command.nowMs + grace * 1000).toISOString();
  const id = randomUUID();
  stageUpdate(command.ctx, 'boardCards', card.id, { leaseGeneration: 1 });
  stageInsert(command.ctx, 'boardLeases', {
    id,
    boardId: board.id,
    cardId: card.id,
    generation: 1,
    holderId: holder.id,
    channel: 'import',
    role: normalizeProjectBoardRole(old.claimRole),
    hostId: old.claimedByHostId ?? null,
    sessionId: bound ? old.claimSessionId : null,
    bindingGeneration: bound ? old.claimBindingGeneration : null,
    nativeInstanceId: bound ? old.claimNativeInstanceId : null,
    worktreePath: old.claimedWorktreePath ?? null,
    note: null,
    acquiredAt: old.claimedAt,
    renewedAt: null,
    expiresAt,
    disconnectedAt: connected ? null : command.now,
    releasedAt: null,
    releaseReason: null,
    releasedById: null,
  });
  report.leases.push({
    card_id: card.id,
    number: card.number,
    lease_id: id,
    holder_id: holder.id,
    connected,
    lapses_at: connected ? null : expiresAt,
  });
}

/** Records the run in `board_imports` (status `executed`); a dry-run's record is discarded with its draft. */
export function stageImportRecord(command: BoardCommand, report: CocoImportReport, options: Record<string, unknown>): string {
  const id = randomUUID();
  stageInsert(command.ctx, 'boardImports', {
    id,
    kind: COCO_SOURCE,
    projectId: report.project.id,
    boardId: report.boards.find((board) => board.board_id)?.board_id ?? null,
    status: 'executed',
    options,
    report: JSON.parse(JSON.stringify(report)),
    createdById: command.actor.principalId,
    createdAt: command.now,
    executedAt: command.now,
  });
  return id;
}

/** The project of an import request, by id (boot) or slug (console). */
export function importProject(view: BoardStateView, project: number | string): ProjectRow {
  const row =
    typeof project === 'number'
      ? view.table('coordProjects').get(project)
      : view.table('coordProjects').by('slug', project).find((candidate) => !candidate.archivedAt);
  if (!row) throw notFound('Project', project);
  return row as ProjectRow;
}

// ── running ──────────────────────────────────────────────────────────────────

export interface CocoImportOutcome {
  project: { id: number; slug: string };
  ok: boolean;
  import_id: string | null;
  report: CocoImportReport | null;
  error: Record<string, unknown> | null;
}

/**
 * Runs the import of one project as one board write (request id `coco-import:<uuid>`).
 * The boot hook and scripts use it with the import actor; the console goes through
 * the `board_import_execute` op instead.
 */
export async function runCocoImport(
  runtime: OwnerRuntime,
  actor: BoardActor,
  projectId: number,
  options: { nowMs?: number; trigger: string },
): Promise<{ import_id: string; report: CocoImportReport }> {
  const outcome = await boardWrite(
    runtime,
    actor,
    {
      name: 'board_import_execute',
      payload: { project_id: projectId, trigger: options.trigger },
      prepare: (command) => {
        const timed = options.nowMs === undefined ? command : boardCommand(command.ctx, runtime, actor, options.nowMs);
        const report = stageCocoImport(timed, importProject(timed.ctx.draft, projectId));
        const importId = stageImportRecord(timed, report, { trigger: options.trigger });
        return JSON.parse(JSON.stringify({ import_id: importId, report }));
      },
    },
    { request_id: `coco-import:${randomUUID()}` },
  );
  return outcome.result as unknown as { import_id: string; report: CocoImportReport };
}

/** What the import of a project would do, on a discarded draft: nothing is written. */
export async function previewCocoImport(runtime: OwnerRuntime, actor: BoardActor, projectId: number, nowMs = Date.now()): Promise<CocoImportReport> {
  const run = await ownerDryRun(runtime, (ctx) => {
    const command = boardCommand(ctx, runtime, actor, nowMs);
    return stageCocoImport(command, importProject(ctx.draft, projectId));
  });
  return run.result;
}

/** Projects that have a 1.0 board at all, imported or not: the scope of a fleet preview. */
export function projectsWithCocoBoards(snapshot: OwnerStateSnapshot): ProjectRow[] {
  const ids = new Set(snapshot.table('coordProjectBoards').all().map((board) => board.projectId));
  return [...ids]
    .sort((a, b) => a - b)
    .map((id) => snapshot.table('coordProjects').get(id))
    .filter((project): project is ProjectRow => Boolean(project));
}

/**
 * A failed import rolls back completely; this records the failure in a command
 * of its own: the admin event `board.import_failed` and a `failed` import row.
 */
export async function recordCocoImportFailure(runtime: OwnerRuntime, project: ProjectRow, error: unknown, nowMs = Date.now()): Promise<void> {
  const body = toBoardErrorBody(error);
  const at = new Date(nowMs).toISOString();
  await mutateOwnerState(runtime, {
    kind: 'board.import.failed',
    payload: { project: project.id, at },
    prepare: (ctx) => {
      adminAudit(ctx, 'board.import_failed', { project_id: project.id, slug: project.slug, kind: COCO_SOURCE, error: body }, at);
      stageInsert(ctx, 'boardImports', {
        id: randomUUID(),
        kind: COCO_SOURCE,
        projectId: project.id,
        boardId: null,
        status: 'failed',
        options: { trigger: 'boot' },
        report: { error: JSON.parse(JSON.stringify(body)) },
        createdById: SYSTEM_ACTOR.principalId,
        createdAt: at,
        executedAt: null,
      });
      return null;
    },
  });
}

/**
 * The boot import: one command per project whose 1.0 board has no imported
 * counterpart yet. A failure is recorded and the next project goes on; the
 * failed project stays pending and is tried again at the next start.
 */
export async function importPendingCocoBoards(
  runtime: OwnerRuntime,
  options: { nowMs?: () => number; error?: (error: unknown, project: ProjectRow) => void; progress?: ImportProgressSink } = {},
): Promise<CocoImportOutcome[]> {
  const outcomes: CocoImportOutcome[] = [];
  const pending = pendingCocoImports(runtime.state.snapshot());
  const progress = new ImportProgress(options.progress, { trigger: 'boot', dryRun: false, total: pending.length });
  if (pending.length) progress.started();
  for (const [position, project] of pending.entries()) {
    const nowMs = options.nowMs?.() ?? Date.now();
    progress.project(position + 1, project);
    try {
      const { import_id, report } = await runCocoImport(runtime, IMPORT_ACTOR, project.id, { nowMs, trigger: 'boot' });
      outcomes.push({ project: { id: project.id, slug: project.slug }, ok: true, import_id, report, error: null });
      progress.result(position + 1, project, report);
    } catch (error) {
      progress.failed(position + 1, project, error);
      options.error?.(error, project);
      await recordCocoImportFailure(runtime, project, error, nowMs).catch((recordError) => options.error?.(recordError, project));
      outcomes.push({
        project: { id: project.id, slug: project.slug },
        ok: false,
        import_id: null,
        report: null,
        error: toBoardErrorBody(error) as Record<string, unknown>,
      });
    }
  }
  if (pending.length) progress.done();
  return outcomes;
}

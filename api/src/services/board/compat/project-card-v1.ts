/**
 * The 1.0 board tools over the new board (card #3 P5, design D7).
 *
 * `project_board_list`, `project_card_create/claim/move/release/update/get`,
 * the 1.0 console card routes and Chatty's card tools keep their request and
 * answer shapes (pinned by `test/fixtures/board-v1-wire.json`) and run on the
 * new board. They stay until the access counter shows them unused (P8).
 *
 * - One owner command per call. `move` and `update` use the caller's own live
 *   lease or a short lease inside that command; `release` moves and releases in
 *   one command. A partial effect is impossible.
 * - A card whose live lease another principal holds answers `claimed: false`
 *   with the holder (`move`, `claim`) or `claim_busy` (`update`, `release`):
 *   the 1.0 board never refused a move, the new one fences it.
 * - Callers without an agent identity (no native session, or Agent Messaging
 *   off) keep creating, moving and editing cards on free boards, attributed to
 *   `legacy:host:<id>:<username>` and holding no lease. They cannot claim, and
 *   evidence boards refuse them (`board_identity_required`).
 * - The 1.0 `priority` integer only sorted a lane. The new board orders lanes by
 *   `prio` and position (the import keeps every card normal, ordered by its old
 *   priority), so `priority` is accepted and not stored; answers report 1, 0 or
 *   -1 for urgent, normal and someday.
 * - Moving into the terminal lane ends the caller's lease, as the 1.0 claim
 *   ended there.
 */
import { and, desc, eq } from 'drizzle-orm';
import type { Json } from '../../../control-plane/commands.js';
import type { Database } from '../../../db/client.js';
import { coordProjectEvents, type Host } from '../../../db/schema.js';
import { currentNativePrincipal } from '../../../control-plane/state/native-principal.js';
import { mutateOwnerState, ownerRuntimeFor, type OwnerRuntime } from '../../../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../../../control-plane/state/store.js';
import { PROJECT_BOARD_ROLES, normalizeProjectBoardRole } from '../../project-board-roles.js';
import { boardWriteCommitted } from '../contract.js';
import { BoardError, fieldError, validation } from '../errors.js';
import { stagedBoardEvents, type StagedBoardEvent } from '../feed.js';
import {
  activeLease,
  acquireLease,
  busy,
  leaseAttached,
  leaseBound,
  leaseLive,
  releaseLease,
  takeoverLease,
  withShortLease,
  type LeaseProof,
} from '../leases.js';
import {
  boardColumns,
  boardCommand,
  loadCard,
  projectBoard,
  projectBySlug,
  type BoardCommand,
  type BoardRow,
  type BoardStateView,
  type CardRow,
  type ColumnRow,
  type LeaseRow,
  type ProjectRow,
} from '../model.js';
import { applyPatch, createCard, preparePatch } from '../cards.js';
import { transitionCard } from '../transitions.js';
import { boardActorFromMcp, identityRequired, legacyHostPrincipal, principalAddressId, type BoardActor } from '../principal.js';
import { boardReadiness, ensureProjectBoard, importPending } from '../provision.js';
import { columnAdvisories, resolveReleaseTarget, unmetDependencies, normalizeResolution, CARD_RESOLUTIONS, type Advisory } from '../templates/free.js';
import { cardQuestionState } from '../views.js';
import { boardModuleEnabled } from '../module.js';

const MAX_CARDS_PER_COLUMN = 200;
const RECENT_EVENTS = 20;
const MAX_NOTE = 1000;
const DEFAULT_BOARD_SLUG = 'default';
const json = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;

/** Who calls a 1.0 tool: the board actor, and the host and user a 1.0 answer names. */
export interface V1Caller {
  readonly actor: BoardActor;
  readonly hostId: number | null;
}

type Filters = { column: string | null; role: string | null; mine: boolean; unclaimed: boolean };
const NO_FILTERS: Filters = { column: null, role: null, mine: false, unclaimed: false };

const text = (args: Record<string, unknown>, key: string): string | null => {
  const raw = args[key];
  if (raw === undefined || raw === null) return null;
  const value = String(raw).trim();
  return value ? value : null;
};

/** `prio` → the 1.0 `priority` integer. */
export const priorityOfPrio = (prio: string): number => (prio === 'urgent' ? 1 : prio === 'someday' ? -1 : 0);

/** Board event types as the 1.0 history named them. */
const V1_ACTIONS: Readonly<Record<string, string>> = {
  'card.created': 'create',
  'card.moved': 'move',
  'card.updated': 'update',
  'card.archived': 'delete',
  'claim.acquired': 'claim',
  'claim.released': 'release',
  'claim.expired': 'claim_expired',
  'claim.taken_over': 'force_release',
};

/** A refused claim or move: the answer, not an error, and nothing written. */
class Declined extends Error {
  constructor(readonly answer: Record<string, unknown>) {
    super('declined');
  }
}

export class ProjectCardV1 {
  constructor(private readonly deps: { db: Database; runtime?: OwnerRuntime; now?: () => number }) {}

  private get runtime(): OwnerRuntime {
    return this.deps.runtime ?? ownerRuntimeFor(this.deps.db);
  }

  private nowMs(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private snapshot(): OwnerStateSnapshot {
    const runtime = this.runtime;
    runtime.assertOwner();
    return runtime.state.snapshot();
  }

  enabled(): boolean {
    return boardModuleEnabled(this.snapshot());
  }

  // ── callers ───────────────────────────────────────────────────────────────

  /**
   * An MCP caller: the agent of its native session when it has one with an
   * active address, else the host, attributed as `legacy:host:<id>:<username>`.
   */
  mcpCaller(host: Pick<Host, 'id'>, args: Record<string, unknown>): V1Caller {
    if (currentNativePrincipal()) {
      try {
        const agent = boardActorFromMcp(this.runtime, host.id, { required: true });
        return { actor: Object.freeze({ ...agent, channel: 'compat' as const }), hostId: host.id };
      } catch (error) {
        if (!(error instanceof BoardError)) throw error;
      }
    }
    const username = text(args, 'username');
    return {
      actor: Object.freeze({
        principalId: legacyHostPrincipal(host.id, username),
        kind: 'host' as const,
        role: 'agent' as const,
        channel: 'compat' as const,
        display: username ? `${username} on host ${host.id}` : `Host ${host.id}`,
      }),
      hostId: host.id,
    };
  }

  /** The console or Chatty (`boardActorFromAdmin`). */
  adminCaller(actor: BoardActor): V1Caller {
    return { actor, hostId: null };
  }

  /** An agent caller of a 1.0 tool over a lease of its own. */
  static isAgent(caller: V1Caller): boolean {
    return caller.actor.kind === 'agent';
  }

  // ── reads ─────────────────────────────────────────────────────────────────

  private capabilities(enabled: boolean) {
    return { list: true, create: enabled, claim: enabled, move: enabled, release: enabled, update: enabled, enforce_roles: false, enforce_wip: false };
  }

  /** `project_board_list`: never fails when the module is off. */
  listBoards(args: Record<string, unknown>, caller: V1Caller): Record<string, unknown> {
    const snapshot = this.snapshot();
    if (!boardModuleEnabled(snapshot))
      return { status: 'disabled', capabilities: this.capabilities(false), roles: [...PROJECT_BOARD_ROLES], boards: [], count: 0 };
    const slug = text(args, 'slug');
    const filters: Filters = {
      column: text(args, 'column'),
      role: normalizeProjectBoardRole(args['role']),
      mine: args['mine'] === true,
      unclaimed: args['unclaimed'] === true,
    };
    const compact = !slug && !filters.column && !filters.role && !filters.mine && !filters.unclaimed;
    const projects = slug
      ? [projectBySlug(snapshot, slug)]
      : snapshot.table('coordProjects').all().filter((project) => !project.archivedAt);
    const boards: Record<string, unknown>[] = [];
    for (const project of projects) {
      const readiness = boardReadiness(snapshot, project.id);
      if (readiness === 'pending_import') {
        if (slug) throw importPending(project);
        continue;
      }
      boards.push(this.renderBoard(snapshot, project, caller, filters, compact));
    }
    return { status: 'available', capabilities: this.capabilities(true), roles: [...PROJECT_BOARD_ROLES], boards, count: boards.length };
  }

  /** The console's 1.0 board and Chatty's board read. */
  adminBoard(slug: string, caller: V1Caller): Record<string, unknown> {
    const snapshot = this.snapshot();
    const project = projectBySlug(snapshot, slug);
    if (boardReadiness(snapshot, project.id) === 'pending_import') throw importPending(project);
    return this.renderBoard(snapshot, project, caller, NO_FILTERS, false);
  }

  /** The board block of `project_summary`: lanes, open cards and yours, without card bodies. */
  summaryFor(slug: string, caller: V1Caller): Record<string, unknown> {
    const snapshot = this.snapshot();
    if (!boardModuleEnabled(snapshot)) return { status: 'disabled', columns: [], open_cards: [], your_claims: [] };
    // project_summary reads archived projects too.
    const project = snapshot.table('coordProjects').by('slug', slug).find((row) => !row.archivedAt) ?? snapshot.table('coordProjects').by('slug', slug)[0];
    if (!project) throw new BoardError('not_found', 'Project was not found.', { ids: [slug] });
    if (boardReadiness(snapshot, project.id) === 'pending_import')
      return { status: 'import_pending', columns: [], open_cards: [], your_claims: [] };
    const board = this.renderBoard(snapshot, project, caller, NO_FILTERS, false);
    const columns = board['columns'] as Record<string, unknown>[];
    const openCards: Record<string, unknown>[] = [];
    for (const column of columns) {
      if (column['is_terminal'] === true) continue;
      for (const card of column['cards'] as Record<string, unknown>[]) {
        const claim = card['claim'] as Record<string, unknown> | null;
        openCards.push({
          number: card['number'],
          title: card['title'],
          column: column['key'],
          priority: card['priority'],
          due_at: card['due_at'] ?? null,
          ready: card['ready'] !== false,
          waiting_on: card['waiting_on'] ?? [],
          blocked_reason: card['blocked_reason'] ?? null,
          held_by: claim && claim['held'] === true ? (claim['username'] ?? null) : null,
        });
      }
    }
    const boardRow = this.boardOf(snapshot, project.id);
    const waiting = boardRow
      ? snapshot
          .table('boardCards')
          .by('boardId', boardRow.id)
          .filter((card) => !card.archivedAt && cardQuestionState(snapshot, card.id).waitingFor.includes(caller.actor.principalId))
          .map((card) => card.number)
          .sort((a, b) => a - b)
      : [];
    return {
      status: 'available',
      board_slug: board['board_slug'],
      // New with the strict board: which template, and the cards whose questions wait for you.
      template: boardRow?.template ?? 'free',
      roles: [...PROJECT_BOARD_ROLES],
      columns: columns.map((column) => ({
        key: column['key'],
        title: column['title'],
        card_count: column['card_count'],
        is_intake: column['is_intake'] === true,
        is_terminal: column['is_terminal'] === true,
        is_blocked: column['is_blocked'] === true,
        over_wip: column['over_wip'] === true,
      })),
      open_cards: openCards,
      your_claims: (board['your_claims'] as Record<string, unknown>[]).map((card) => ({
        number: card['number'],
        title: card['title'],
        column: (card['column'] as Record<string, unknown> | null)?.['key'] ?? null,
      })),
      waiting_for_you: waiting,
    };
  }

  /** `project_card_get`: the card and its last twenty events. */
  async getCard(args: Record<string, unknown>, caller: V1Caller): Promise<Record<string, unknown>> {
    const snapshot = this.snapshot();
    const { project, board } = this.scope(snapshot, args['slug']);
    const card = this.loadActiveCard(snapshot, board, args['card']);
    const rows = await this.deps.db
      .select()
      .from(coordProjectEvents)
      .where(and(eq(coordProjectEvents.projectId, project.id), eq(coordProjectEvents.cardId, card.id)))
      .orderBy(desc(coordProjectEvents.seq))
      .limit(RECENT_EVENTS);
    return {
      project: project.slug,
      card: this.cardWire(snapshot, card, caller, true),
      history: rows.map((row) => ({
        seq: Number(row.seq),
        action: row.eventType === 'board' ? (V1_ACTIONS[row.action] ?? row.action) : row.action,
        created_at: row.createdAt,
        source_host_id: row.sourceHostId === null ? null : Number(row.sourceHostId),
      })),
    };
  }

  // ── writes ────────────────────────────────────────────────────────────────

  async createCard(args: Record<string, unknown>, caller: V1Caller): Promise<Record<string, unknown>> {
    const out = await this.write(caller, 'project_card_create', args, (command, board, project) => {
      this.requireFreeOrIdentity(command, board);
      const column = text(args, 'column');
      const card = createCard(command, board, {
        title: args['title'],
        description: text(args, 'detail') ?? undefined,
        ...(column ? { column: this.columnByRef(command.ctx.draft, board, column).columnKey } : {}),
        ...(args['labels'] !== undefined && args['labels'] !== null ? { labels: args['labels'] } : {}),
        ...(args['due_at'] !== undefined && args['due_at'] !== null ? { due_at: args['due_at'] } : {}),
        ...(Array.isArray(args['depends_on']) && args['depends_on'].length ? { depends_on: args['depends_on'] } : {}),
      });
      return { project: project.slug, card: this.cardWire(command.ctx.draft, card, caller, true) };
    });
    return out.result;
  }

  /**
   * `project_card_claim`: a lease for the calling agent. `client_request_id`
   * is the request id, so a retry returns the original claim (`retried: true`).
   * A card someone else holds answers `claimed: false` and writes nothing.
   */
  async claimCard(args: Record<string, unknown>, caller: V1Caller): Promise<Record<string, unknown>> {
    if (caller.actor.kind !== 'agent')
      throw identityRequired('Claiming a card needs an authenticated agent session with Agent Messaging on.');
    const role = normalizeProjectBoardRole(args['role']);
    if (!role) throw validation([fieldError('role', 'format', `role is one of ${PROJECT_BOARD_ROLES.join(', ')}.`)]);
    const note = text(args, 'note');
    if (note && note.length > MAX_NOTE) throw validation([fieldError('note', 'max', `note is at most ${MAX_NOTE} characters.`)]);
    // A caller that already holds the card gets it back: `retried` for a retry
    // (a client_request_id), `renewed` otherwise, as 1.0 answered its own session.
    const retry = text(args, 'client_request_id') !== null;
    const run = (command: BoardCommand, board: BoardRow, project: ProjectRow) => {
      const view = command.ctx.draft;
      const card = this.loadActiveCard(view, board, args['card']);
      const existing = activeLease(view, card.id);
      if (existing && leaseLive(command.runtime, existing, command.nowMs)) {
        if (existing.holderId === command.actor.principalId)
          return retry
            ? { claimed: true, retried: true, project: project.slug, card: this.cardWire(view, card, caller, false), role: existing.role ?? role, advisories: [] }
            : { claimed: true, renewed: true, project: project.slug, card: this.cardWire(view, card, caller, false), role: existing.role ?? role, agent_address_bound: true, advisories: [] };
        throw new Declined(this.declined(view, project, card, existing, caller));
      }
      const column = view.table('boardColumns').get(card.columnId)!;
      const occupancy = view
        .table('boardCards')
        .by('boardId', board.id)
        .filter((entry) => entry.columnId === card.columnId && entry.id !== card.id && !entry.archivedAt).length;
      const advisories: Advisory[] = columnAdvisories({
        role,
        column: {
          key: column.columnKey,
          title: column.title,
          allowedRoles: Array.isArray(column.allowedRoles) ? (column.allowedRoles as string[]) : null,
          wipLimit: column.wipLimit,
        },
        occupancy,
      });
      const unmet = unmetDependencies(view, card.id);
      if (unmet.length)
        advisories.push({
          code: 'depends_unmet',
          message:
            `This card waits on ${unmet.map((entry) => `#${entry.number}`).join(', ')}, ` +
            `which ${unmet.length === 1 ? 'has' : 'have'} not reached a terminal column.`,
        });
      acquireLease(command, board, card, {
        role,
        ...(text(args, 'worktree_path') ? { worktree_path: text(args, 'worktree_path') } : {}),
        ...(note ? { note } : {}),
      });
      const fresh = view.get('boardCards', card.id)!;
      return { claimed: true, renewed: false, project: project.slug, card: this.cardWire(view, fresh, caller, false), role, agent_address_bound: true, advisories };
    };
    try {
      return (await this.write(caller, 'project_card_claim', args, run)).result;
    } catch (error) {
      if (error instanceof Declined) return error.answer;
      throw error;
    }
  }

  /** `project_card_move`: any lane on a free board (advisories), the template's rule on an evidence board. */
  async moveCard(args: Record<string, unknown>, caller: V1Caller): Promise<Record<string, unknown>> {
    const note = text(args, 'note');
    if (note && note.length > MAX_NOTE) throw validation([fieldError('note', 'max', `note is at most ${MAX_NOTE} characters.`)]);
    try {
      const out = await this.write(caller, 'project_card_move', args, (command, board, project) => {
        this.requireFreeOrIdentity(command, board);
        const view = command.ctx.draft;
        const card = this.loadActiveCard(view, board, args['card']);
        const target = this.columnByRef(view, board, text(args, 'column') ?? '');
        const from = view.table('boardColumns').get(card.columnId)!;
        const existing = activeLease(view, card.id);
        if (existing && leaseLive(command.runtime, existing, command.nowMs) && existing.holderId !== command.actor.principalId)
          throw new Declined(this.declined(view, project, card, existing, caller));
        const advisories = this.moveTo(command, board, card, target, note, null);
        const fresh = view.get('boardCards', card.id)!;
        return {
          project: project.slug,
          card: this.cardWire(view, fresh, caller, false),
          from_column: { key: from.columnKey, title: from.title },
          to_column: { key: target.columnKey, title: target.title },
          advisories,
        };
      });
      return out.result;
    } catch (error) {
      if (error instanceof Declined) return error.answer;
      throw error;
    }
  }

  /**
   * `project_card_release`: moves the card by the 1.0 precedence (column,
   * handoff, blocked, done, the lane's next) and ends the caller's lease, in
   * one command.
   */
  async releaseCard(args: Record<string, unknown>, caller: V1Caller): Promise<Record<string, unknown>> {
    const resolution = normalizeResolution(args['resolution']);
    if (args['resolution'] !== undefined && args['resolution'] !== null && !resolution)
      throw validation([fieldError('resolution', 'format', `resolution is one of ${CARD_RESOLUTIONS.join(', ')}.`)]);
    const note = text(args, 'note');
    if (note && note.length > MAX_NOTE) throw validation([fieldError('note', 'max', `note is at most ${MAX_NOTE} characters.`)]);
    const out = await this.write(caller, 'project_card_release', args, (command, board, project) => {
      this.requireFreeOrIdentity(command, board);
      const view = command.ctx.draft;
      const card = this.loadActiveCard(view, board, args['card']);
      const current = view.table('boardColumns').get(card.columnId)!;
      const lease = activeLease(view, card.id);
      const live = lease && leaseLive(command.runtime, lease, command.nowMs) ? lease : undefined;
      if (live && live.holderId !== command.actor.principalId) throw busy(command, live);
      const requested = text(args, 'column');
      let target: ColumnRow;
      if (board.template === 'free') {
        const columns = boardColumns(view, board.id);
        const id = resolveReleaseTarget({
          current: { id: current.id, defaultNextColumnId: current.defaultNextColumnId },
          requestedColumnId: requested ? this.columnByRef(view, board, requested).id : null,
          resolution,
          terminalColumnId: columns.find((column) => column.kind === 'terminal')?.id ?? null,
          blockedColumnId: columns.find((column) => column.kind === 'blocked')?.id ?? null,
        });
        target = columns.find((column) => column.id === id) ?? current;
      } else {
        if (resolution === 'done' || resolution === 'blocked')
          throw validation([fieldError('resolution', 'locked', `resolution "${resolution}" is for free boards; this board moves cards by its rules.`, 'Use board_card_transition.')], undefined, [card.id]);
        target = requested
          ? this.columnByRef(view, board, requested)
          : resolution === 'handoff' || !current.defaultNextColumnId
            ? current
            : view.table('boardColumns').get(current.defaultNextColumnId) ?? current;
      }
      const blockedReason = resolution === 'blocked' ? (note ?? 'Blocked without a stated reason.').slice(0, 500) : null;
      // A release asserts no role: handing work to the next lane is not a claim to work in it.
      const advisories =
        target.id === current.id
          ? []
          : this.moveTo(command, board, card, target, note, blockedReason).filter((advisory) => advisory.code !== 'role_not_allowed');
      const reason =
        target.kind === 'terminal' && target.id !== current.id
          ? 'Card reached a terminal column.'
          : note
            ? `Released: ${note}`.slice(0, 255)
            : 'Released by its holder.';
      // A move into the terminal lane already ended the lease.
      const still = activeLease(view, card.id);
      if (live && still?.id === live.id)
        releaseLease(command, board, view.get('boardCards', card.id)!, { lease_id: live.id, generation: live.generation });
      const fresh = view.get('boardCards', card.id)!;
      const wire = this.cardWire(view, fresh, caller, false);
      if (live) wire['claim'] = { held: false, released_at: command.now, release_reason: reason };
      return {
        released: true,
        project: project.slug,
        card: wire,
        from_column: { key: current.columnKey, title: current.title },
        to_column: { key: target.columnKey, title: target.title },
        advisories,
      };
    });
    return out.result;
  }

  /** `project_card_update`: fields in place; `depends_on` replaces the set. */
  async updateCard(args: Record<string, unknown>, caller: V1Caller): Promise<Record<string, unknown>> {
    const out = await this.write(caller, 'project_card_update', args, (command, board, project) => {
      this.requireFreeOrIdentity(command, board);
      const view = command.ctx.draft;
      const card = this.loadActiveCard(view, board, args['card']);
      const patch: Record<string, unknown> = {};
      if (args['title'] !== undefined) patch.title = typeof args['title'] === 'string' ? args['title'].trim() : args['title'];
      if (args['detail'] !== undefined) patch.description = text(args, 'detail');
      if (args['labels'] !== undefined) patch.labels = args['labels'] ?? [];
      if (args['blocked_reason'] !== undefined) patch.blocked_reason = text(args, 'blocked_reason');
      if (args['due_at'] !== undefined) patch.due_at = args['due_at'] === '' ? null : args['due_at'];
      if (args['depends_on'] !== undefined) patch.depends_on = args['depends_on'] ?? [];
      if (!Object.keys(patch).length) return { project: project.slug, card: this.cardWire(view, card, caller, true) };
      const existing = activeLease(view, card.id);
      if (existing && leaseLive(command.runtime, existing, command.nowMs) && existing.holderId !== command.actor.principalId)
        throw busy(command, existing);
      withShortLease(command, board, card, () => applyPatch(command, board, card, preparePatch(command, board, card, patch)));
      return { project: project.slug, card: this.cardWire(view, view.get('boardCards', card.id)!, caller, true) };
    });
    return out.result;
  }

  /** The 1.0 console's delete: archives the card. */
  async archiveCard(args: Record<string, unknown>, caller: V1Caller): Promise<Record<string, unknown>> {
    const out = await this.write(caller, 'project_card_archive', args, (command, board, project) => {
      const view = command.ctx.draft;
      const card = this.loadActiveCard(view, board, args['card']);
      transitionCard(command, board, { card: card.id, expected_revision: card.revision, to: 'archive', params: { reason: 'Archived from the console.' } });
      return { project: project.slug, deleted: card.number };
    });
    return out.result;
  }

  /** The 1.0 console's release: a manager breaks the lease. */
  async forceRelease(slug: string, ref: unknown, reason: string | null, caller: V1Caller): Promise<Record<string, unknown>> {
    const message = reason?.trim() ? `Released by an operator: ${reason.trim()}` : 'Released by an operator.';
    const out = await this.write(caller, 'project_card_force_release', { slug, card: ref }, (command, board, project) => {
      const view = command.ctx.draft;
      const card = this.loadActiveCard(view, board, ref);
      const lease = activeLease(view, card.id);
      if (lease) takeoverLease(command, board, card, { observed_generation: lease.generation, mode: 'break', reason: message.slice(0, 500) });
      const wire = this.cardWire(view, view.get('boardCards', card.id)!, caller, false);
      wire['claim'] = { held: false, released_at: command.now, release_reason: message.slice(0, 255) };
      return { released: true, project: project.slug, card: wire };
    });
    return out.result;
  }

  // ── internals ─────────────────────────────────────────────────────────────

  /**
   * One owner command for one adapter call. With a request id it runs under
   * the board write contract (receipt, replay); without one it is a plain
   * command, like every 1.0 call was.
   */
  private async write(
    caller: V1Caller,
    tool: string,
    args: Record<string, unknown>,
    run: (command: BoardCommand, board: BoardRow, project: ProjectRow) => Record<string, unknown>,
  ): Promise<{ result: Record<string, unknown> }> {
    const runtime = this.runtime;
    const nowMs = this.nowMs();
    const actor = caller.actor;
    let events: StagedBoardEvent[] = [];
    const result = await mutateOwnerState(runtime, {
      kind: `board.compat.${tool}`,
      payload: json({ tool, args }),
      prepare: (ctx) => {
        const command = boardCommand(ctx, runtime, actor, nowMs);
        const project = projectBySlug(ctx.draft, args['slug']);
        ensureProjectBoard(command, project);
        const value = json(run(command, projectBoard(ctx.draft, project.id), project));
        events = stagedBoardEvents(ctx);
        return value;
      },
    });
    boardWriteCommitted({ actor, name: `compat.${tool}`, events });
    return { result: result as Record<string, unknown> };
  }

  private declined(view: BoardStateView, project: ProjectRow, card: CardRow, lease: LeaseRow, caller: V1Caller): Record<string, unknown> {
    return {
      claimed: false,
      project: project.slug,
      card: this.cardWire(view, card, caller, false),
      holder: this.claimWire(view, card, caller),
      reason: this.holderReason(view, card, lease),
    };
  }

  /** Callers without an agent identity act on free boards only. */
  private requireFreeOrIdentity(command: BoardCommand, board: BoardRow): void {
    if (command.actor.kind === 'host' && board.template !== 'free')
      throw identityRequired('This board enforces its rules; changing its cards needs an authenticated agent session.');
  }

  /**
   * Moves the card: under the caller's own live lease, else a short lease (none
   * for a caller without identity). Entering the terminal lane ends the
   * caller's lease. Returns the advisories.
   */
  private moveTo(command: BoardCommand, board: BoardRow, card: CardRow, target: ColumnRow, note: string | null, blockedReason: string | null): Advisory[] {
    const view = command.ctx.draft;
    const lease = activeLease(view, card.id);
    const own = lease && lease.holderId === command.actor.principalId && leaseLive(command.runtime, lease, command.nowMs) ? lease : undefined;
    const proof: LeaseProof | undefined = own ? { lease_id: own.id, generation: own.generation } : undefined;
    const outcome = transitionCard(command, board, {
      card: card.id,
      expected_revision: card.revision,
      to: target.columnKey,
      ...(proof ? { lease: proof } : {}),
      ...(note ? { params: { note } } : {}),
      ...(target.kind === 'blocked' && blockedReason ? { patch: { blocked_reason: blockedReason } } : {}),
    });
    if (own && proof && target.kind === 'terminal') releaseLease(command, board, view.get('boardCards', card.id)!, proof, 'transitioned');
    return outcome.advisories;
  }

  private scope(view: BoardStateView, slug: unknown): { project: ProjectRow; board: BoardRow } {
    const project = projectBySlug(view, slug);
    const readiness = boardReadiness(view, project.id);
    if (readiness === 'pending_import') throw importPending(project);
    if (readiness === 'none') throw new BoardError('not_found', 'Card was not found.', { ids: [String(project.slug)] });
    return { project, board: projectBoard(view, project.id) };
  }

  private boardOf(view: BoardStateView, projectId: number): BoardRow | undefined {
    try {
      return projectBoard(view, projectId);
    } catch {
      return undefined;
    }
  }

  private loadActiveCard(view: BoardStateView, board: BoardRow, ref: unknown): CardRow {
    const card = loadCard(view, board, ref);
    if (card.archivedAt) throw new BoardError('not_found', 'Card was not found.', { ids: [card.id] });
    return card;
  }

  /** A lane by id, key or title, case-insensitive, as the 1.0 tools accepted. */
  private columnByRef(view: BoardStateView, board: BoardRow, ref: string): ColumnRow {
    const columns = boardColumns(view, board.id);
    const needle = ref.trim().toLowerCase();
    const found =
      columns.find((column) => column.id === ref) ??
      columns.find((column) => column.columnKey.toLowerCase() === needle) ??
      columns.find((column) => column.title.toLowerCase() === needle);
    if (!found)
      throw validation([
        fieldError('column', 'format', `No column "${ref}" on this board. Available: ${columns.map((column) => column.columnKey).join(', ')}`),
      ]);
    return found;
  }

  private renderBoard(view: BoardStateView, project: ProjectRow, caller: V1Caller, filters: Filters, compact: boolean): Record<string, unknown> {
    const board = this.boardOf(view, project.id);
    const columns = board ? boardColumns(view, board.id) : [];
    const cards = board
      ? view
          .table('boardCards')
          .by('boardId', board.id)
          .filter((card) => !card.archivedAt)
          .sort((a, b) => a.position - b.position || a.number - b.number)
      : [];
    const yours = (card: CardRow) => {
      const lease = activeLease(view, card.id);
      return Boolean(lease && lease.holderId === caller.actor.principalId && leaseLive(this.runtime, lease, this.nowMs()));
    };
    if (compact) {
      return {
        project: project.slug,
        board_slug: board?.slug ?? DEFAULT_BOARD_SLUG,
        columns: columns.map((column) => ({ key: column.columnKey, card_count: cards.filter((card) => card.columnId === column.id).length })),
        your_claims: cards.filter(yours).map((card) => ({ number: card.number, title: card.title })),
      };
    }
    const visible = cards.filter((card) => {
      const lease = activeLease(view, card.id);
      const live = lease && leaseLive(this.runtime, lease, this.nowMs()) ? lease : undefined;
      if (filters.unclaimed && live) return false;
      if (filters.role && live?.role !== filters.role) return false;
      if (filters.mine && !yours(card)) return false;
      return true;
    });
    return {
      project: project.slug,
      board_slug: board?.slug ?? DEFAULT_BOARD_SLUG,
      latest_seq: project.latestEventSeq,
      columns: columns
        .filter((column) => !filters.column || column.columnKey === filters.column)
        .map((column) => {
          const inColumn = visible.filter((card) => card.columnId === column.id);
          const occupancy = cards.filter((card) => card.columnId === column.id).length;
          return {
            ...this.columnWire(column),
            card_count: occupancy,
            over_wip: column.wipLimit !== null && column.wipLimit > 0 && occupancy > column.wipLimit,
            cards: inColumn.slice(0, MAX_CARDS_PER_COLUMN).map((card) => this.cardWire(view, card, caller, true)),
            truncated: inColumn.length > MAX_CARDS_PER_COLUMN,
          };
        }),
      your_claims: cards.filter(yours).map((card) => this.cardWire(view, card, caller, true)),
    };
  }

  private columnWire(column: ColumnRow): Record<string, unknown> {
    return {
      id: column.id,
      key: column.columnKey,
      title: column.title,
      position: column.position,
      wip_limit: column.wipLimit,
      allowed_roles: Array.isArray(column.allowedRoles) && column.allowedRoles.length ? (column.allowedRoles as string[]) : null,
      default_next_column_id: column.defaultNextColumnId,
      is_intake: column.kind === 'intake',
      is_terminal: column.kind === 'terminal',
      is_blocked: column.kind === 'blocked',
    };
  }

  /** The 1.0 card. `readiness: false` reports the card ready, as the 1.0 claim and move answers did. */
  cardWire(view: BoardStateView, card: CardRow, caller: V1Caller, readiness: boolean): Record<string, unknown> {
    const column = view.table('boardColumns').get(card.columnId);
    const waiting = readiness
      ? unmetDependencies(view, card.id).map((dependency) => ({
          number: dependency.number,
          title: dependency.title,
          column: view.table('boardColumns').get(view.table('boardCards').get(dependency.id)!.columnId)?.columnKey ?? null,
        }))
      : [];
    const dependsOn = readiness
      ? view
          .table('boardCardDeps')
          .by('cardId', card.id)
          .map((edge) => view.table('boardCards').get(edge.dependsOnCardId))
          .filter((entry): entry is CardRow => Boolean(entry && !entry.archivedAt))
          .map((entry) => entry.number)
          .sort((a, b) => a - b)
      : [];
    return {
      id: card.id,
      number: card.number,
      title: card.title,
      detail: card.description ?? '',
      labels: Array.isArray(card.labels) ? (card.labels as string[]) : [],
      priority: priorityOfPrio(card.prio),
      due_at: card.dueAt ?? null,
      ready: waiting.length === 0,
      waiting_on: waiting,
      depends_on: dependsOn,
      blocked_reason: card.blockedReason,
      column: column ? { id: column.id, key: column.columnKey, title: column.title } : null,
      claim: this.claimWire(view, card, caller),
      entered_column_at: card.enteredColumnAt,
      created_at: card.createdAt,
      updated_at: card.updatedAt,
    };
  }

  private claimWire(view: BoardStateView, card: CardRow, caller: V1Caller): Record<string, unknown> | null {
    const lease = activeLease(view, card.id);
    if (!lease || !leaseLive(this.runtime, lease, this.nowMs())) return null;
    const holder = this.holder(view, lease);
    return {
      held: true,
      role: lease.role,
      username: holder.username,
      host_id: lease.hostId,
      host: holder.host,
      worktree_path: lease.worktreePath,
      claimed_at: lease.acquiredAt,
      ownership_state: leaseAttached(this.runtime, lease) || !leaseBound(lease) ? 'active' : 'uncertain',
      agent_address_bound: principalAddressId(lease.holderId) !== null,
      yours: lease.holderId === caller.actor.principalId,
    };
  }

  /** The user and host a 1.0 answer names for a lease holder. */
  private holder(view: BoardStateView, lease: LeaseRow): { username: string | null; host: string | null } {
    const addressId = principalAddressId(lease.holderId);
    const session = lease.sessionId ? view.table('agentSessions').get(lease.sessionId) : undefined;
    const address = addressId ? view.table('agentBusAddresses').get(addressId) : undefined;
    const host = lease.hostId !== null ? view.table('hosts').get(lease.hostId) : undefined;
    return {
      username: session?.username ?? address?.username ?? null,
      host: host?.fqdn ?? null,
    };
  }

  private holderReason(view: BoardStateView, card: CardRow, lease: LeaseRow): string {
    const holder = this.holder(view, lease);
    const where = holder.host ?? (lease.hostId !== null ? `host ${lease.hostId}` : 'an unknown host');
    return (
      `Card #${card.number} "${card.title}" is claimed by ${holder.username ?? 'another agent'} on ${where} since ${lease.acquiredAt}, ` +
      `until they release it. Take another card, or ask them to release it. The board fences the card: changes need its lease.`
    );
  }

  /** The 1.0 companion board: the console board plus the Questions lane marker. */
  companionBoard(slug: string): Record<string, unknown> {
    const snapshot = this.snapshot();
    const caller: V1Caller = { actor: Object.freeze({ principalId: 'companion', kind: 'system', role: 'read', channel: 'system', display: 'Companion' }), hostId: null };
    const board = this.adminBoard(slug, caller);
    for (const column of board['columns'] as Record<string, unknown>[])
      for (const card of column['cards'] as Record<string, unknown>[])
        card['asking'] = cardQuestionState(snapshot, String(card['id'])).asking;
    return board;
  }
}

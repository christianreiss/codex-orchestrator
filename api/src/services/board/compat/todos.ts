/**
 * `project_todo_*` over the board (card #3 P5, design D7).
 *
 * A todo is a card: its id is the card number (migration 0026 kept every old
 * todo id as its card's number, and the import keeps the numbers). `done` is
 * "in the terminal lane". The wire (`ProjectTodoWire`) is the 1.0 one.
 *
 * These calls keep their 1.0 reach: a host without a native session, the
 * board module off, and a project whose 1.0 board has not been imported yet.
 * For such a project they read and write the 1.0 tables exactly as 1.0 did
 * (the next import brings the change over); every other project uses the new
 * board, attributed to `legacy:host:<id>`, without a lease of its own. A card
 * someone else holds answers `claim_busy`, as every board change does.
 */
import { randomUUID } from 'node:crypto';
import type { Json } from '../../../control-plane/commands.js';
import { mutateOwnerState, ownerRuntimeFor, type OwnerMutationContext, type OwnerRuntime } from '../../../control-plane/state/runtime.js';
import { stageProjectEvent } from '../../../control-plane/state/projects.js';
import { stageUpdate } from '../../../control-plane/state/rows.js';
import { persistAuditLog } from '../../audit-log.js';
import type { Database } from '../../../db/client.js';
import { coordProjectCards } from '../../../db/schema.js';
import { NotFoundError } from '../../../http/errors.js';
import { boardWriteCommitted } from '../contract.js';
import { BoardError } from '../errors.js';
import { stagedBoardEvents, type StagedBoardEvent } from '../feed.js';
import { applyPatch, createCard, preparePatch } from '../cards.js';
import { transitionCard } from '../transitions.js';
import { activeLease, busy, leaseLive, withShortLease } from '../leases.js';
import {
  boardColumns,
  boardCommand,
  projectBoard,
  projectBySlug,
  type BoardCommand,
  type BoardRow,
  type BoardStateView,
  type CardRow,
  type ProjectRow,
} from '../model.js';
import { legacyHostId, legacyHostPrincipal, type BoardActor } from '../principal.js';
import { boardReadiness, ensureProjectBoard } from '../provision.js';

/** The `project_todo_*` wire shape, unchanged from before the board existed. */
export interface ProjectTodoWire {
  id: number;
  project_id: number;
  title: string;
  detail: string;
  done: boolean;
  done_at: string | null;
  source_host_id: number | null;
  created_at: string | null;
  updated_at: string | null;
}

type OldCard = typeof coordProjectCards.$inferSelect;

const todoNotFound = () => new NotFoundError('Todo not found', 'todo_not_found');


const byRecency = (a: ProjectTodoWire, b: ProjectTodoWire) =>
  String(b.updated_at).localeCompare(String(a.updated_at)) || b.id - a.id;

export class ProjectTodosCompat {
  constructor(private readonly deps: { db: Database; runtime?: OwnerRuntime; now?: () => number }) {}

  private get runtime(): OwnerRuntime {
    return this.deps.runtime ?? ownerRuntimeFor(this.deps.db);
  }

  private snapshot() {
    const runtime = this.runtime;
    runtime.assertOwner();
    return runtime.state.snapshot();
  }

  private actor(hostId: number | null): BoardActor {
    return Object.freeze({
      principalId: legacyHostPrincipal(hostId),
      kind: 'host' as const,
      role: 'agent' as const,
      channel: 'compat' as const,
      display: hostId ? `Host ${hostId}` : 'Console',
    });
  }

  // ── reads ─────────────────────────────────────────────────────────────────

  /** The todos of a project: its active cards, newest change first. Never writes. */
  rowsFor(projectId: number): ProjectTodoWire[] {
    const view = this.snapshot();
    if (boardReadiness(view, projectId) === 'pending_import') return this.oldRows(view, projectId);
    let board: BoardRow;
    try {
      board = projectBoard(view, projectId);
    } catch {
      return [];
    }
    return view
      .table('boardCards')
      .by('boardId', board.id)
      .filter((card) => !card.archivedAt)
      .map((card) => this.wire(view, card))
      .sort(byRecency);
  }

  private wire(view: BoardStateView, card: CardRow): ProjectTodoWire {
    const done = view.table('boardColumns').get(card.columnId)?.kind === 'terminal';
    return {
      id: card.number,
      project_id: card.projectId,
      title: card.title,
      detail: card.description ?? '',
      done,
      done_at: done ? card.enteredColumnAt : null,
      source_host_id: card.createdById ? legacyHostId(card.createdById) : null,
      created_at: card.createdAt,
      updated_at: card.updatedAt,
    };
  }

  // ── writes ────────────────────────────────────────────────────────────────

  async create(slug: string, payload: { title: string; detail: string }, hostId: number | null): Promise<{ project: string; todo: ProjectTodoWire }> {
    return this.write(slug, hostId, 'create', {
      old: (ctx, project, now) => {
        const { board, columns } = this.oldBoard(ctx.draft, project.id);
        const column = columns.find((row) => row.isIntake === 1) ?? columns[0];
        if (!board || !column) throw new BoardError('precondition_failed', 'The previous board of this project has no lanes.');
        const number = Number(board.nextCardNumber) || 1;
        stageUpdate(ctx, 'coordProjectBoards', board.id, { nextCardNumber: number + 1, updatedAt: now });
        const id = randomUUID();
        const row = {
          id,
          projectId: project.id,
          boardId: board.id,
          columnId: column.id,
          cardNumber: number,
          title: payload.title,
          detail: payload.detail,
          labels: null,
          priority: 0,
          blockedReason: null,
          sourceTodoId: null,
          dueAt: null,
          createdByHostId: hostId,
          claimRole: null,
          claimedByHostId: null,
          claimedByUsername: null,
          claimedWorktreePath: null,
          claimedWorktreeHash: null,
          claimedAgentBusAddressId: null,
          claimClientRequestId: null,
          claimSessionId: null,
          claimBindingGeneration: null,
          claimNativeInstanceId: null,
          claimUncertaintyReason: null,
          claimedAt: null,
          claimReleasedAt: null,
          claimReleaseReason: null,
          enteredColumnAt: now,
          archivedAt: null,
          createdAt: now,
          updatedAt: now,
        } satisfies OldCard;
        ctx.draft.upsert('coordProjectCards', row as never);
        ctx.write(async (tx) => {
          await tx.insert(coordProjectCards).values(row);
        });
        stageProjectEvent(ctx, project.id, 'card', 'create', 'card', id, { card_id: id, card_number: number, title: payload.title, column: column.columnKey, via: 'todo' }, hostId);
        return this.oldWire(ctx.draft, ctx.draft.table('coordProjectCards').get(id) as OldCard);
      },
      board: (command, board) => {
        const card = createCard(command, board, { title: payload.title, ...(payload.detail ? { description: payload.detail } : {}) });
        return this.wire(command.ctx.draft, card);
      },
    });
  }

  async update(slug: string, id: number, payload: { title: string; detail: string }, hostId: number | null): Promise<{ project: string; todo: ProjectTodoWire }> {
    return this.write(slug, hostId, 'update', {
      old: (ctx, project, now) => {
        const card = this.oldCard(ctx.draft, project.id, id);
        stageUpdate(ctx, 'coordProjectCards', card.id, { title: payload.title, detail: payload.detail, updatedAt: now } as never);
        stageProjectEvent(ctx, project.id, 'card', 'update', 'card', card.id, { card_id: card.id, card_number: id, title: payload.title, via: 'todo' }, hostId);
        return this.oldWire(ctx.draft, ctx.draft.table('coordProjectCards').get(card.id) as OldCard);
      },
      board: (command, board) => {
        const card = this.card(command.ctx.draft, board, id);
        this.notHeldByOthers(command, card);
        const patch = { title: payload.title, description: payload.detail || null };
        withShortLease(command, board, card, () => applyPatch(command, board, card, preparePatch(command, board, card, patch)));
        return this.wire(command.ctx.draft, command.ctx.draft.get('boardCards', card.id)!);
      },
    });
  }

  /**
   * `done` moves the card to the terminal lane. `undone` moves only a card that
   * is there, back to intake; a card in progress already is "not done".
   */
  async setDone(slug: string, id: number, done: boolean, hostId: number | null): Promise<{ project: string; todo: ProjectTodoWire }> {
    return this.write(slug, hostId, 'done', {
      old: (ctx, project, now) => {
        const card = this.oldCard(ctx.draft, project.id, id);
        const { columns } = this.oldBoard(ctx.draft, project.id);
        const current = columns.find((row) => row.id === card.columnId);
        const isDone = current?.isTerminal === 1;
        if (done !== isDone) {
          const target = done ? columns.find((row) => row.isTerminal === 1) : (columns.find((row) => row.isIntake === 1) ?? columns[0]);
          if (target) {
            const terminal = target.isTerminal === 1;
            stageUpdate(ctx, 'coordProjectCards', card.id, {
              columnId: target.id,
              enteredColumnAt: now,
              blockedReason: target.isBlocked === 1 ? card.blockedReason : null,
              ...(terminal && card.claimedAt && !card.claimReleasedAt
                ? { claimReleasedAt: now, claimReleaseReason: 'Card reached a terminal column.' }
                : {}),
              updatedAt: now,
            } as never);
            stageProjectEvent(ctx, project.id, 'card', 'move', 'card', card.id, { card_id: card.id, card_number: id, title: card.title, from: current?.columnKey ?? null, to: target.columnKey, role: null, note: null, advisories: [] }, hostId);
          }
        }
        return this.oldWire(ctx.draft, ctx.draft.table('coordProjectCards').get(card.id) as OldCard);
      },
      board: (command, board) => {
        const view = command.ctx.draft;
        const card = this.card(view, board, id);
        const columns = boardColumns(view, board.id);
        const isDone = view.table('boardColumns').get(card.columnId)?.kind === 'terminal';
        if (done !== isDone) {
          const target = done ? columns.find((column) => column.kind === 'terminal') : columns.find((column) => column.kind === 'intake') ?? columns[0];
          if (!target)
            throw new BoardError('transition_not_allowed', 'This board has no done lane; move the card with board_card_transition.', { ids: [card.id] });
          this.notHeldByOthers(command, card);
          transitionCard(command, board, { card: card.id, expected_revision: card.revision, to: target.columnKey });
        }
        return this.wire(view, view.get('boardCards', card.id)!);
      },
    });
  }

  // ── internals ─────────────────────────────────────────────────────────────

  private async write(
    slug: string,
    hostId: number | null,
    verb: 'create' | 'update' | 'done',
    paths: {
      old: (ctx: OwnerMutationContext, project: ProjectRow, now: string) => ProjectTodoWire;
      board: (command: BoardCommand, board: BoardRow) => ProjectTodoWire;
    },
  ): Promise<{ project: string; todo: ProjectTodoWire }> {
    const runtime = this.runtime;
    const actor = this.actor(hostId);
    const nowMs = this.deps.now?.() ?? Date.now();
    let events: StagedBoardEvent[] = [];
    const result = (await mutateOwnerState(runtime, {
      kind: `board.compat.todo_${verb}`,
      payload: { slug, verb },
      prepare: (ctx) => {
        const project = projectBySlug(ctx.draft, slug);
        const now = new Date(nowMs).toISOString();
        let todo: ProjectTodoWire;
        if (boardReadiness(ctx.draft, project.id) === 'pending_import') todo = paths.old(ctx, project, now);
        else {
          const command = boardCommand(ctx, runtime, actor, nowMs);
          ensureProjectBoard(command, project);
          todo = paths.board(command, projectBoard(ctx.draft, project.id));
          events = stagedBoardEvents(ctx);
        }
        ctx.write(async (tx) =>
          persistAuditLog(tx, {
            hostId,
            action: `project.todo.${verb}`,
            details: JSON.stringify({ slug: project.slug, todo_id: todo.id }),
            createdAt: now,
            engine: null,
          }),
        );
        return { project: project.slug, todo } as unknown as Json;
      },
    })) as unknown as { project: string; todo: ProjectTodoWire };
    if (events.length) boardWriteCommitted({ actor, name: `compat.project_todo_${verb}`, events });
    return result;
  }

  private card(view: BoardStateView, board: BoardRow, id: number): CardRow {
    const card = view.table('boardCards').by('boardId', board.id).find((row) => row.number === id);
    if (!card || card.archivedAt) throw todoNotFound();
    return card;
  }

  private notHeldByOthers(command: BoardCommand, card: CardRow): void {
    const lease = activeLease(command.ctx.draft, card.id);
    if (lease && lease.holderId !== command.actor.principalId && leaseLive(command.runtime, lease, command.nowMs))
      throw busy(command, lease);
  }

  // ── the 1.0 tables (a project whose import is pending) ────────────────────

  private oldBoard(view: BoardStateView, projectId: number) {
    const board = view
      .table('coordProjectBoards')
      .by('projectId', projectId)
      .find((row) => row.slug === 'default');
    const columns = board
      ? [...view.table('coordProjectBoardColumns').all()].filter((row) => row.boardId === board.id).sort((a, b) => a.position - b.position)
      : [];
    return { board, columns };
  }

  private oldCard(view: BoardStateView, projectId: number, id: number): OldCard {
    const card = view
      .table('coordProjectCards')
      .by('projectId', projectId)
      .find((row) => Number(row.cardNumber) === id && !row.archivedAt);
    if (!card) throw todoNotFound();
    return card as unknown as OldCard;
  }

  private oldWire(view: BoardStateView, card: OldCard): ProjectTodoWire {
    const done = view.table('coordProjectBoardColumns').get(card.columnId)?.isTerminal === 1;
    return {
      id: Number(card.cardNumber),
      project_id: Number(card.projectId),
      title: card.title,
      detail: card.detail,
      done,
      done_at: done ? card.enteredColumnAt : null,
      source_host_id: card.createdByHostId === null ? null : Number(card.createdByHostId),
      created_at: card.createdAt,
      updated_at: card.updatedAt,
    };
  }

  private oldRows(view: BoardStateView, projectId: number): ProjectTodoWire[] {
    return view
      .table('coordProjectCards')
      .by('projectId', projectId)
      .filter((card) => !card.archivedAt)
      .map((card) => this.oldWire(view, card as unknown as OldCard))
      .sort(byRecency);
  }
}

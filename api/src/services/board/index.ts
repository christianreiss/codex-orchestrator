/**
 * The board service: the strict work board of a project (card #3).
 *
 * A thin facade over the op registry. Every write runs through the contract
 * (`contract.ts`): one owner command per call, keyed by the actor's principal
 * and the caller's request id, with replay, dry-run and structured errors.
 * Reads use the owner snapshot and, for bodies and history, cold SQL.
 *
 * The transports (MCP tools in `mcp-tools/board.ts`, the console routes in
 * `routes/admin/board/`) call `run`. The 1.0 tools run through `compat` and
 * `todos`. `start()` runs once at boot (`ops/board-worker.ts`).
 */
import type { Json } from '../../control-plane/commands.js';
import { ownerRuntimeFor, type OwnerRuntime } from '../../control-plane/state/runtime.js';
import type { Database } from '../../db/client.js';
import { boardWrite, writePayload, type BoardWriteOutcome } from './contract.js';
import { BoardError } from './errors.js';
import { boardOp } from './ops/registry.js';
import type { BoardActor } from './principal.js';
import type { BoardDeps, OpTier } from './ops/types.js';
import { importPendingCocoBoards, type CocoImportOutcome, type CocoImportReport } from './import-coco.js';
import { startBoardExportExpiry, sweepOrphanExports } from './export.js';
import { ImportProgress, type ImportProgressSink } from './import-progress.js';
import { ProjectCardV1 } from './compat/project-card-v1.js';
import { ProjectTodosCompat } from './compat/todos.js';
import { boardReadiness, ensureProjectBoard, importPending } from './provision.js';
import { mutateOwnerState } from '../../control-plane/state/runtime.js';
import { boardCommand, projectBySlug } from './model.js';
import { SYSTEM_ACTOR, boardActorFromMcp } from './principal.js';
import { boardDisabled, boardModuleEnabled } from './module.js';
import { isTruthyFlagValue } from '../settings.js';
import { PROJECTS_ENABLED_FLAG } from '../managed-coco-skill.js';
import { ServiceUnavailableError } from '../../http/errors.js';

export interface BoardServiceDeps {
  /** The owner-bound database handle: cold reads only, writes through the owner. */
  readonly db: Database;
  readonly runtime?: OwnerRuntime;
  /** The service clock, for tests; production uses Date.now. */
  readonly now?: () => number;
  /** Where exports are written (`<storageRoot>/board-exports`); DATA_ROOT, else /app/storage. */
  readonly storageRoot?: string;
  /** Where import runs report their steps (the admin WebSocket in production). */
  readonly progress?: ImportProgressSink;
}

export interface BoardStartOptions {
  /** Import the 1.0 boards that have no imported counterpart yet (default true). */
  readonly importOnBoot?: boolean;
  /** Failures of the import or the export sweep; they never fail the start. */
  readonly error?: (error: unknown, context: string) => void;
}

export interface BoardStarted {
  /** One entry per project the boot import tried. */
  readonly imports: readonly CocoImportOutcome[];
  close(): Promise<void>;
}

/** The 1.0 board tools the adapters serve until P8. */
export type LegacyBoardTool =
  | 'project_board_list'
  | 'project_card_create'
  | 'project_card_claim'
  | 'project_card_move'
  | 'project_card_release'
  | 'project_card_update'
  | 'project_card_get';

export class BoardService {
  constructor(private readonly deps: BoardServiceDeps) {}

  private get runtime(): OwnerRuntime {
    return this.deps.runtime ?? ownerRuntimeFor(this.deps.db);
  }

  /** The owner runtime the transports build actors against. */
  ownerRuntime(): OwnerRuntime {
    const runtime = this.runtime;
    runtime.assertOwner();
    return runtime;
  }

  private get boardDeps(): BoardDeps & { storageRoot?: string } {
    return { runtime: this.runtime, db: this.deps.db, storageRoot: this.deps.storageRoot };
  }

  /**
   * The boot hook, run once the owner has hydrated and the board serves the
   * transports (the cutover; nothing calls it before then):
   *
   *   1. imports every project whose 1.0 board has no imported counterpart,
   *      one owner command per project; a failure is recorded as the admin
   *      event `board.import_failed` and that project stays pending;
   *   2. removes export files no row names (older than an hour);
   *   3. starts the expiry sweep of `board_exports`.
   */
  async start(options: BoardStartOptions = {}): Promise<BoardStarted> {
    const runtime = this.runtime;
    const report = (context: string) => (error: unknown) => options.error?.(error, context);
    const imports =
      options.importOnBoot === false
        ? []
        : await importPendingCocoBoards(runtime, {
            nowMs: this.deps.now,
            progress: this.deps.progress,
            error: (error, project) => report(`board import of project ${project.slug}`)(error),
          });
    await sweepOrphanExports(runtime.state.snapshot(), this.deps.storageRoot, this.deps.now?.() ?? Date.now()).catch(
      report('board export orphan sweep'),
    );
    const expiry = startBoardExportExpiry(runtime, {
      storageRoot: this.deps.storageRoot,
      now: this.deps.now,
      error: report('board export expiry'),
    });
    return { imports, close: () => expiry.close() };
  }

  /**
   * Runs a registry operation. `tier`, when given, is the console route's tier:
   * an op of another tier is unknown there, so the route inventory stays truthful.
   */
  async run(name: string, actor: BoardActor, input: Record<string, unknown>, tier?: OpTier): Promise<Json | BoardWriteOutcome> {
    const op = boardOp(name);
    if (tier && op.tier !== tier) throw new BoardError('unknown_board_op', `There is no ${tier} board operation "${name}".`);
    const runtime = this.runtime;
    const nowMs = this.deps.now?.() ?? Date.now();
    if (op.kind === 'read') {
      runtime.assertOwner();
      const snapshot = runtime.state.snapshot();
      return op.run({ view: snapshot, snapshot, runtime, actor, nowMs, db: this.deps.db, progress: this.deps.progress }, input);
    }
    if (name === 'board_import_execute') return this.importWithProgress(actor, input, () => this.write_(name, op, actor, input, nowMs));
    return this.write_(name, op, actor, input, nowMs);
  }

  private write_(name: string, op: ReturnType<typeof boardOp>, actor: BoardActor, input: Record<string, unknown>, nowMs: number): Promise<BoardWriteOutcome> {
    if (op.kind !== 'write') throw new Error(`${name} is not a write`);
    const runtime = this.runtime;
    const deps = this.boardDeps;
    return boardWrite(
      runtime,
      actor,
      {
        name,
        payload: writePayload(input),
        prepare: (command) => op.prepare(this.deps.now ? { ...command, now: new Date(nowMs).toISOString(), nowMs } : command, input, deps),
      },
      { request_id: input.request_id, dry_run: input.dry_run },
    );
  }

  /** The console import of one project, reported step by step like the boot import. */
  private async importWithProgress(actor: BoardActor, input: Record<string, unknown>, run: () => Promise<BoardWriteOutcome>): Promise<BoardWriteOutcome> {
    const snapshot = this.runtime.state.snapshot();
    let project: { id: number; slug: string } | null = null;
    try {
      project = projectBySlug(snapshot, input.slug);
    } catch {
      return run();
    }
    const progress = new ImportProgress(this.deps.progress, { trigger: 'console', dryRun: input.dry_run === true, total: 1 });
    progress.started();
    progress.project(1, project);
    try {
      const outcome = await run();
      progress.result(1, project, outcome.result as unknown as CocoImportReport);
      return outcome;
    } catch (error) {
      progress.failed(1, project, error);
      throw error;
    } finally {
      progress.done();
    }
  }

  /**
   * Provisions a project's board at creation, from `project_create.board_template`:
   * `software` or `migration` (free boards with those lanes) or `evidence`.
   */
  async provisionBoard(slug: string, template: string): Promise<void> {
    const runtime = this.runtime;
    await mutateOwnerState(runtime, {
      kind: 'board.provision',
      payload: { slug, template },
      prepare: (ctx) => {
        ensureProjectBoard(boardCommand(ctx, runtime, SYSTEM_ACTOR, this.deps.now?.() ?? Date.now()), projectBySlug(ctx.draft, slug), template);
        return null;
      },
    });
  }

  /**
   * One board MCP tool call: the module switch (`board_get` answers
   * `status: "disabled"`, the rest `board_disabled`), the caller (writes need
   * the agent principal), the project's board on first use (not for a
   * dry-run), then the op.
   */
  async mcpTool(name: string, args: Record<string, unknown>, hostId: number): Promise<unknown> {
    const runtime = this.ownerRuntime();
    if (!boardModuleEnabled(runtime.state.snapshot())) {
      if (name === 'board_get') return { status: 'disabled', template: null, columns: [], derived_lanes: [] };
      throw boardDisabled();
    }
    const actor = boardActorFromMcp(runtime, hostId, { required: boardOp(name).kind === 'write' });
    if (typeof args.slug === 'string' && args.dry_run !== true) await this.ensureBoard(args.slug);
    const result = await this.run(name, actor, args);
    return name === 'board_get' ? { status: 'available', ...(result as Record<string, unknown>) } : result;
  }

  /** Whether the board tools are listed: the board and the projects module are on. */
  async toolsVisible(): Promise<boolean> {
    const snapshot = this.ownerRuntime().state.snapshot();
    return boardModuleEnabled(snapshot) && isTruthyFlagValue(snapshot.setting(PROJECTS_ENABLED_FLAG));
  }

  /**
   * One call of a 1.0 board tool over the adapters. Every tool but
   * `project_board_list` answers `project_board_disabled` while the board is off,
   * as in 1.0.
   */
  async legacyTool(name: LegacyBoardTool, args: Record<string, unknown>, hostId: number): Promise<Record<string, unknown>> {
    const compat = this.compat;
    const caller = compat.mcpCaller({ id: hostId }, args);
    if (name === 'project_board_list') return compat.listBoards(args, caller);
    if (!compat.enabled())
      throw new ServiceUnavailableError(
        'The project board is not enabled for this fleet. An operator turns it on in the console under Projects. `project_todo_*` works regardless.',
        'project_board_disabled',
      );
    switch (name) {
      case 'project_card_create':
        return compat.createCard(args, caller);
      case 'project_card_claim':
        return compat.claimCard(args, caller);
      case 'project_card_move':
        return compat.moveCard(args, caller);
      case 'project_card_release':
        return compat.releaseCard(args, caller);
      case 'project_card_update':
        return compat.updateCard(args, caller);
      case 'project_card_get':
        return compat.getCard(args, caller);
    }
  }

  /** The 1.0 board tools over this board. */
  get compat(): ProjectCardV1 {
    return (this.compat_ ??= new ProjectCardV1({ db: this.deps.db, runtime: this.deps.runtime, now: this.deps.now }));
  }
  private compat_?: ProjectCardV1;

  /** `project_todo_*` over this board, and over the 1.0 tables while a project waits for its import. */
  get todos(): ProjectTodosCompat {
    return (this.todos_ ??= new ProjectTodosCompat({ db: this.deps.db, runtime: this.deps.runtime, now: this.deps.now }));
  }
  private todos_?: ProjectTodosCompat;

  /**
   * Gives a project its default board when it has none (a system command of its
   * own); refuses a project whose 1.0 board waits for its import.
   */
  async ensureBoard(slug: unknown): Promise<void> {
    const runtime = this.runtime;
    runtime.assertOwner();
    const project = projectBySlug(runtime.state.snapshot(), slug);
    const readiness = boardReadiness(runtime.state.snapshot(), project.id);
    if (readiness === 'ready') return;
    if (readiness === 'pending_import') throw importPending(project);
    await mutateOwnerState(runtime, {
      kind: 'board.provision',
      payload: { project: project.id },
      prepare: (ctx) => {
        ensureProjectBoard(boardCommand(ctx, runtime, SYSTEM_ACTOR, this.deps.now?.() ?? Date.now()), projectBySlug(ctx.draft, slug));
        return null;
      },
    });
  }

  read(name: string, actor: BoardActor, input: Record<string, unknown>): Promise<Json> {
    return this.run(name, actor, input) as Promise<Json>;
  }

  write(name: string, actor: BoardActor, input: Record<string, unknown>): Promise<BoardWriteOutcome> {
    return this.run(name, actor, input) as Promise<BoardWriteOutcome>;
  }
}

export { BoardError } from './errors.js';
export type { BoardActor } from './principal.js';
export { BOARD_OPS, boardOp, boardOpNames } from './ops/registry.js';

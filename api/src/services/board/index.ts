/**
 * The board service: the strict work board of a project (card #3).
 *
 * A thin facade over the op registry. Every write runs through the contract
 * (`contract.ts`): one owner command per call, keyed by the actor's principal
 * and the caller's request id, with replay, dry-run and structured errors.
 * Reads use the owner snapshot and, for bodies and history, cold SQL.
 *
 * Nothing calls this service in this release; transports, the switch from
 * the 1.0 board and the call to `start()` (the import of the 1.0 boards and
 * the export expiry sweep) come with the transport package.
 */
import type { Json } from '../../control-plane/commands.js';
import { ownerRuntimeFor, type OwnerRuntime } from '../../control-plane/state/runtime.js';
import type { Database } from '../../db/client.js';
import { boardWrite, writePayload, type BoardWriteOutcome } from './contract.js';
import { BoardError } from './errors.js';
import { boardOp } from './ops/registry.js';
import type { BoardActor } from './principal.js';
import type { BoardDeps, OpTier } from './ops/types.js';
import { importPendingCocoBoards, type CocoImportOutcome } from './import-coco.js';
import { startBoardExportExpiry, sweepOrphanExports } from './export.js';

export interface BoardServiceDeps {
  /** The owner-bound database handle: cold reads only, writes through the owner. */
  readonly db: Database;
  readonly runtime?: OwnerRuntime;
  /** The service clock, for tests; production uses Date.now. */
  readonly now?: () => number;
  /** Where exports are written (`<storageRoot>/board-exports`); DATA_ROOT, else /app/storage. */
  readonly storageRoot?: string;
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

export class BoardService {
  constructor(private readonly deps: BoardServiceDeps) {}

  private get runtime(): OwnerRuntime {
    return this.deps.runtime ?? ownerRuntimeFor(this.deps.db);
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
      return op.run({ view: snapshot, snapshot, runtime, actor, nowMs, db: this.deps.db }, input);
    }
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

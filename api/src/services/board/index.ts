/**
 * The board service: the strict work board of a project (card #3).
 *
 * A thin facade over the op registry. Every write runs through the contract
 * (`contract.ts`): one owner command per call, keyed by the actor's principal
 * and the caller's request id, with replay, dry-run and structured errors.
 * Reads use the owner snapshot and, for bodies and history, cold SQL.
 *
 * Nothing calls this service in this release; transports and the switch from
 * the 1.0 board come with the transport package.
 */
import type { Json } from '../../control-plane/commands.js';
import { ownerRuntimeFor, type OwnerRuntime } from '../../control-plane/state/runtime.js';
import type { Database } from '../../db/client.js';
import { boardWrite, writePayload, type BoardWriteOutcome } from './contract.js';
import { BoardError } from './errors.js';
import { boardOp } from './ops/registry.js';
import type { BoardActor } from './principal.js';
import type { BoardDeps, OpTier } from './ops/types.js';

export interface BoardServiceDeps {
  /** The owner-bound database handle: cold reads only, writes through the owner. */
  readonly db: Database;
  readonly runtime?: OwnerRuntime;
  /** The service clock, for tests; production uses Date.now. */
  readonly now?: () => number;
}

export class BoardService {
  constructor(private readonly deps: BoardServiceDeps) {}

  private get runtime(): OwnerRuntime {
    return this.deps.runtime ?? ownerRuntimeFor(this.deps.db);
  }

  private get boardDeps(): BoardDeps {
    return { runtime: this.runtime, db: this.deps.db };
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

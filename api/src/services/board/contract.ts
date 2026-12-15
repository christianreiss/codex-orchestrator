/**
 * The write contract of every board operation (design D2).
 *
 * One write is one owner command: `mutateOwnerState` keyed by the actor's
 * principal and the caller's `request_id`. The command receipt is the
 * idempotency record:
 *
 *   - the same request id with the same payload returns the stored result,
 *     marked `replayed: true`, and has no second effect;
 *   - the same request id with another payload fails with `command_id_conflict`;
 *   - a result purged by retention fails with `command_result_expired`;
 *   - a refused write throws before anything commits and leaves the id unused.
 *
 * The executor does not say whether it replayed. Each stored result therefore
 * carries the owner revision its command ran at (`command_revision`, epoch and
 * sequence); the revision this call's `prepare` saw differs, or `prepare` never
 * ran, exactly when the result is a replay.
 *
 * `dry_run` runs the same `prepare` on a discarded draft (`ownerDryRun`): no
 * receipt, row, event, lease or effect remains and the request id stays unused.
 * Every refusal must therefore happen in `prepare`, never inside a `ctx.write`
 * callback, or dry-run and commit would disagree.
 */
import type { Json } from '../../control-plane/commands.js';
import { mutateOwnerState, type OwnerMutationContext, type OwnerRuntime } from '../../control-plane/state/runtime.js';
import { ownerDryRun } from '../../control-plane/state/dry-run.js';
import { BoardError, fieldError } from './errors.js';
import { plannedEvents, stagedBoardEvents, type PlannedBoardEvent, type StagedBoardEvent } from './feed.js';
import { boardCommand, type BoardCommand } from './model.js';
import type { BoardActor } from './principal.js';
import { identityRequired } from './principal.js';

export const REQUEST_ID = /^[A-Za-z0-9._:-]{8,64}$/;

export interface BoardWriteOutcome<T extends Json = Json> {
  result: T;
  replayed: boolean;
  dry_run: boolean;
  request_id: string | null;
  planned_events?: PlannedBoardEvent[];
}

export function checkRequestId(value: unknown): string {
  if (value === undefined || value === null || value === '')
    throw new BoardError('request_id_required', 'Every board write needs a request_id (idempotency key).', {
      fieldErrors: [
        fieldError(
          'request_id',
          'required',
          'Required.',
          'Send a unique request_id (for example a UUID) and reuse it unchanged when you retry the same intent.',
        ),
      ],
    });
  if (typeof value !== 'string' || !REQUEST_ID.test(value))
    throw new BoardError('validation_failed', 'request_id must be 8 to 64 characters of A-Z, a-z, 0-9 and ._:-', {
      fieldErrors: [fieldError('request_id', 'format', 'Invalid format.')],
    });
  return value;
}

export interface BoardWrite<T extends Json> {
  /** Operation name; the command kind is `board.<name>`. */
  readonly name: string;
  /** What the receipt digest covers: the operation input without request_id and dry_run. */
  readonly payload: Json;
  readonly prepare: (command: BoardCommand) => T | Promise<T>;
}

/** A board write that committed (not a replay, not a dry-run): what the transports publish. */
export interface CommittedBoardWrite {
  readonly actor: BoardActor;
  /** The operation, or `compat.<tool>` for a 1.0 adapter. */
  readonly name: string;
  readonly events: readonly StagedBoardEvent[];
}
type CommitListener = (write: CommittedBoardWrite) => void;
let commitListener: CommitListener | null = null;

/** The transport package registers one listener (WebSocket events); `null` removes it. */
export function setBoardCommitListener(listener: CommitListener | null): void {
  commitListener = listener;
}

/** Reports a committed write; a failing listener never fails the write that already committed. */
export function boardWriteCommitted(write: CommittedBoardWrite): void {
  try {
    commitListener?.(write);
  } catch {
    /* publishing is best effort after the commit */
  }
}

interface Stored {
  result: Json;
  command_revision: { epoch: string; sequence: string };
}

/** Runs one board write under the contract, or its dry-run. */
export async function boardWrite<T extends Json>(
  runtime: OwnerRuntime,
  actor: BoardActor,
  write: BoardWrite<T>,
  options: { request_id?: unknown; dry_run?: unknown },
): Promise<BoardWriteOutcome<T>> {
  if (actor.role === 'read' || actor.kind === 'host')
    throw identityRequired('This caller may read the board but not write to it.');
  if (options.dry_run !== undefined && typeof options.dry_run !== 'boolean')
    throw new BoardError('validation_failed', 'dry_run is true or false.', {
      fieldErrors: [fieldError('dry_run', 'format', 'Must be a boolean.')],
    });
  if (options.dry_run === true) {
    // The request id is optional on a dry-run, but a malformed one is still refused.
    const requestId = options.request_id === undefined || options.request_id === null ? null : checkRequestId(options.request_id);
    const run = await ownerDryRun(runtime, (ctx) => write.prepare(boardCommand(ctx, runtime, actor)));
    return {
      result: run.result,
      replayed: false,
      dry_run: true,
      request_id: requestId,
      planned_events: plannedEvents(run.context),
    };
  }
  const requestId = checkRequestId(options.request_id);
  let seen: { epoch: string; sequence: bigint } | undefined;
  let events: StagedBoardEvent[] = [];
  const stored = (await mutateOwnerState(runtime, {
    principal: actor.principalId,
    id: requestId,
    kind: `board.${write.name}`,
    payload: write.payload,
    prepare: async (ctx: OwnerMutationContext) => {
      seen = ctx.revision;
      const result = await write.prepare(boardCommand(ctx, runtime, actor));
      events = stagedBoardEvents(ctx);
      return {
        result,
        command_revision: { epoch: ctx.revision.epoch, sequence: ctx.revision.sequence.toString() },
      } satisfies Stored as unknown as Json;
    },
  })) as unknown as Stored;
  const revision = stored.command_revision;
  const replayed = !seen || revision.epoch !== seen.epoch || revision.sequence !== seen.sequence.toString();
  if (!replayed) boardWriteCommitted({ actor, name: write.name, events });
  return { result: stored.result as T, replayed, dry_run: false, request_id: requestId };
}

/** Removes the contract fields from an operation input, leaving what the receipt digest covers. */
export function writePayload(input: Record<string, unknown>): Json {
  const { request_id: _r, dry_run: _d, ...rest } = input;
  return JSON.parse(JSON.stringify(rest)) as Json;
}

import type { OutboxIntent } from '../commands.js';
import type { PersistenceTransaction } from '../persistence.js';
import { withOwnerCommandContext, type OwnerMutationContext, type OwnerRuntime } from './runtime.js';

export interface OwnerDryRun<T> {
  readonly result: T;
  /** The discarded context; domain code may read what it staged on it (planned events). */
  readonly context: OwnerMutationContext;
  /** SQL writes the command would have run. */
  readonly writes: number;
  /** Durable effects the command would have enqueued. */
  readonly effects: readonly OutboxIntent[];
}

/**
 * Runs a command's `prepare` (a bare function or an `OwnerMutation`, whose
 * other fields it ignores) against a draft of the current snapshot and throws
 * the draft away: nothing is sealed, published, written or enqueued, and no
 * receipt is reserved, so the request id stays unused.
 *
 * It runs outside the executor queue on the immutable snapshot, so a dry-run
 * never waits behind or delays a real command. Its answer is faithful only when
 * every refusal happens in `prepare` against the draft. A domain check inside a
 * `ctx.write` callback never runs here, and a dry-run would accept what the
 * real command refuses. Keep all validation in `prepare`.
 */
export async function ownerDryRun<T>(
  runtime: OwnerRuntime,
  mutation: ((context: OwnerMutationContext) => T | Promise<T>) | { prepare(context: OwnerMutationContext): T | Promise<T> },
): Promise<OwnerDryRun<T>> {
  const prepare = typeof mutation === 'function' ? mutation : (context: OwnerMutationContext) => mutation.prepare(context);
  runtime.assertOwner();
  const snapshot = runtime.state.snapshot();
  const draft = runtime.state.begin(snapshot.revision);
  let writes = 0;
  const effects: OutboxIntent[] = [];
  const context: OwnerMutationContext = {
    persistence: 'durable',
    snapshot,
    draft,
    revision: { epoch: snapshot.revision.epoch, sequence: snapshot.revision.sequence + 1n },
    write(_operation: (tx: PersistenceTransaction) => Promise<unknown>) {
      writes++;
    },
    effect(intent: OutboxIntent) {
      effects.push(structuredClone(intent));
    },
  };
  const result = await withOwnerCommandContext(runtime, () => prepare(context));
  return { result, context, writes, effects };
}

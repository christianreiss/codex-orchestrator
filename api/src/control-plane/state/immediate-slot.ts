import { runningTurnSince } from '../../services/agent-activity.js';
import { receiverState } from '../../services/agent-receiver-state.js';
import { ownerPresence, type LiveAttachment } from '../presence.js';
import type { StateRow } from './catalog.js';
import type { OwnerRuntime } from './runtime.js';
import type { OwnerStateSnapshot } from './store.js';

/** An insertion into an idle session starts a turn; its first report follows within this time. */
const TURN_START_GRACE_MS = 30_000;
type Session = Readonly<StateRow<'agentSessions'>>;
type Message = Pick<StateRow<'agentBusMessages'>, 'id' | 'targetAddressId' | 'deliveryClass'>;

/**
 * When each connected receiver last took an immediate delivery, and the turn it was in.
 * Volatile like the attachment itself: after a reconnect the server no longer knows.
 */
const inserted = new WeakMap<LiveAttachment, { at: number; turn: string | null }>();
function attachment(runtime: OwnerRuntime, session: Session): LiveAttachment | undefined {
  const generation = receiverState(session.receiver)?.generation;
  return ownerPresence(runtime)
    .session(session.id, session.bindingGeneration, 'receiver')
    .find((value) => value.scope.receiver_generation === generation);
}
export function noteImmediateInsertion(runtime: OwnerRuntime, session: Session | undefined): void {
  const live = session && attachment(runtime, session);
  if (live) inserted.set(live, { at: Date.now(), turn: runningTurnSince(session.activity) });
}

/**
 * Whether the server knows that the running turn of `session` has no immediate insertion
 * left for `message`: one was taken in this turn, or another message is ahead of it for
 * the only one. Unknown counts as free; the receiver decides (feedback 0cf753ef).
 */
export function immediateSlotSpent(
  runtime: OwnerRuntime,
  snapshot: OwnerStateSnapshot,
  session: Session,
  message?: Message,
): boolean {
  const since = runningTurnSince(session.activity);
  if (!since) return false;
  const live = attachment(runtime, session),
    last = live && inserted.get(live);
  if (last && (last.turn ? last.turn === since : last.at >= Date.parse(since) - TURN_START_GRACE_MS)) return true;
  return (
    !!message &&
    snapshot.messages
      .by('targetAddressId', message.targetAddressId)
      .some(
        (other) =>
          other.id !== message.id &&
          other.deliveryTiming === 'immediate' &&
          ['queued', 'leased', 'accepted'].includes(other.status) &&
          (other.deliveryClass === 'coordination' || message.deliveryClass !== 'coordination'),
      )
  );
}

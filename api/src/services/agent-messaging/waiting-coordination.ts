import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { nowIso } from '../../util/timestamp.js';

/**
 * Coordination still queued for the sender in the conversation it just wrote to:
 * a busy turn takes one immediate insertion, so later messages wait without a
 * sign and the two sides' answers cross (feedback 7ca4c81e). Reading with
 * agent_wait acknowledges nothing, so a message stays counted until it is
 * delivered; `last_sequence` tells a sender whether it has read that far.
 */
export function waitingCoordinationFields(
  snapshot: OwnerStateSnapshot,
  conversationId: string,
  senderAddressId: string,
  /** The message a reply answers; its sender has evidently read it. */
  answeredId?: string,
): { waiting_coordination?: { count: number; after: number; last_sequence: number }; waiting_hint?: string } {
  const now = nowIso();
  const sequences = snapshot.messages
    .by('conversationId', conversationId)
    .filter(
      (row) =>
        row.targetAddressId === senderAddressId &&
        row.id !== answeredId &&
        row.deliveryClass === 'coordination' &&
        row.expiresAt > now &&
        (row.status === 'queued' ||
          // Bundled into a digest that has not been presented yet.
          (row.status === 'batched' && !!row.digestId && snapshot.messages.get(row.digestId)?.status === 'queued')),
    )
    .map((row) => row.sequence);
  if (!sequences.length) return {};
  const after = Math.min(...sequences) - 1;
  return {
    waiting_coordination: { count: sequences.length, after, last_sequence: Math.max(...sequences) },
    waiting_hint: `Coordination to you is still queued in this conversation. Unless you have read it, read it now with agent_wait (this conversation_id, after ${after}); reading does not acknowledge it.`,
  };
}

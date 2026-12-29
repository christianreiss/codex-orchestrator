/** Full-content presentation, never semantic coalescing or work acceptance. */

import { type AgentBusMessage } from '../../db/schema.js';

export const PEER_BATCH_MAX_BYTES = 12_000;
export const PEER_BATCH_MAX_ENTRIES = 20;
export const PEER_BATCH_STALE_MS = 60_000;

/** Only an ordinary negotiated drain may present old immediate information in
 * a batch. Fresh/causal immediate delivery keeps its independent active lane. */
export function peerBatchTimingEligible(
  row: Pick<AgentBusMessage, 'kind' | 'deliveryTiming' | 'createdAt' | 'relatedWorkId'>,
  includeStaleImmediate = false,
  now = Date.now(),
): boolean {
  return (row.deliveryTiming ?? 'after_turn') === 'after_turn' ||
    (includeStaleImmediate && row.kind !== 'presence_notice' &&
      row.deliveryTiming === 'immediate' && !row.relatedWorkId &&
      Date.parse(row.createdAt) <= now - PEER_BATCH_STALE_MS);
}

/**
 * Coordination that waited for the next insertion into one busy turn and may share it.
 * Session-bound server notices and work-linked messages keep their own delivery.
 */
export function immediateBatchEligible(
  row: Pick<AgentBusMessage, 'kind' | 'deliveryTiming' | 'deliveryClass' | 'relatedWorkId'>,
): boolean {
  return row.deliveryTiming === 'immediate' && row.deliveryClass === 'coordination' &&
    ['message', 'reply'].includes(row.kind) && !row.relatedWorkId;
}

export type NewerQueued = { count: number; highest_sequence: number } | null;

/** Advisory snapshot for one presentation entry: queued, unexpired messages to
 * the same target in its conversation with a higher sequence that the
 * presentation does not own. They keep individual delivery (work, results,
 * attempted or fresh immediate rows), so the reader learns that newer
 * coordination exists before acting on the older entry. */
export function newerQueued(
  entry: { conversationId: string; sequence: number },
  outside: ReadonlyArray<{ conversationId: string; sequence: number }>,
): NewerQueued {
  let count = 0,
    highest = 0;
  for (const row of outside)
    if (row.conversationId === entry.conversationId && row.sequence > entry.sequence) {
      count++;
      highest = Math.max(highest, row.sequence);
    }
  return count ? { count, highest_sequence: highest } : null;
}

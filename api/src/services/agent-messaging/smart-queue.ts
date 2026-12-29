/** Durable presentation policy; it never merges work executions or changes authority. */

import { z } from 'zod';
import { type AgentBusAddress, type AgentBusMessage } from '../../db/schema.js';
import type { Env } from '../../env.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { ConflictError, ValidationError } from '../../http/errors.js';
import { ENGINE_EXTERNAL, isEngine } from '../../util/engine.js';
import { receiverState } from '../agent-receiver-state.js';

export const queuePolicySchema = z.object({
  delivery_timing: z.enum(['immediate', 'after_turn']).optional(),
  delivery_class: z.enum(['information', 'progress', 'notice', 'coordination']).optional(),
  coalesce_key: z.string().trim().min(1).max(128).optional(),
  related_work_id: z.guid().optional(),
});
export type QueuePolicy = z.infer<typeof queuePolicySchema>;
export const DIGEST_MAX_BYTES = 8192;
export const DIGEST_MAX_ENTRIES = 20;

export function queuePolicy(input: QueuePolicy | undefined, work = false) {
  const v = queuePolicySchema.parse(input ?? {});
  const deliveryClass = v.delivery_class ?? 'information';
  const deliveryTiming = v.delivery_timing ?? 'after_turn';
  if (work && deliveryTiming === 'immediate') throw new ValidationError('Work cannot be delivered during an active turn');
  if (v.coalesce_key && !['progress', 'notice'].includes(deliveryClass))
    throw new ValidationError('Only progress and notices can be coalesced');
  if (work && (deliveryClass !== 'information' || v.coalesce_key || v.related_work_id))
    throw new ValidationError('Work requests cannot be condensed or routed as coordination');
  return { deliveryClass, deliveryTiming, coalesceKey: v.coalesce_key ?? null, relatedWorkId: v.related_work_id ?? null };
}
export function smartQueueAllowed(env: Env, hostId: number, receiver: unknown): boolean {
  if (peerBatchAllowed(env, receiver)) return true;
  const allowed =
    env.CXX_QUEUE_DELIVERY_V1_HOST_IDS?.split(',')
      .map((x) => x.trim())
      .filter(Boolean) ?? [];
  return (
    env.CXX_QUEUE_DELIVERY_V1_ENABLED === true &&
    (!allowed.length || allowed.includes(String(hostId))) &&
    !!receiver &&
    typeof receiver === 'object' &&
    (receiver as { queue_delivery_v1?: boolean }).queue_delivery_v1 === true
  );
}
/** Full-content batching is negotiated independently of preview-only smart digests. */
export function peerBatchAllowed(env: Env, receiver: unknown): boolean {
  return env.CXX_PEER_BATCH_V1_ENABLED !== false && !!receiver && typeof receiver === 'object' &&
    (receiver as { peer_batch_v1?: boolean }).peer_batch_v1 === true;
}

export function assertQueuePolicyReplay(message: AgentBusMessage, policy: ReturnType<typeof queuePolicy>) {
  if (
    (message.deliveryTiming ?? 'after_turn') !== policy.deliveryTiming ||
    (message.deliveryClass ?? 'information') !== policy.deliveryClass ||
    (message.coalesceKey ?? null) !== policy.coalesceKey ||
    (message.relatedWorkId ?? null) !== policy.relatedWorkId
  )
    throw new ConflictError(
      'Client message ID was already used with different delivery metadata',
      'agent_messaging_idempotency_conflict',
    );
}

/** Event totals a new keyed update inherits from the pending rows it replaces. */
export function coalescedEventStats(
  replaced: Array<Pick<AgentBusMessage, 'eventCount' | 'eventFirstAt' | 'createdAt'>>,
  now: string,
) {
  let eventCount = 1;
  let eventFirstAt = now;
  for (const m of replaced) {
    eventCount += Number(m.eventCount ?? 1);
    const first = m.eventFirstAt ?? m.createdAt;
    if (first < eventFirstAt) eventFirstAt = first;
  }
  return { eventCount, eventFirstAt, eventLastAt: now };
}

/** Immediate delivery cannot admit work or presentation aggregates in parallel. */
export function isImmediateInformation(
  row: Pick<AgentBusMessage, 'kind' | 'workKind' | 'deliveryTiming' | 'deliveryClass'>,
  immediateClaimNotice = false,
): boolean {
  return row.deliveryTiming === 'immediate' && !row.workKind &&
    (['message', 'reply', 'publication'].includes(row.kind) ||
      (immediateClaimNotice && row.kind === 'presence_notice' && row.deliveryClass === 'coordination'));
}

/**
 * Travels inside an immediate delivery, so the turn it lands in knows that the
 * slot is spent (feedback 7ca4c81e). Costs context on every such delivery.
 */
export const BUSY_TURN_HINT =
  'Later immediate messages of this busy turn are not inserted; they stay queued. Read them with agent_wait (conversation_id, after = last sequence you saw).';

/**
 * Whether the recipient takes `immediate` mail as such. An external REST client
 * (`/external/v1`, engine `external`) has no native turn: its poll fetches every
 * message as it comes, so immediate is what it always gets (feedback bc801c25).
 */
export function receivesImmediately(engine: string | null | undefined, receiver: unknown): boolean {
  return engine === ENGINE_EXTERNAL || receiverState(receiver)?.delivery_timing_v1 === true;
}

/** Effective timing is current eligibility policy, never proof of native acceptance. */
export function deliveryTimingReceipt(requested: string | undefined, capable: boolean) {
  const timing = requested ?? 'after_turn';
  return { requested_delivery_timing: timing, effective_delivery_timing: timing === 'immediate' && !capable ? null : timing,
    timing_fallback_reason: timing === 'immediate' && !capable ? 'receiver_capability_missing' : null };
}

/**
 * The timing receipt for a stored message's recipient. Without a session, or while only
 * the relay's own headless run is bound, a relay brings the mail in a turn of its own:
 * `immediate` then arrives as `after_turn` does, not never (feedback 8acc34eb).
 */
export function targetTimingReceipt(
  snapshot: OwnerStateSnapshot,
  target: Pick<AgentBusAddress, 'engine' | 'currentSessionId'> | undefined,
  requested: string | undefined,
) {
  const session = target?.currentSessionId ? snapshot.sessions.get(target.currentSessionId) : undefined;
  const capable = !!target?.currentSessionId && receivesImmediately(target.engine, session?.receiver);
  if (requested === 'immediate' && !capable && isEngine(target?.engine) &&
      (!target?.currentSessionId || session?.invocationKind === 'peer_delivery'))
    return { requested_delivery_timing: requested, effective_delivery_timing: 'after_turn', timing_fallback_reason: 'relay_delivery' };
  return deliveryTimingReceipt(requested, capable);
}

/** Freeze per-request policy values while preserving legacy default replay hashes. */
export function captureQueuePolicy(input: QueuePolicy | undefined): QueuePolicy | undefined {
  if (!input) return undefined;
  const captured = { ...input };
  if (captured.delivery_timing === 'after_turn') delete captured.delivery_timing;
  for (const key of Object.keys(captured) as Array<keyof QueuePolicy>) if (captured[key] === undefined) delete captured[key];
  return Object.keys(captured).length ? captured : undefined;
}

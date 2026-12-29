import { mutateOwnerState, type OwnerMutationContext, type OwnerRuntime } from '../../control-plane/state/runtime.js';
import { stageUpdate } from '../../control-plane/state/rows.js';
import { requireOwnedMessaging, ownedAddress } from '../../control-plane/state/messaging.js';
import { nowIso } from '../../util/timestamp.js';
import type { Cancellation } from './owned-cancel.js';
import { NotFoundError } from '../../http/errors.js';
import { AGENT_MESSAGING_DEFAULT_TTL_SECONDS } from './constants.js';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { agentBusMessages, agentFreshStartGrants, type AgentBusMessage } from '../../db/schema.js';
import type { Database } from '../../db/client.js';
import { ConflictError, ValidationError } from '../../http/errors.js';
const shortText = (limit: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(limit)
    .refine((v) => Buffer.byteLength(v, 'utf8') <= limit);
export const taskResultSchema = z
  .object({
    status: z.enum(['succeeded', 'failed', 'blocked', 'unknown']),
    summary: shortText(4096),
    evidence: z
      .array(z.object({ description: shortText(500), reference: shortText(2048) }).strict())
      .max(20)
      .optional(),
  })
  .strict();
export type TaskResult = z.infer<typeof taskResultSchema>;
export const unknownTaskResult: TaskResult = {
  status: 'unknown',
  summary: 'Transport completed without an explicit task result.',
};

/** Explain terminal ambiguity without granting a new acceptance or execution. */
export function taskNotAcceptedError(
  message: Pick<AgentBusMessage, 'status' | 'cancelRequestedAt'>,
  fallback: string,
  cancellation?: Cancellation,
): ConflictError {
  if (message.cancelRequestedAt) {
    const reason = cancellation?.fields.cancel_reason;
    return new ConflictError(
      `Work was ${cancellation?.phrase ?? 'canceled'} (state: ${message.status}). ${reason ? `Cancellation reason: ${reason}. ` : ''}Do not continue, reaccept or rerun this work. This call stored nothing and delivered nothing.`,
      'agent_task_result_canceled',
      { state: message.status, cancel_reason: null, ...cancellation?.fields },
    );
  }
  return new ConflictError(
    message.status === 'ambiguous'
      ? 'Work is ambiguous and cannot accept progress or a new result. Read agent_message_get, then report measured outcome and evidence to the original requester with agent_send (or to the operator if unavailable). The original request stays ambiguous; do not reaccept or rerun it. See docs/interface-api.md#reconciling-ambiguous-work.'
      : fallback,
    'agent_task_result_not_accepted',
  );
}

/**
 * Settled `dead` work stays out of RAM after a restart (`workingSetPredicate`), but the
 * fresh-start queue lists it from MySQL. Read it back so the operator can act on it.
 */
async function freshStartCandidate(
  context: OwnerMutationContext,
  db: Pick<Database, 'select'>,
  messageId: string,
) {
  let message: Omit<AgentBusMessage, 'contentEnc' | 'forwardedEnc' | 'lastErrorEnc'> | undefined = context.draft.table('agentBusMessages').get(messageId);
  if (!message) {
    const [cold] = await db.select().from(agentBusMessages).where(eq(agentBusMessages.id, messageId)).limit(1);
    if (cold) {
      context.draft.upsert('agentBusMessages', cold);
      message = cold;
    }
  }
  if (!message) throw new NotFoundError('Message not found', 'agent_messaging_message_not_found');
  if (message.kind === 'schedule' || !message.workKind)
    throw new ValidationError('Fresh-start grants apply only to ordinary work');
  return message;
}

export async function approveOwnedFreshStart(
  runtime: OwnerRuntime,
  db: Pick<Database, 'select'>,
  messageId: string,
  version: number,
  reason: string,
  actor: string,
) {
  return mutateOwnerState(runtime, {
    kind: 'message.fresh_start_approve',
    payload: { messageId, version, reason, actor },
    authorize: requireOwnedMessaging,
    prepare: async (context) => {
      const message = await freshStartCandidate(context, db, messageId);
      const target = ownedAddress(context.draft.view(), message.targetAddressId),
        existing = context.draft.table('agentFreshStartGrants').get(message.id);
      if (
        existing?.executionVersion === version + 1 &&
        message.executionVersion === version + 1 &&
        existing.reason === reason &&
        existing.approvedBy === actor
      )
        return { grant: existing, hostId: target.hostId, engine: target.engine };
      if (message.executionVersion !== version)
        throw new ConflictError('Message changed; retrieve it again', 'agent_execution_version_conflict');
      if (
        !['dead', 'ambiguous'].includes(message.status) ||
        message.lastErrorCode !== 'native_transcript_missing'
      )
        throw new ConflictError(
          'A missing native transcript must be confirmed first',
          'agent_fresh_start_not_blocked',
        );
      if (existing)
        throw new ConflictError(
          'This message already used its replacement grant',
          'agent_fresh_start_already_granted',
        );
      const now = nowIso(),
        grant = {
          messageId: message.id,
          targetAddressId: target.id,
          bindingGeneration: target.bindingGeneration,
          executionVersion: version + 1,
          reason,
          approvedBy: actor,
          consumedClaimId: null,
          createdAt: now,
          consumedAt: null,
        };
      context.draft.upsert('agentFreshStartGrants', grant);
      context.write(async (tx) => {
        await tx.insert(agentFreshStartGrants).values(grant);
      });
      stageUpdate(context, 'agentBusMessages', message.id, {
        executionContractVersion: 2,
        executionVersion: version + 1,
        status: 'queued',
        attempts: 0,
        expiresAt: new Date(Date.parse(now) + AGENT_MESSAGING_DEFAULT_TTL_SECONDS * 1000).toISOString(),
        nextAttemptAt: now,
        leaseOwner: null,
        leaseUntil: null,
        claimId: null,
        relayGeneration: null,
        ownerInstanceId: null,
        deliverySessionId: null,
        acceptedAt: null,
        completedAt: null,
        deadAt: null,
        ambiguousAt: null,
        expiredAt: null,
        canceledAt: null,
        taskResultStatus: null,
        lastErrorCode: null,
        updatedAt: now,
      });
      return { grant, hostId: target.hostId, engine: target.engine };
    },
  });
}

/**
 * The other way out of the fresh-start queue: the operator decides the work is not
 * worth a replacement session. It is canceled, never deleted, so its identity and
 * `native_transcript_missing` stay readable; no grant is written, so nothing can run it.
 */
export async function discardOwnedFreshStart(
  runtime: OwnerRuntime,
  db: Pick<Database, 'select'>,
  messageId: string,
  version: number,
  actor: string,
) {
  return mutateOwnerState(runtime, {
    kind: 'message.fresh_start_discard',
    payload: { messageId, version, actor },
    authorize: requireOwnedMessaging,
    prepare: async (context) => {
      const message = await freshStartCandidate(context, db, messageId);
      // Repeating a discard that already landed answers the same, so a lost response is safe to retry.
      if (
        message.status === 'canceled' &&
        message.lastErrorCode === 'native_transcript_missing' &&
        message.executionVersion === version
      )
        return { message_id: message.id, status: message.status, discarded_at: message.canceledAt };
      if (message.executionVersion !== version)
        throw new ConflictError('Message changed; retrieve it again', 'agent_execution_version_conflict');
      if (!['dead', 'ambiguous'].includes(message.status) || message.lastErrorCode !== 'native_transcript_missing')
        throw new ConflictError(
          'Only work waiting for a fresh-start approval can be discarded',
          'agent_fresh_start_not_blocked',
        );
      if (context.draft.table('agentFreshStartGrants').get(message.id))
        throw new ConflictError(
          'This message already used its replacement grant',
          'agent_fresh_start_already_granted',
        );
      const now = nowIso();
      stageUpdate(context, 'agentBusMessages', message.id, {
        status: 'canceled',
        cancelRequestedAt: message.cancelRequestedAt ?? now,
        canceledAt: now,
        leaseOwner: null,
        leaseUntil: null,
        updatedAt: now,
      });
      return { message_id: message.id, status: 'canceled', discarded_at: now };
    },
  });
}

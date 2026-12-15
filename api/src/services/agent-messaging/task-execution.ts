import { mutateOwnerState, type OwnerRuntime } from '../../control-plane/state/runtime.js';
import { stageUpdate } from '../../control-plane/state/rows.js';
import { requireOwnedMessaging, ownedAddress } from '../../control-plane/state/messaging.js';
import { nowIso } from '../../util/timestamp.js';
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
  cancelReason?: string | null,
): ConflictError {
  if (message.cancelRequestedAt)
    return new ConflictError(
      `Work was canceled (state: ${message.status}). ${cancelReason ? `Cancellation reason: ${cancelReason}. ` : ''}Do not continue, reaccept or rerun this work.`,
      'agent_task_result_canceled',
      { state: message.status, cancel_reason: cancelReason ?? null },
    );
  return new ConflictError(
    message.status === 'ambiguous'
      ? 'Work is ambiguous and cannot accept progress or a new result. Read agent_message_get, then report measured outcome and evidence to the original requester with agent_send (or to the operator if unavailable). The original request stays ambiguous; do not reaccept or rerun it. See docs/interface-api.md#reconciling-ambiguous-work.'
      : fallback,
    'agent_task_result_not_accepted',
  );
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
      let message = context.draft.table('agentBusMessages').get(messageId);
      if (!message) {
        // Settled `dead` work stays out of RAM after a restart (`workingSetPredicate`), but
        // the fresh-start queue lists it from MySQL. Read it back so it can be approved.
        const [cold] = await db.select().from(agentBusMessages).where(eq(agentBusMessages.id, messageId)).limit(1);
        if (cold) {
          context.draft.upsert('agentBusMessages', cold);
          message = cold;
        }
      }
      if (!message) throw new NotFoundError('Message not found', 'agent_messaging_message_not_found');
      const target = ownedAddress(context.draft.view(), message.targetAddressId),
        existing = context.draft.table('agentFreshStartGrants').get(message.id);
      if (message.kind === 'schedule' || !message.workKind)
        throw new ValidationError('Fresh-start grants apply only to ordinary work');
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

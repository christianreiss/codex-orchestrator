import { conversationMetadata } from './views.js';
import { NotFoundError, ValidationError } from '../../http/errors.js';
import type { OwnerMutationContext, OwnerRuntime } from '../../control-plane/state/runtime.js';
import { mutateOwnerState } from '../../control-plane/state/runtime.js';
import { stageUpdate } from '../../control-plane/state/rows.js';
import { ownedBridge } from '../../control-plane/state/messaging.js';
import { normalizeUuid } from './normalize.js';

/** agent_bus_conversations.cancel_reason is VARCHAR(255), which counts characters. */
export const CANCEL_REASON_MAX_CHARS = 255;

/** Trim a cancel reason, default an empty one, and refuse one that the column cannot hold. */
export function normalizeCancelReason(reason: unknown, fallback: string): string {
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (!text) return fallback;
  if ([...text].length > CANCEL_REASON_MAX_CHARS)
    throw new ValidationError(`reason must be at most ${CANCEL_REASON_MAX_CHARS} characters`, { param: 'reason' });
  return text;
}

/** Revoke delivery without erasing the identity of work that may have started. */
export function stageCancelOwnedConversation(
  ctx: OwnerMutationContext,
  id: string,
  by: string,
  reason: string,
  now: string,
) {
  const row = ctx.draft.table('agentBusConversations').get(id);
  if (!row) throw new NotFoundError('Conversation not found', 'agent_messaging_conversation_not_found');
  let canceled = 0,
    uncertain = 0;
  if (row.status !== 'canceled')
    stageUpdate(ctx, 'agentBusConversations', id, {
      status: 'canceled',
      canceledBy: by,
      cancelReason: reason,
      canceledAt: now,
      updatedAt: now,
    });
  for (const message of ctx.draft.table('agentBusMessages').by('conversationId', id)) {
    if (!['queued', 'leased', 'accepted', 'batched', 'reboot_hold'].includes(message.status)) continue;
    const offered = ['leased', 'accepted', 'reboot_hold'].includes(message.status);
    stageUpdate(ctx, 'agentBusMessages', message.id, {
      status: offered ? 'ambiguous' : 'canceled',
      cancelRequestedAt: now,
      canceledAt: now,
      ...(offered ? { ambiguousAt: now } : {}),
      leaseUntil: null,
      lastErrorCode: 'conversation_canceled',
      updatedAt: now,
      ...(!offered ? { leaseOwner: null, claimId: null, relayGeneration: null, ownerInstanceId: null } : {}),
    });
    canceled++;
    if (offered) uncertain++;
  }
  return {
    conversation_id: id,
    status: 'canceled',
    conversation: conversationMetadata(ctx.draft.table('agentBusConversations').get(id)!),
    canceled_messages: canceled - uncertain,
    ambiguous_messages: uncertain,
    uncertain_deliveries: uncertain,
  };
}
export async function cancelOwnedConversation(
  runtime: OwnerRuntime,
  id: string,
  by: string,
  reason: string,
  participant?: { sessionId: string; token: string },
) {
  const conversationId = normalizeUuid(id, 'conversation_id'),
    note = normalizeCancelReason(reason, 'Canceled');
  return mutateOwnerState(runtime, {
    kind: 'messaging.conversation.cancel',
    payload: { id: conversationId, by, reason: note },
    authorize: (s) => {
      if (participant) {
        const session = ownedBridge(s, participant.sessionId, participant.token).session,
          row = s.table('agentBusConversations').get(conversationId);
        if (!row || ![row.addressAId, row.addressBId].includes(session.agentBusAddressId ?? ''))
          throw new NotFoundError('Conversation not found', 'agent_messaging_conversation_not_found');
      }
    },
    prepare: (ctx) =>
      JSON.parse(
        JSON.stringify(stageCancelOwnedConversation(ctx, conversationId, by, note, new Date().toISOString())),
      ),
  });
}

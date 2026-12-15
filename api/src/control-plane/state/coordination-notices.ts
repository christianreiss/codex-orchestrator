import { assertHeadlessPrompt } from '../../services/headless-prompt.js';
import { randomUUID } from 'node:crypto';
import { agentBusConversations } from '../../db/schema.js';
import { ApiError } from '../../http/errors.js';
import type { Keyring } from '../../security/keyring.js';
import { encrypt } from '../../security/secret-box.js';
import { newQueuedMessage } from '../../services/agent-messaging/views.js';
import type { StateRow } from './catalog.js';
import type { OwnerMutationContext } from './runtime.js';
import { ownedAddress } from './messaging.js';
import { stageQueuedMessage, stageServerAddress } from './messages.js';

export interface CoordinationNoticeOptions {
  roomQuestion?: boolean;
  expiresAt?: string;
  clientMessageId?: string;
  deliveryClass?: 'notice' | 'coordination' | 'progress';
  deliveryTiming?: 'immediate' | 'after_turn';
  ttlSeconds?: number;
  /** Lets the staging service find its own notices again; inert for coordination mail. */
  coalesceKey?: string;
  /** The caller's clock, when its own bookkeeping must compare against the notice. */
  at?: string;
}

/** Stage the exact notice and its delivery binding with the caller's mutation. */
export function stageCoordinationNotice(
  ctx: OwnerMutationContext,
  keyring: Keyring,
  session: StateRow<'agentSessions'>,
  content: string,
  options: CoordinationNoticeOptions = {},
): string | undefined {
  assertHeadlessPrompt(session.engine, content);
  if (!session.agentBusAddressId || session.endedAt) return;
  const target = ctx.draft.table('agentBusAddresses').get(session.agentBusAddressId);
  if (
    !target ||
    target.currentSessionId !== session.id ||
    target.bindingGeneration !== session.bindingGeneration
  )
    return;
  try {
    ownedAddress(ctx.draft.view(), target.id);
  } catch (error) {
    if (error instanceof ApiError && [403, 404, 423].includes(error.status)) return;
    throw error;
  }
  const now = options.at ?? new Date().toISOString(),
    sender = stageServerAddress(ctx, now),
    conversationId = randomUUID(),
    messageId = randomUUID();
  const conversation = {
    id: conversationId,
    addressAId: sender.id,
    addressBId: target.id,
    createdByAddressId: sender.id,
    nextSequence: 2,
    status: 'open',
    lastActivityAt: now,
    canceledBy: null,
    cancelReason: null,
    canceledAt: null,
    createdAt: now,
    updatedAt: now,
  };
  ctx.draft.upsert('agentBusConversations', conversation);
  ctx.write(async (tx) => tx.insert(agentBusConversations).values(conversation));
  stageQueuedMessage(ctx, {
    ...newQueuedMessage({
      id: messageId,
      conversationId,
      sequence: 1,
      sender,
      senderSessionId: null,
      target,
      kind: options.roomQuestion ? 'message' : 'presence_notice',
      deliveryClass: options.roomQuestion ? 'coordination' : (options.deliveryClass ?? 'notice'),
      deliveryTiming: options.deliveryTiming,
      content,
      contentEnc: encrypt(content, keyring),
      clientMessageId: options.clientMessageId ?? randomUUID(),
      expiresAt:
        options.expiresAt ?? new Date(Date.parse(now) + (options.ttlSeconds ?? 86400) * 1000).toISOString(),
      now,
    }),
    coalesceKey: options.coalesceKey ?? null,
    targetSessionId: session.id,
    targetBindingGeneration: target.bindingGeneration,
  });
  return messageId;
}

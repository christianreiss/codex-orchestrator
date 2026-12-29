import { deliveryTimingReceipt, captureQueuePolicy, receivesImmediately } from './smart-queue.js';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { agentBusMessages } from '../../db/schema.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../http/errors.js';
import type { Keyring } from '../../security/keyring.js';
import { decrypt, encrypt } from '../../security/secret-box.js';
import { nowIso, isoOffsetSeconds } from '../../util/timestamp.js';
import { wsPublisher } from '../../ws/publisher.js';
import type { Json } from '../../control-plane/commands.js';
import { mutateOwnerState, type OwnerRuntime } from '../../control-plane/state/runtime.js';
import { ownedAddress, ownedBridge, ownedRelay } from '../../control-plane/state/messaging.js';
import { stageUpdate } from '../../control-plane/state/rows.js';
import { stageQueuedMessage } from '../../control-plane/state/messages.js';
import { assertOwnedHousekeeping } from '../../control-plane/state/session-lifecycle.js';
import { ownedAddressPresence, ownedDeliveryHintContext } from '../../control-plane/state/presence-notices.js';
import {
  assertQueuePolicyReplay,
  coalescedEventStats,
  queuePolicy,
  type QueuePolicy,
} from './smart-queue.js';
import {
  adoptLateReceipt,
  assertOwnedDelivery,
  replacedReceiptError,
  stageReplacedReceipt,
  stageConferenceCharge,
  stageConferenceSettlement,
  stageOwnedTaskResult,
  ownedTaskResultReceipt,
  type OwnedMessage,
} from './owned-delivery.js';
import {
  jsonRecord,
  normalizeMessageBody,
  normalizeMessageTtl,
  normalizeOptionalText,
  normalizeUuid,
} from './normalize.js';
import { messageForParticipant, messageMetadata, newQueuedMessage } from './views.js';
import { deliveryReceiptFields } from './presence-feedback.js';
import { waitingCoordinationFields } from './waiting-coordination.js';
import { SERVER_ADDRESS_ID } from './groups.js';
import { TERMINAL_MESSAGE_STATUSES } from './constants.js';
import { stageConferenceInviteOutcome } from './conference-protocol.js';
import {
  conversationCancellation,
  replyCanceledError,
  stageCancelNoticeWithdrawal,
  suppressedDelivery,
  type Cancellation,
} from './owned-cancel.js';
import { taskNotAcceptedError, unknownTaskResult, type TaskResult } from './task-execution.js';

export type ReplyActor =
  | { kind: 'session'; id: string; token: string }
  | { kind: 'relay'; id: string; token: string };
export interface OwnedReplyInput {
  content: string;
  clientMessageId: string;
  ttlSeconds?: number | null;
  claimId?: string;
  taskResult?: TaskResult;
  queue?: QueuePolicy;
  deliverySessionId?: string | null;
  upstreamSessionId?: string | null;
}
const json = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;

/** 422 texts shared with the unbound SQL reply path in `agent-messaging.ts`. */
export const TASK_RESULT_CLAIM_REQUIRED =
  'Task result requires the accepted delivery claim; pass the claim_id of this delivery';
export const TASK_RESULT_NOT_WORK =
  'Task result requires claimed work, and this message is not work: only messages sent with agent_request (kind request) or a schedule create work. A plain agent_send message cannot carry a task result; reply without task_result, or ask the sender to resend it with agent_request';

/**
 * A work reply without `claim_id`, explained from the work's own state.
 *
 * One text for every case misled recipients (feedback 1d137cb5, 2026-12-08):
 * a busy peer that read a still-queued request with agent_message_get, or that
 * had already finished it with agent_task_result, was told only that a
 * delivery claim was missing, gave up on task_result and sent a plain message.
 * Canceled and ambiguous work keep their own guidance. Codes stay stable.
 */
export function workReplyClaimMissing(
  parent: Pick<OwnedMessage, 'id' | 'status' | 'acceptedAt' | 'taskResultStatus' | 'cancelRequestedAt' | 'conversationId'>,
  hasResult: boolean,
  cancellation?: Cancellation,
): ConflictError | ValidationError {
  if (parent.cancelRequestedAt || parent.status === 'ambiguous')
    return taskNotAcceptedError(parent, 'Work replies require the accepted delivery claim', cancellation);
  const followUp = `send any follow-up or correction to the requester with agent_send in the same conversation (conversation_id ${parent.conversationId}), naming message ${parent.id}`;
  if (parent.taskResultStatus)
    return new ConflictError(
      `Work ${parent.id} is already finished with the durable result ${parent.taskResultStatus}; it takes no further reply or result, and nothing was sent. Read it with agent_message_get. To add anything, ${followUp}.`,
      'agent_task_result_conflict',
      { state: parent.status, task_result_status: parent.taskResultStatus },
    );
  if (!parent.acceptedAt && ['queued', 'leased'].includes(parent.status))
    return new ConflictError(
      `Work ${parent.id} has not been delivered to you yet (state: ${parent.status}). Reading it with agent_message_get does not accept it, so no reply or result can be stored, and nothing was sent. Your receiver delivers it at your next turn boundary (agent_request defaults to after_turn); while it is still queued you can accept it now with agent_accept (its message_id and a new stable claim_id). Then finish it with agent_task_result or agent_reply with task_result. Do not redo work you already did; report its measured outcome then.`,
      'agent_task_result_not_accepted',
      { state: parent.status },
    );
  if (parent.status !== 'accepted')
    return taskNotAcceptedError(
      parent,
      `Work ${parent.id} was never accepted and is now ${parent.status}; it takes no reply or result. If you did any of it, ${followUp}.`,
    );
  const recover = ` Your cxx-agent MCP adds the claim by message_id only while the process that received this delivery still holds it; this call came without one (for example from another process or after the MCP server restarted). Pass the claim_id of the original delivery if you have it. Otherwise do not rerun the work: ${followUp} with its measured outcome.`;
  return hasResult
    ? new ValidationError(TASK_RESULT_CLAIM_REQUIRED + '.' + recover)
    : taskNotAcceptedError(parent, 'Work replies require the accepted delivery claim.' + recover);
}

/** Only the caller's explicit class signals a question. Completed receipts remain replayable. */
export function assertWorkReplyIntent(status: string, result: TaskResult | undefined, queue?: QueuePolicy) {
  if (status === 'accepted' && !result && queue?.delivery_class === 'coordination')
    throw new ValidationError(
      'For a question on accepted work, use agent_send to the requester with the same conversation_id and delivery_class coordination. To finish the work, include an explicit task_result.',
      { param: 'task_result' },
    );
}

export async function replyOwnedMessage(
  db: Database,
  runtime: OwnerRuntime,
  keyring: Keyring,
  actor: ReplyActor,
  parentMessageId: string,
  input: OwnedReplyInput,
): Promise<Record<string, unknown>> {
  input = { ...input, queue: captureQueuePolicy(input.queue) };
  const parentId = normalizeUuid(parentMessageId, 'message_id'),
    clientMessageId = normalizeUuid(input.clientMessageId, 'client_message_id'),
    content = normalizeMessageBody(input.content),
    ttl = normalizeMessageTtl(input.ttlSeconds);
  const claimId = input.claimId ? normalizeUuid(input.claimId, 'claim_id') : null,
    upstream = normalizeOptionalText(input.upstreamSessionId, 255),
    deliverySessionId = input.deliverySessionId
      ? normalizeUuid(input.deliverySessionId, 'delivery_session_id')
      : null;
  const first = runtime.state.snapshot();
  const session = actor.kind === 'session' ? ownedBridge(first, actor.id, actor.token).session : null,
    relay = actor.kind === 'relay' ? ownedRelay(first, actor.id, actor.token).relay : null;
  const leaseOwner = relay ? `relay:${relay.id}:${relay.generation}` : `session:${actor.id}`;
  if (session && !session.agentBusAddressId)
    throw new ConflictError('Agent session has no messaging address', 'agent_messaging_address_missing');
  let created = false,
    targetForValidation: string | undefined;
  const result = (await mutateOwnerState(runtime, {
    kind: 'messaging.reply',
    principal: relay ? leaseOwner : `agent:${session!.agentBusAddressId}`,
    id: clientMessageId,
    payload: json({
      parentId,
      clientMessageId,
      content,
      ttl,
      claimId,
      taskResult: input.taskResult ?? null,
      queue: input.queue ?? null,
      deliverySessionId,
      upstream,
    }),
    authorize(snapshot) {
      if (relay) {
        if (ownedRelay(snapshot, actor.id, actor.token).relay.generation !== relay.generation)
          throw new ConflictError('Relay generation changed', 'agent_messaging_lease_lost');
      } else ownedBridge(snapshot, actor.id, actor.token, { generation: session!.bindingGeneration });
      if (targetForValidation) ownedAddress(snapshot, targetForValidation);
    },
    async prepare(ctx) {
      const snapshot = ctx.snapshot;
      let parent: OwnedMessage | undefined = snapshot.messages.get(parentId);
      if (!parent) {
        const [old] = await db
          .select()
          .from(agentBusMessages)
          .where(eq(agentBusMessages.id, parentId))
          .limit(1);
        parent = old;
      }
      const senderId = session?.agentBusAddressId ?? parent?.targetAddressId;
      if (!parent || !senderId || parent.targetAddressId !== senderId)
        throw new NotFoundError('Message not found', 'agent_messaging_message_not_found');
      const sender = ownedAddress(snapshot, senderId),
        target = snapshot.addresses.get(parent.senderAddressId);
      if (!target)
        throw new NotFoundError('Message participant not found', 'agent_messaging_address_not_found');
      // The server sends these too, and an operator conversation would not help.
      if (parent.kind === 'presence_notice')
        throw new ConflictError(
          'Presence notices are informational and cannot be replied to',
          'agent_messaging_presence_notice_reply',
        );
      if (target.id === SERVER_ADDRESS_ID)
        throw new ConflictError(
          'Server publications are informational; use the operator portal conversation to respond',
          'agent_messaging_server_publication_reply',
        );
      if (
        session &&
        (sender.currentSessionId !== session.id || sender.bindingGeneration !== session.bindingGeneration)
      )
        throw new ConflictError('Agent address binding changed', 'agent_messaging_binding_stale');
      if (relay) {
        const username =
          jsonRecord(relay.capabilities)?.host_daemon === true
            ? `${sender.username}:daemon`
            : sender.username;
        if (sender.hostId !== relay.hostId || username !== relay.username)
          throw new ForbiddenError(
            'Relay does not own this delivery address',
            'agent_messaging_relay_target_mismatch',
          );
      }
      let policy = queuePolicy(input.taskResult ? { ...input.queue, delivery_class: 'coordination' } : input.queue);
      if (
        (relay && (parent.workKind || parent.deliveryClass === 'coordination')) ||
        (!input.queue && parent.deliveryClass === 'coordination')
      )
        policy = { ...policy, deliveryClass: 'coordination' };
      if (input.taskResult && !parent.workKind) throw new ValidationError(TASK_RESULT_NOT_WORK);
      if (parent.workKind && !claimId)
        throw workReplyClaimMissing(
          parent,
          !!input.taskResult,
          conversationCancellation(snapshot, parent.conversationId),
        );
      if (
        !parent.workKind &&
        parent.attempts > 0 &&
        !['completed', 'digested', 'superseded'].includes(parent.status) &&
        !claimId
      )
        throw new ConflictError(
          'A delivered message requires its current claim; use send for a new follow-up',
          'agent_messaging_lease_lost',
        );
      let late = false;
      if (relay && claimId) {
        const now = nowIso(),
          receipt = await adoptLateReceipt(db, ctx, parent, claimId, relay, now);
        if (receipt.replaced) {
          stageReplacedReceipt(ctx, parent, parent.workKind ? (input.taskResult ?? null) : null, keyring, now);
          return { replaced: true };
        }
        ({ message: parent, late } = receipt);
      }
      if (claimId) assertOwnedDelivery(snapshot, parent, claimId, leaseOwner, relay?.generation ?? null, late);
      const canceledAccepted = !!parent.cancelRequestedAt && !!parent.acceptedAt;
      if (
        relay &&
        (!claimId || (!['leased', 'accepted', 'completed'].includes(parent.status) && !canceledAccepted))
      )
        throw new ConflictError(
          'Message lease is no longer owned by this delivery',
          'agent_messaging_lease_lost',
        );
      const progress = !!parent.workKind && !input.taskResult && policy.deliveryClass === 'progress';
      if (progress && parent.status !== 'accepted')
        throw taskNotAcceptedError(
          parent,
          'Progress replies require accepted, unfinished work',
          conversationCancellation(snapshot, parent.conversationId),
        );
      const now = nowIso();
      // The work's recorded outcome. The reply row never carries one, so its
      // message.task_result_status stays null (feedback 706ceff7).
      let recorded: Json | undefined;
      if (parent.workKind && !progress) {
        if (session) assertWorkReplyIntent(parent.status, input.taskResult, input.queue);
        const report = stageOwnedTaskResult(ctx, parent, input.taskResult ?? unknownTaskResult, keyring, now);
        recorded = ownedTaskResultReceipt(ctx, parent, report, now);
        if (parent.status !== 'completed')
          stageUpdate(ctx, 'agentBusMessages', parent.id, {
            status: canceledAccepted ? parent.status : 'completed',
            taskResultStatus: report.status,
            completedAt: parent.completedAt ?? now,
            leaseUntil: null,
            updatedAt: now,
          });
        if (canceledAccepted) stageCancelNoticeWithdrawal(ctx, parent, now);
        // A canceled conversation grants no new delivery. Keep the exact late
        // result as durable bookkeeping without reopening or executing work.
        if (
          canceledAccepted &&
          snapshot.table('agentBusConversations').get(parent.conversationId)?.status !== 'open'
        ) {
          return () =>
            json({
              message: messageMetadata(ctx.draft.table('agentBusMessages').get(parent!.id)!, sender, target),
              result_recorded: true,
              task_result: recorded!,
              ...suppressedDelivery(conversationCancellation(snapshot, parent!.conversationId), report.status, true),
            });
        }
      }
      const [existing] = await db
        .select()
        .from(agentBusMessages)
        .where(
          relay
            ? and(
                eq(agentBusMessages.replyToMessageId, parent.id),
                eq(agentBusMessages.senderAddressId, sender.id),
              )
            : and(
                eq(agentBusMessages.senderAddressId, sender.id),
                eq(agentBusMessages.clientMessageId, clientMessageId),
              ),
        )
        .limit(1);
      if (existing) {
        if (!relay) assertQueuePolicyReplay(existing, policy);
        if (
          existing.targetAddressId !== target.id ||
          existing.conversationId !== parent.conversationId ||
          existing.replyToMessageId !== parent.id ||
          existing.kind !== 'reply' ||
          decrypt(existing.contentEnc, keyring) !== content
        )
          throw new ConflictError(
            'Client message ID was already used with different content',
            'agent_messaging_idempotency_conflict',
          );
        return json({
          message: messageForParticipant(existing, content, sender, target),
          ...(recorded ? { task_result: recorded } : {}),
        });
      }
      ownedAddress(snapshot, target.id);
      targetForValidation = target.id;
      if (policy.relatedWorkId) {
        let related = snapshot.messages.get(policy.relatedWorkId);
        if (!related) {
          const [old] = await db
            .select()
            .from(agentBusMessages)
            .where(eq(agentBusMessages.id, policy.relatedWorkId))
            .limit(1);
          related = old;
        }
        if (!related || related.targetAddressId !== target.id || !related.workKind)
          throw new NotFoundError(
            'Related work does not belong to this recipient',
            'agent_messaging_message_not_found',
          );
      }
      const conversation = ctx.draft.table('agentBusConversations').get(parent.conversationId);
      if (
        !conversation ||
        ![conversation.addressAId, conversation.addressBId].includes(sender.id) ||
        ![conversation.addressAId, conversation.addressBId].includes(target.id)
      )
        throw new NotFoundError('Conversation not found', 'agent_messaging_conversation_not_found');
      if (conversation.status !== 'open')
        throw replyCanceledError(conversationCancellation(snapshot, conversation.id), !!parent.workKind && !parent.taskResultStatus);
      if (claimId && !parent.workKind) {
        if (!['leased', 'accepted'].includes(parent.status))
          throw new ConflictError('Delivery lease ended', 'agent_messaging_lease_lost');
        if (parent.status === 'leased' && parent.expiresAt <= now)
          throw new ConflictError('Message expired before acceptance', 'agent_messaging_message_expired');
        stageUpdate(ctx, 'agentBusMessages', parent.id, {
          status: 'completed',
          acceptedAt: parent.acceptedAt ?? now,
          completedAt: now,
          leaseUntil: null,
          updatedAt: now,
        });
      }
      const id = randomUUID();
      const replaced =
        !relay && policy.coalesceKey && ['progress', 'notice'].includes(policy.deliveryClass)
          ? snapshot.messages
              .by('targetAddressId', target.id)
              .filter(
                (row) =>
                  row.senderAddressId === sender.id &&
                  row.status === 'queued' &&
                  !row.workKind &&
                  row.expiresAt > now &&
                  ['message', 'reply'].includes(row.kind) &&
                  row.deliveryClass === policy.deliveryClass &&
                  (row.deliveryTiming ?? 'after_turn') === policy.deliveryTiming &&
                  row.coalesceKey === policy.coalesceKey &&
                  row.relatedWorkId === policy.relatedWorkId,
              )
          : [];
      if (replaced.length) {
        const ids = replaced.map((row) => row.id);
        ctx.write(async (tx) => {
          await tx
            .update(agentBusMessages)
            .set({ supersededById: id, updatedAt: now })
            .where(
              and(
                eq(agentBusMessages.targetAddressId, target.id),
                eq(agentBusMessages.status, 'superseded'),
                inArray(agentBusMessages.supersededById, ids),
              ),
            );
        });
        for (const row of snapshot.messages.by('targetAddressId', target.id))
          if (row.status === 'superseded' && row.supersededById && ids.includes(row.supersededById))
            ctx.draft.upsert('agentBusMessages', { ...row, supersededById: id, updatedAt: now });
        for (const row of replaced)
          stageUpdate(ctx, 'agentBusMessages', row.id, {
            status: 'superseded',
            supersededById: id,
            updatedAt: now,
          });
      }
      const message = stageQueuedMessage(ctx, {
        ...newQueuedMessage({
          id,
          conversationId: conversation.id,
          sequence: conversation.nextSequence,
          sender,
          senderSessionId: session?.id ?? deliverySessionId,
          target,
          kind: 'reply',
          content,
          contentEnc: encrypt(content, keyring),
          clientMessageId,
          expiresAt: isoOffsetSeconds(ttl),
          now,
        }),
        ...policy,
        ...(replaced.length ? coalescedEventStats(replaced, now) : {}),
        replyToMessageId: parent.id,
        awaitingPresence: ownedAddressPresence(runtime, snapshot, target) === 'listening' ? 0 : 1,
      });
      if (!progress) stageConferenceSettlement(ctx, parent.id, now);
      if (relay && !progress) stageConferenceInviteOutcome(ctx, parent, now, true);
      stageConferenceCharge(ctx, conversation.id, now);
      stageUpdate(ctx, 'agentBusConversations', conversation.id, {
        nextSequence: conversation.nextSequence + 1,
        lastActivityAt: now,
        updatedAt: now,
      });
      if (relay) {
        if (
          !TERMINAL_MESSAGE_STATUSES.includes(parent.status as (typeof TERMINAL_MESSAGE_STATUSES)[number]) ||
          snapshot.messages.has(parent.id)
        )
          stageUpdate(ctx, 'agentBusMessages', parent.id, {
            deliverySessionId: deliverySessionId ?? parent.deliverySessionId,
            deliveryUpstreamSessionId: upstream ?? parent.deliveryUpstreamSessionId,
            updatedAt: now,
          });
        if (upstream) {
          assertOwnedHousekeeping(ctx, sender.hostId, sender.engine);
          stageUpdate(ctx, 'agentBusAddresses', sender.id, {
            lastUpstreamSessionId: upstream,
            continuity: 'native',
            readiness: sender.currentSessionId ? sender.readiness : 'resumable',
            lastSeenAt: now,
            updatedAt: now,
          });
        }
      }
      created = true;
      return () =>
        json({
          message: messageForParticipant(message(), content, sender, target),
          ...(recorded ? { task_result: recorded } : {}),
        });
    },
  })) as { message: Record<string, unknown>; replaced?: true; delivery_suppressed?: string };
  if (result.replaced) throw replacedReceiptError();
  // No reply exists: its message is the canceled request, and there is no delivery to describe.
  if (result.delivery_suppressed) return { ...result, created, observed_at: nowIso() };
  const current = runtime.state.snapshot(),
    message = current.messages.get(String(result.message.id)),
    sender = message && current.addresses.get(message.senderAddressId),
    target = current.addresses.get(String((result.message.target as { id?: string })?.id));
  if (message && sender && target)
    result.message = relay
      ? messageMetadata(message, sender, target)
      : messageForParticipant(message, content, sender, target);
  if (created)
    wsPublisher.publish('agent_messaging.message.changed', {
      message_id: result.message.id,
      conversation_id: result.message.conversation_id,
      status: result.message.status,
    });
  if (relay) return { ...result, created, message: result.message };
  const presence = target ? ownedAddressPresence(runtime, current, target) : 'offline';
  return {
    ...result,
    created,
    message: result.message,
    ...deliveryTimingReceipt(String(result.message.delivery_timing ?? 'after_turn'), !!target?.currentSessionId &&
      receivesImmediately(target.engine, current.sessions.get(target.currentSessionId)?.receiver)),
    ...deliveryReceiptFields(presence, target ? ownedDeliveryHintContext(runtime, current, target, presence) : {}),
    ...waitingCoordinationFields(current, String(result.message.conversation_id), session!.agentBusAddressId!, parentId),
    observed_at: nowIso(),
  };
}

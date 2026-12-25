import { connectorWorkAllowed, type ConnectorWork } from '../connectors/work.js';
import { ConnectorStore } from '../connectors/store.js';
import { deliveryTimingReceipt, captureQueuePolicy, receivesImmediately } from './smart-queue.js';
import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import {
  agentBusConversations,
  agentBusMessages,
  type AgentBusAddress,
  type AgentBusConversation,
} from '../../db/schema.js';
import { ConflictError, NotFoundError, ValidationError } from '../../http/errors.js';
import type { Keyring } from '../../security/keyring.js';
import { decrypt, encrypt } from '../../security/secret-box.js';
import { isoOffsetSeconds, nowIso } from '../../util/timestamp.js';
import { wsPublisher } from '../../ws/publisher.js';
import type { Json } from '../../control-plane/commands.js';
import { mutateOwnerState, type OwnerRuntime } from '../../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { ownedAddress, ownedBridge } from '../../control-plane/state/messaging.js';
import { translateOwnedAgent } from '../../control-plane/state/names.js';
import { stageQueuedMessage } from '../../control-plane/state/messages.js';
import { stageUpdate } from '../../control-plane/state/rows.js';
import { ownedAddressPresence, ownedDeliveryHintContext } from '../../control-plane/state/presence-notices.js';
import { openConversationFields } from './open-conversation.js';
import { deliveryReceiptFields } from './presence-feedback.js';
import { waitingCoordinationFields } from './waiting-coordination.js';
import {
  assertQueuePolicyReplay,
  coalescedEventStats,
  queuePolicy,
  type QueuePolicy,
} from './smart-queue.js';
import { normalizeMessageBody, normalizeMessageTtl, normalizeUuid } from './normalize.js';
import { forwardedView, messageForParticipant, newQueuedMessage } from './views.js';
import { AGENT_MESSAGING_MAX_BODY_BYTES } from './constants.js';
import { SERVER_ADDRESS_ID } from './groups.js';
import type { ForwardedSnapshot } from './types.js';

export interface OwnedSendInput {
  to: string;
  content: string;
  clientMessageId: string;
  conversationId?: string | null;
  ttlSeconds?: number | null;
  kind?: 'message' | 'request';
  /** Server-only OAuth origin, never accepted from bridge request bodies. */
  connector?: ConnectorWork;
  queue?: QueuePolicy;
  /** A message the sender took part in, copied to the recipient as quoted context. */
  forwardMessageId?: string | null;
}
/** Kinds a participant may forward; server-originated rows (by kind or by the server sender) never leave their recipient. */
const FORWARDABLE_KINDS = ['message', 'request', 'reply', 'task'];
const json = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;
export function resolveOwnedRecipient(
  snapshot: OwnerStateSnapshot,
  raw: string,
  allowInactive = false,
): AgentBusAddress {
  let value = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (/^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(value)) value = `agent:${value}`;
  if (value && !value.startsWith('agent:'))
    value = String(translateOwnedAgent(snapshot, value, nowIso()).address);
  if (!value) throw new ValidationError('to is required', { param: 'to' });
  const row = snapshot.addresses
    .all()
    .find((address) => address.address === value || address.displayAlias === value);
  if (!row || (!allowInactive && (row.archivedAt || row.enabled !== 1)))
    throw new NotFoundError('Agent address not found', 'agent_messaging_address_not_found');
  return row;
}
export async function sendOwnedMessage(
  db: Database,
  runtime: OwnerRuntime,
  keyring: Keyring,
  sessionId: string,
  token: string,
  input: OwnedSendInput,
): Promise<Record<string, unknown>> {
  input = { ...input, queue: captureQueuePolicy(input.queue) };
  runtime.assertOwner();
  const first = ownedBridge(runtime.state.snapshot(), sessionId, token).session;
  if (!first.agentBusAddressId)
    throw new ConflictError('Agent session has no messaging address', 'agent_messaging_address_missing');
  const content = normalizeMessageBody(input.content),
    clientMessageId = normalizeUuid(input.clientMessageId, 'client_message_id'),
    ttlSeconds = normalizeMessageTtl(input.ttlSeconds),
    forwardId = input.forwardMessageId ? normalizeUuid(input.forwardMessageId, 'forward_message_id') : null;
  if (forwardId && (input.kind ?? 'message') !== 'message')
    throw new ValidationError('forward_message_id is accepted only on agent_send', { param: 'forward_message_id' });
  if (forwardId && input.queue?.coalesce_key)
    throw new ValidationError('A forward cannot be coalesced', { param: 'coalesce_key' });
  const requested = input.to.trim().toLowerCase();
  let created = false,
    authorizedTarget: string | undefined;
  const response = await mutateOwnerState(runtime, {
    kind: 'messaging.send',
    principal: `agent:${first.agentBusAddressId}`,
    id: clientMessageId,
    payload: json({
      to: requested,
      content,
      clientMessageId,
      conversationId: input.conversationId ?? null,
      ttlSeconds,
      kind: input.kind ?? 'message',
      queue: input.queue ?? null,
      // Only when set: the payload digest of every ordinary send stays as it
      // was, so a retry across the deploy still matches its stored receipt.
      ...(forwardId ? { forwardMessageId: forwardId } : {}),
    }),
    authorize(snapshot) {
      if(input.connector && !connectorWorkAllowed(snapshot,input.connector)) throw new ValidationError('Connector work authority changed');
      ownedBridge(snapshot, sessionId, token, { generation: first.bindingGeneration });
      if (authorizedTarget) ownedAddress(snapshot, authorizedTarget);
    },
    async prepare(context) {
      const snapshot = context.snapshot,
        session = ownedBridge(snapshot, sessionId, token).session;
      const sender = ownedAddress(snapshot, session.agentBusAddressId!);
      if (sender.currentSessionId !== session.id || sender.bindingGeneration !== session.bindingGeneration)
        throw new ConflictError('Agent address binding changed', 'agent_messaging_binding_stale');
      let policy = queuePolicy(input.queue, input.kind === 'request');
      // Immutable opening metadata and pre-owner idempotency history are cold.
      // These reads happen only for an explicit send, never as an idle probe.
      if (!input.queue && input.kind !== 'request' && input.conversationId) {
        const opening = snapshot.messages
          .by('conversationId', input.conversationId)
          .find((message) => message.sequence === 1);
        const [historical] = opening
          ? []
          : await db
              .select({ deliveryClass: agentBusMessages.deliveryClass })
              .from(agentBusMessages)
              .where(eq(agentBusMessages.conversationId, input.conversationId))
              .orderBy(asc(agentBusMessages.sequence))
              .limit(1);
        if ((opening ?? historical)?.deliveryClass === 'coordination')
          policy = { ...policy, deliveryClass: 'coordination' };
      }
      const [legacy] = await db
        .select()
        .from(agentBusMessages)
        .where(
          and(
            eq(agentBusMessages.senderAddressId, sender.id),
            eq(agentBusMessages.clientMessageId, clientMessageId),
          ),
        )
        .limit(1);
      const target =
        legacy && legacy.requestedTarget === requested
          ? snapshot.addresses.get(legacy.targetAddressId)
          : resolveOwnedRecipient(snapshot, input.to, !!legacy);
      if (!target) throw new NotFoundError('Agent address not found', 'agent_messaging_address_not_found');
      if (legacy) {
        assertQueuePolicyReplay(legacy, policy);
        if (
          legacy.targetAddressId !== target.id ||
          (input.conversationId && legacy.conversationId !== input.conversationId) ||
          legacy.replyToMessageId !== null ||
          legacy.kind !== (input.kind ?? 'message') ||
          (legacy.forwardedMessageId ?? null) !== forwardId ||
          decrypt(legacy.contentEnc, keyring) !== content
        )
          throw new ConflictError(
            'Client message ID was already used with different content',
            'agent_messaging_idempotency_conflict',
          );
        return json({
          message: { ...messageForParticipant(legacy, content, sender, target), ...forwardedView(legacy, keyring) },
        });
      }
      ownedAddress(snapshot, target.id);
      authorizedTarget = target.id;
      if (sender.id === target.id)
        throw new ValidationError('An agent cannot message itself', { param: 'to' });
      if (policy.relatedWorkId) {
        const active = snapshot.messages.get(policy.relatedWorkId);
        const [historical] = active
          ? []
          : await db
              .select({
                targetAddressId: agentBusMessages.targetAddressId,
                workKind: agentBusMessages.workKind,
              })
              .from(agentBusMessages)
              .where(eq(agentBusMessages.id, policy.relatedWorkId))
              .limit(1);
        const related = active ?? historical;
        if (!related || related.targetAddressId !== target.id || !related.workKind)
          throw new NotFoundError(
            'Related work does not belong to this recipient',
            'agent_messaging_message_not_found',
          );
      }
      let forwarded: ForwardedSnapshot | null = null;
      if (forwardId) {
        // Only a participant may forward, and the answer for a stranger is the
        // same existence-neutral 404 that agent_message_get gives.
        const [original] = await db
          .select()
          .from(agentBusMessages)
          .where(eq(agentBusMessages.id, forwardId))
          .limit(1);
        if (!original || ![original.senderAddressId, original.targetAddressId].includes(sender.id))
          throw new NotFoundError('Message not found', 'agent_messaging_message_not_found');
        if (
          !FORWARDABLE_KINDS.includes(original.kind) ||
          original.connectorGrantId ||
          original.senderAddressId === SERVER_ADDRESS_ID
        )
          throw new ValidationError('This message cannot be forwarded', { param: 'forward_message_id' });
        // The original's own body only; a nested forward is never copied on.
        const quoted = decrypt(original.contentEnc, keyring);
        if (Buffer.byteLength(content, 'utf8') + Buffer.byteLength(quoted, 'utf8') > AGENT_MESSAGING_MAX_BODY_BYTES)
          throw new ValidationError(
            `content plus the forwarded message exceeds ${AGENT_MESSAGING_MAX_BODY_BYTES} bytes`,
            { param: 'forward_message_id' },
          );
        const party = (id: string, name: string | null, engine: string) => ({
          address: snapshot.addresses.get(id)?.address ?? `agent:${id}`,
          name,
          engine,
        });
        forwarded = {
          message_id: original.id,
          sender: party(original.senderAddressId, original.senderName, original.sourceEngine),
          target: party(original.targetAddressId, original.targetName, original.targetEngine),
          kind: original.kind,
          created_at: original.createdAt,
          content: quoted,
          forwarded_by: { address: sender.address, name: sender.launchName ?? null },
        };
      }
      const now = nowIso();
      let conversation: AgentBusConversation;
      if (input.conversationId) {
        const row = snapshot
          .table('agentBusConversations')
          .get(normalizeUuid(input.conversationId, 'conversation_id'));
        if (
          !row ||
          ![row.addressAId, row.addressBId].includes(sender.id) ||
          ![row.addressAId, row.addressBId].includes(target.id)
        )
          throw new NotFoundError('Conversation not found', 'agent_messaging_conversation_not_found');
        if (row.status !== 'open')
          throw new ConflictError('Conversation is canceled', 'agent_messaging_conversation_canceled');
        conversation = row;
      } else {
        conversation = {
          id: randomUUID(),
          addressAId: sender.id,
          addressBId: target.id,
          createdByAddressId: sender.id,
          nextSequence: 1,
          status: 'open',
          lastActivityAt: now,
          canceledBy: null,
          cancelReason: null,
          canceledAt: null,
          createdAt: now,
          updatedAt: now,
        };
        context.draft.upsert('agentBusConversations', conversation);
        context.write(async (tx) => {
          await tx.insert(agentBusConversations).values(conversation);
        });
      }
      const id = randomUUID();
      const replaced =
        policy.coalesceKey && ['progress', 'notice'].includes(policy.deliveryClass)
          ? snapshot.messages
              .by('targetAddressId', target.id)
              .filter(
                (message) =>
                  message.senderAddressId === sender.id &&
                  message.status === 'queued' &&
                  !message.workKind &&
                  message.expiresAt > now &&
                  ['message', 'reply'].includes(message.kind) &&
                  message.deliveryClass === policy.deliveryClass &&
                  (message.deliveryTiming ?? 'after_turn') === policy.deliveryTiming &&
                  message.coalesceKey === policy.coalesceKey &&
                  message.relatedWorkId === policy.relatedWorkId,
              )
          : [];
      if (replaced.length) {
        const ids = new Set(replaced.map((message) => message.id));
        // Superseded ancestry is immutable cold history; flatten it in the same
        // command while mirroring any still-retained metadata in RAM.
        context.write(async (tx) => {
          await tx
            .update(agentBusMessages)
            .set({ supersededById: id, updatedAt: now })
            .where(
              and(
                eq(agentBusMessages.targetAddressId, target.id),
                eq(agentBusMessages.status, 'superseded'),
                inArray(agentBusMessages.supersededById, [...ids]),
              ),
            );
        });
        for (const old of snapshot.messages.by('targetAddressId', target.id))
          if (old.status === 'superseded' && old.supersededById && ids.has(old.supersededById))
            context.draft.upsert('agentBusMessages', { ...old, supersededById: id, updatedAt: now });
        for (const old of replaced)
          stageUpdate(context, 'agentBusMessages', old.id, {
            status: 'superseded',
            supersededById: id,
            updatedAt: now,
          });
      }
      const message = stageQueuedMessage(context, {
        ...newQueuedMessage({
          id,
          conversationId: conversation.id,
          sequence: conversation.nextSequence,
          sender,
          senderSessionId: session.id,
          target,
          kind: input.kind ?? 'message',
          content,
          contentEnc: encrypt(content, keyring),
          clientMessageId,
          expiresAt: isoOffsetSeconds(ttlSeconds),
          now,
        }),
        connectorGrantId: input.connector?.grantId ?? null,
        forwardedMessageId: forwarded?.message_id ?? null,
        forwardedEnc: forwarded ? encrypt(JSON.stringify(forwarded), keyring) : null,
        ...policy,
        ...(replaced.length ? coalescedEventStats(replaced, now) : {}),
        requestedTarget: requested,
        awaitingPresence: ownedAddressPresence(runtime, snapshot, target) === 'listening' ? 0 : 1,
      });
      stageUpdate(context, 'agentBusConversations', conversation.id, {
        nextSequence: conversation.nextSequence + 1,
        lastActivityAt: now,
        updatedAt: now,
      });
      if(input.connector) new ConnectorStore(db).put(context, `work:${id}`, 'work', input.connector, 31*86400);
      created = true;
      return () =>
        json({
          message: { ...messageForParticipant(message(), content, sender, target), ...(forwarded ? { forwarded } : {}) },
        });
    },
  });
  const result = response as { message: Record<string, unknown> };
  const current = runtime.state.snapshot(),
    message = current.messages.get(String(result.message.id));
  const sender = current.addresses.get(first.agentBusAddressId),
    target = current.addresses.get(String((result.message.target as { id?: string })?.id));
  const presence = target ? ownedAddressPresence(runtime, current, target) : 'offline';
  const forwardedBlock = result.message.forwarded;
  if (message && sender && target)
    result.message = {
      ...messageForParticipant(message, content, sender, target),
      ...(forwardedBlock ? { forwarded: forwardedBlock } : {}),
    };
  if (created)
    wsPublisher.publish('agent_messaging.message.changed', {
      message_id: result.message.id,
      conversation_id: result.message.conversation_id,
      status: result.message.status,
    });
  // Only a plain message can continue an exchange; a request is new work. The
  // send is already stored, so a failed lookup costs the hint, never the receipt.
  const openConversation =
    input.conversationId || input.kind === 'request' || input.connector || !target
      ? {}
      : await openConversationFields(db, current, {
          conversationId: String(result.message.conversation_id),
          senderAddressId: first.agentBusAddressId,
          targetAddressId: target.id,
        }).catch(() => ({}));
  return {
    created,
    ...result,
    ...openConversation,
    ...deliveryTimingReceipt(String(result.message.delivery_timing ?? 'after_turn'), !!target?.currentSessionId &&
      receivesImmediately(target.engine, current.sessions.get(target.currentSessionId)?.receiver)),
    ...deliveryReceiptFields(presence, target ? ownedDeliveryHintContext(runtime, current, target, presence, message) : {}),
    ...waitingCoordinationFields(current, String(result.message.conversation_id), first.agentBusAddressId),
    observed_at: nowIso(),
  };
}

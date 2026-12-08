import { deliveryTimingReceipt, receivesImmediately } from './smart-queue.js';
import { receiverView } from '../agent-receiver-state.js';
import { randomUUID } from 'node:crypto';
import { and, asc, eq, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { agentBusAddresses, agentBusConversations, agentBusMessages, agentSessions, type AgentBusAddress, type AgentBusMessage } from '../../db/schema.js';
import { heldWorkEvidence, isWorkMessage, type HeldWorkEvidence } from './held-work.js';
import type { Env } from '../../env.js';
import { ApiError } from '../../http/errors.js';
import type { Keyring } from '../../security/keyring.js';
import { encrypt } from '../../security/secret-box.js';
import { deriveAddressPresence, isPresent, type AgentAddressPresence } from '../agent-presence.js';
import { newQueuedMessage } from './views.js';
import type { AgentMessagingDb } from './types.js';

/** A closed claim gate older than this is named on a send receipt (feedback f2b100b0). */
export const STUCK_CLAIM_GATE_SECONDS = 120;
/** Gates that still admit a claim; `unknown` keeps reception open since cxx 0.9.162. */
const ADMITTING_CLAIM_GATES = new Set(['open', 'work_active', 'unknown']);

/** Receipt evidence beyond transport presence. Each field is set only when observed. */
export interface DeliveryHintContext {
  /** The recipient receiver's local claim gate and its age in seconds, as last reported. */
  claimGate?: { state: string; seconds: number } | null;
  /** Set only for a host-daemon helper address: whether its host has a connected daemon relay. */
  daemonRelay?: 'connected' | 'missing';
  /** Set only for a host-daemon helper whose session ended and is not a standing agent: only an operator message revives it. */
  daemonSessionEnded?: string;
  /** Set only when the new message is work and the recipient already holds other work in flight. */
  heldWork?: HeldWorkEvidence;
}

export function stuckClaimGate(gate: DeliveryHintContext['claimGate']): { state: string; seconds: number } | null {
  return gate && !ADMITTING_CLAIM_GATES.has(gate.state) && gate.seconds > STUCK_CLAIM_GATE_SECONDS ? gate : null;
}

export function deliveryHint(presence: AgentAddressPresence, context: DeliveryHintContext = {}): string {
  // One work item per recipient is in flight; a new request waits for its result (docs/smart-queue.md).
  const held = presence === 'listening' ? context.heldWork : undefined;
  if (held) return `Stored by the server; recipient is online but already holds work${held.messageId ? ` from you (${held.messageId})` : ''} for ${held.seconds}s, and only one work item runs at a time, so this request is presented only after that work's result is stored, with no deadline. For something the recipient must see now, use agent_send with delivery_class coordination, or agent_reply in an open conversation. Not yet proof of acceptance or reading.`;
  const stuck = presence === 'listening' ? stuckClaimGate(context.claimGate) : null;
  if (stuck) return `Stored by the server; recipient is online, but its local claim gate has been ${stuck.state} for ${stuck.seconds}s, so delivery waits until that gate opens. Not yet proof of acceptance or reading.`;
  if (presence === 'listening') return 'Stored by the server; recipient is online and ready to receive. Not yet proof of acceptance or reading.';
  if (presence === 'online') return 'Stored by the server; recipient is online but reception is not ready. Delivery is waiting.';
  if (presence === 'disabled') return 'Stored receipt; recipient is now disabled. Check the message status for delivery outcome.';
  if (context.daemonSessionEnded) return `Stored by the server; recipient is a host-daemon helper whose session is ${context.daemonSessionEnded}, and nothing resumes it automatically. Delivery waits until an operator sends the session a message from the console (or marks it a standing agent), or the message expires.`;
  if (context.daemonRelay === 'missing') return 'Stored by the server; recipient is an idle host-daemon helper and no daemon relay is connected on its host, so nothing can resume it now. Delivery waits until the host daemon reconnects or the message expires.';
  return 'Stored by the server; recipient is offline. Delivery is waiting; a background worker may resume the existing conversation.';
}

/** The presence part of a send/reply receipt: the hint plus the structured evidence it names. */
export function deliveryReceiptFields(presence: AgentAddressPresence, context: DeliveryHintContext = {}) {
  const stuck = presence === 'listening' ? stuckClaimGate(context.claimGate) : null;
  const daemonRelay = presence === 'offline' || presence === 'resumable' ? context.daemonRelay : undefined;
  const held = presence === 'listening' ? context.heldWork : undefined;
  return {
    recipient_presence: presence,
    ...(stuck ? { recipient_claim_gate: stuck.state, recipient_claim_gate_seconds: stuck.seconds } : {}),
    ...(held ? { recipient_held_work: { held_seconds: held.seconds, same_sender: held.sameSender,
      ...(held.messageId ? { message_id: held.messageId } : {}) } } : {}),
    ...(daemonRelay ? { recipient_daemon_relay: daemonRelay } : {}),
    ...(context.daemonSessionEnded && (presence === 'offline' || presence === 'resumable')
      ? { recipient_daemon_session: context.daemonSessionEnded } : {}),
    delivery_hint: deliveryHint(presence, context),
  };
}

/** `message` is the stored message the receipt is for; work in it is checked against work already held. */
export async function recipientSnapshot(tx: AgentMessagingDb, address: AgentBusAddress, env: Env, now = new Date(), requestedTiming?: string, message?: AgentBusMessage) {
  const [session] = address.currentSessionId
    ? await tx.select().from(agentSessions).where(eq(agentSessions.id, address.currentSessionId)).limit(1)
    : [];
  const presence = deriveAddressPresence(address, session, new Date(now.getTime() - env.AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS * 1000).toISOString(), now.getTime());
  const view = presence === 'listening' ? receiverView(session?.receiver, now.getTime()) : null;
  const claimGate = view?.claim_gate ? { state: view.claim_gate, seconds: view.claim_gate_seconds ?? 0 } : null;
  const heldWork = presence === 'listening' && message?.status === 'queued' && isWorkMessage(message)
    ? heldWorkEvidence(await tx.select().from(agentBusMessages).where(and(eq(agentBusMessages.targetAddressId, address.id),
      inArray(agentBusMessages.status, ['leased', 'accepted', 'reboot_hold']))), message, now.getTime())
    : undefined;
  const { delivery_hint, ...fields } = deliveryReceiptFields(presence, { claimGate, ...(heldWork ? { heldWork } : {}) });
  return { ...(requestedTiming === undefined ? {} : deliveryTimingReceipt(requestedTiming, !!session && receivesImmediately(address.engine, session.receiver))), ...fields, observed_at: now.toISOString(), delivery_hint };
}

/** Called under the bus gate, before FIFO selection. Session-scoped mail must never wake a replacement. */
export async function discardPresenceNotices(tx: AgentMessagingDb, now: string, targetIds?: string[]) {
  const notices = await tx.select({ id: agentBusMessages.id, targetAddressId: agentBusMessages.targetAddressId,
    targetSessionId: agentBusMessages.targetSessionId }).from(agentBusMessages).where(and(
      eq(agentBusMessages.kind, 'presence_notice'),
      inArray(agentBusMessages.status, ['queued', 'leased', 'accepted', 'batched']),
      ...(targetIds ? [inArray(agentBusMessages.targetAddressId, targetIds)] : []),
    ));
  if (!notices.length) return;
  // Lock addresses before sessions, matching claim renewal. A correlated
  // UPDATE used to acquire session S locks before address locks and deadlock.
  const addresses = await tx.select().from(agentBusAddresses)
    .where(inArray(agentBusAddresses.id, [...new Set(notices.map((n) => n.targetAddressId))]))
    .orderBy(asc(agentBusAddresses.id)).for('update');
  const sessionIds = notices.flatMap((n) => n.targetSessionId ? [n.targetSessionId] : []);
  const sessions = sessionIds.length ? await tx.select().from(agentSessions)
    .where(inArray(agentSessions.id, sessionIds)).orderBy(asc(agentSessions.id)).for('update') : [];
  const stale = notices.filter((n) => !sessions.some((s) => s.id === n.targetSessionId && !s.endedAt &&
    addresses.some((a) => a.id === n.targetAddressId && a.currentSessionId === s.id)));
  if (stale.length) await tx.update(agentBusMessages).set({ status: 'canceled', canceledAt: now,
    leaseOwner: null, leaseUntil: null, lastErrorCode: 'presence_notice_session_ended', updatedAt: now })
    .where(and(inArray(agentBusMessages.id, stale.map((n) => n.id)),
      inArray(agentBusMessages.status, ['queued', 'leased', 'accepted', 'batched'])));
}

export async function markWaitingForPresence(tx: AgentMessagingDb, targetId: string) {
  await tx.update(agentBusMessages).set({ awaitingPresence: 1 }).where(and(
    eq(agentBusMessages.targetAddressId, targetId), inArray(agentBusMessages.status, ['queued', 'leased']), ne(agentBusMessages.kind, 'presence_notice'),
  ));
}

export interface PresenceFeedbackCore {
  env: Env;
  keyring: Keyring;
  server(tx: AgentMessagingDb): Promise<AgentBusAddress>;
  assertAddressEligibleLocked(tx: AgentMessagingDb, address: AgentBusAddress): Promise<void>;
}

/** One return per recipient launch and sender launch; bus locking makes discovery and insertion atomic. */
export async function queuePresenceNotices(tx: AgentMessagingDb, sessionId: string, core: PresenceFeedbackCore) {
  const receipts: Array<{ message_id: string; conversation_id: string; status: string }> = [];
  const now = new Date();
  const [session] = await tx.select().from(agentSessions).where(eq(agentSessions.id, sessionId)).limit(1);
  if (!session?.agentBusAddressId || session.endedAt) return receipts;
  const [address] = await tx.select().from(agentBusAddresses).where(eq(agentBusAddresses.id, session.agentBusAddressId)).limit(1);
  if (!address || address.currentSessionId !== sessionId) return receipts;
  const cutoff = new Date(now.getTime() - core.env.AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS * 1000).toISOString();
  if (deriveAddressPresence(address, session, cutoff, now.getTime()) !== 'listening') return receipts;
  await core.assertAddressEligibleLocked(tx, address);
  // The worker accepts its first message before launching A. Include only that
  // launch's accepted relay delivery; unrelated accepted work is not waiting.
  const pending = await tx.select().from(agentBusMessages).where(and(
    eq(agentBusMessages.targetAddressId, address.id), eq(agentBusMessages.awaitingPresence, 1),
    gt(agentBusMessages.expiresAt, now.toISOString()), isNull(agentBusMessages.cancelRequestedAt),
    or(inArray(agentBusMessages.status, ['queued', 'leased']), and(eq(agentBusMessages.status, 'accepted'), eq(agentBusMessages.deliverySessionId, sessionId), sql`${agentBusMessages.leaseOwner} LIKE 'relay:%'`)),
  )).for('update');
  const bySender = new Map<string, typeof pending>();
  for (const message of pending) {
    const group = bySender.get(message.senderAddressId) ?? [];
    group.push(message); bySender.set(message.senderAddressId, group);
  }
  for (const [senderId, messages] of bySender) {
    const [sender] = await tx.select().from(agentBusAddresses).where(eq(agentBusAddresses.id, senderId)).limit(1);
    if (!sender?.currentSessionId) continue;
    const [senderSession] = await tx.select().from(agentSessions).where(eq(agentSessions.id, sender.currentSessionId)).limit(1);
    if (!isPresent(deriveAddressPresence(sender, senderSession, cutoff, now.getTime()))) continue;
    // Eligibility may have changed independently of transport presence. Do not
    // let a suspended sender prevent A's reception from coming back.
    try { await core.assertAddressEligibleLocked(tx, sender); } catch (error) {
      if (error instanceof ApiError && [403, 404, 423].includes(error.status)) continue;
      throw error;
    }
    const key = `${sessionId}:${senderSession!.id}`;
    const [existing] = await tx.select({ id: agentBusMessages.id }).from(agentBusMessages).where(eq(agentBusMessages.presenceNoticeKey, key)).limit(1);
    if (existing) continue;
    const server = await core.server(tx);
    const conversationId = randomUUID();
    const instant = now.toISOString();
    await tx.insert(agentBusConversations).values({ id: conversationId, addressAId: server.id, addressBId: sender.id, createdByAddressId: server.id, nextSequence: 2, status: 'open', lastActivityAt: instant, createdAt: instant, updatedAt: instant });
    const details = { address: address.address, name: address.launchName, session_id: sessionId, waiting_message_count: messages.length, waiting_message_ids: messages.slice(0, 256).map(message => message.id), message_ids_truncated: messages.length > 256, observed_at: instant };
    const content = `PRESENCE/1\n${address.launchName ?? address.address} (${address.address}) is ready to receive again; your waiting messages can now be delivered. This is an informational server presence update, not proof of acceptance or reading and not a work request. No reply required; finish with agent_listen once and yield.\n${JSON.stringify(details)}`;
    const messageId = randomUUID();
    await tx.insert(agentBusMessages).values({
      ...newQueuedMessage({ id: messageId, conversationId, sequence: 1, sender: server, senderSessionId: null, target: sender, kind: 'presence_notice', deliveryClass: 'notice', content, contentEnc: encrypt(content, core.keyring), clientMessageId: randomUUID(), expiresAt: new Date(now.getTime() + 24 * 3600_000).toISOString(), now: instant }),
      targetSessionId: senderSession!.id, presenceNoticeKey: key,
    });
    receipts.push({ message_id: messageId, conversation_id: conversationId, status: 'queued' });
  }
  // Consume this return event even when a sender was offline: it must not turn
  // into a delayed "A returned" notification on that sender's next launch.
  if (pending.length) await tx.update(agentBusMessages).set({ awaitingPresence: 0 }).where(inArray(agentBusMessages.id, pending.map(message => message.id)));
  return receipts;
}

import { type HeldWorkEvidence } from './held-work.js';
import { type AgentAddressPresence } from '../agent-presence.js';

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

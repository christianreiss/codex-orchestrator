import { AGENT_PORTAL_MAX_DELIVERY_ATTEMPTS } from '../agent-portal.js';

/** Why a canceled or dead operator message was not delivered (`agent_messages.terminal_reason`, 0166). */
export const TERMINAL_REASONS = [
  'withdrawn',
  'expired',
  'attempts_exhausted',
  'refused',
  'session_ended',
  'operator_inactive',
  'not_delivered',
] as const;
export type TerminalReason = (typeof TERMINAL_REASONS)[number];

export type DeliveryState =
  | 'queued'
  | 'waiting'
  | 'delivering'
  | 'retrying'
  | 'delivered'
  | 'read'
  | 'working'
  | 'replied'
  | 'withdrawn'
  | 'expired'
  | 'failed';
export type DeliveryReason =
  | 'session_ended'
  | 'attempts_exhausted'
  | 'refused'
  | 'operator_inactive'
  | 'not_delivered'
  | 'busy'
  | 'receiver_not_ready';

export interface DeliveryView {
  state: DeliveryState;
  reason: DeliveryReason | null;
  attempts: number;
  max_attempts: number;
  retry_at: string | null;
  waiting_for_receiver: boolean;
  accepted_at: string | null;
  read_at: string | null;
  processing_at: string | null;
  replied_at: string | null;
  updated_at: string;
}

/** The message columns the derivation reads; rows from before 0166 lack the receipt fields. */
export interface DeliveryRow {
  status: string;
  attempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  upstreamId: string | null;
  acceptedAt: string | null;
  readAt?: string | null;
  processingAt?: string | null;
  repliedAt?: string | null;
  terminalReason?: string | null;
  updatedAt: string;
}

/** The session facts the derivation needs; `listening` is the owned `portalListening` predicate. */
export interface DeliverySession {
  activeTurnId: string | null;
  listening: boolean;
}

const FAILURE_REASONS: ReadonlySet<string> = new Set<DeliveryReason>([
  'session_ended',
  'attempts_exhausted',
  'refused',
  'operator_inactive',
  'not_delivered',
]);

function state(row: DeliveryRow, session: DeliverySession): Pick<DeliveryView, 'state' | 'reason' | 'retry_at'> {
  const terminal = row.terminalReason ?? null;
  if (row.status === 'canceled' && terminal === 'withdrawn') return { state: 'withdrawn', reason: null, retry_at: null };
  if (row.status === 'canceled' && terminal === 'expired') return { state: 'expired', reason: null, retry_at: null };
  if (row.status === 'canceled' || row.status === 'dead') {
    const reason = terminal && FAILURE_REASONS.has(terminal) ? (terminal as DeliveryReason) : null;
    // A dead row from before 0166 always ran out of attempts or was refused; say the former.
    return { state: 'failed', reason: reason ?? (row.status === 'dead' && !terminal ? 'attempts_exhausted' : null), retry_at: null };
  }
  if (row.repliedAt) return { state: 'replied', reason: null, retry_at: null };
  if (row.processingAt) return { state: 'working', reason: null, retry_at: null };
  if (row.readAt) return { state: 'read', reason: null, retry_at: null };
  if (row.status === 'accepted') return { state: 'delivered', reason: null, retry_at: null };
  if (row.status === 'leased') return { state: 'delivering', reason: null, retry_at: null };
  if (row.status === 'queued' && row.attempts > 0 && row.lastError)
    return { state: 'retrying', reason: null, retry_at: row.nextAttemptAt };
  if (row.status === 'queued' && session.activeTurnId && session.activeTurnId !== row.upstreamId)
    return { state: 'waiting', reason: 'busy', retry_at: null };
  if (row.status === 'queued' && !session.listening)
    return { state: 'waiting', reason: 'receiver_not_ready', retry_at: null };
  return { state: 'queued', reason: null, retry_at: null };
}

/**
 * One operator message's delivery state, first match wins (docs/interface-api.md ›
 * "Agent snapshot and delivery"). Pure: computed at read time, never stored.
 */
export function deliveryView(row: DeliveryRow, session: DeliverySession): DeliveryView {
  return {
    ...state(row, session),
    attempts: row.attempts,
    max_attempts: AGENT_PORTAL_MAX_DELIVERY_ATTEMPTS,
    waiting_for_receiver: row.status === 'queued' && !session.listening,
    accepted_at: row.acceptedAt,
    read_at: row.readAt ?? null,
    processing_at: row.processingAt ?? null,
    replied_at: row.repliedAt ?? null,
    updated_at: row.updatedAt,
  };
}

/** A terminal delivery state never changes again. */
export function deliveryTerminal(view: Pick<DeliveryView, 'state'>): boolean {
  return ['replied', 'withdrawn', 'expired', 'failed'].includes(view.state);
}

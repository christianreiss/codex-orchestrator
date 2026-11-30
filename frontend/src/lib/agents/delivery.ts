/**
 * The delivery of an own message (port of Android domain/DeliveryMerge.kt,
 * PLAN §1.2 and §4 WA1a). The server's S6 `delivery` decides; the browser adds
 * only what the server has not confirmed yet: a request in flight ("Sending…")
 * or a definitive refusal ("Not sent"). There is no outbox and no receipt
 * reconstruction from transcript events (PLAN §0.3).
 */
import type { EventRow } from "../portal/types";
import type { DeliveryKind, DeliveryState, DeliveryView, MessageDelivery } from "./types";

const SERVER_STATES: readonly DeliveryState[] = [
  "queued", "waiting", "delivering", "retrying", "delivered", "read", "working", "replied", "withdrawn", "expired", "failed",
];

/** Always shown with glyph and word, also on older messages. */
export const alwaysLabelled = (kind: DeliveryKind) => ["withdrawn", "expired", "failed", "not_sent"].includes(kind);
/** The server still holds the message, so the operator may withdraw it (the cancel route accepts only `queued` rows). */
export const withdrawable = (kind: DeliveryKind) => ["queued", "waiting", "retrying"].includes(kind);
/** A local failure: offer "Edit" and "Discard". */
export const locallyFailed = (kind: DeliveryKind) => kind === "not_sent";
/** Nothing changes any more. */
export const terminal = (kind: DeliveryKind) => ["replied", "withdrawn", "expired", "failed", "not_sent"].includes(kind);

/**
 * One own message's delivery. [reason] is the server reason code or, for
 * `not_sent`, the local error code; [retryAt] and [since] are wall-clock ms.
 */
export interface DeliveryStatus {
  kind: DeliveryKind;
  reason: string | null;
  attempts: number;
  retryAt: number | null;
  since: number | null;
}

/** What the browser knows of a send the server has not confirmed. */
export type LocalSend = { state: "in_flight" } | { state: "rejected"; code: string | null };

const time = (value: string | null | undefined): number | null => {
  const at = value ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : null;
};

function isServerState(state: unknown): state is DeliveryState {
  return typeof state === "string" && (SERVER_STATES as readonly string[]).includes(state);
}

function asDelivery(value: unknown): DeliveryView | null {
  if (!value || typeof value !== "object") return null;
  const delivery = value as DeliveryView;
  return isServerState(delivery.state) ? delivery : null;
}

/** Maps a server S6 delivery to the vocabulary; null for a state this console does not know. */
export function serverDelivery(delivery: DeliveryView): DeliveryStatus | null {
  if (!isServerState(delivery.state)) return null;
  const kind = delivery.state;
  const since = kind === "delivered" ? delivery.accepted_at
    : kind === "read" ? delivery.read_at
      : kind === "working" ? delivery.processing_at
        : kind === "replied" ? delivery.replied_at
          : delivery.updated_at;
  return {
    kind,
    reason: delivery.reason ?? null,
    attempts: typeof delivery.attempts === "number" ? delivery.attempts : 0,
    retryAt: time(delivery.retry_at),
    since: time(since),
  };
}

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value : null);

/**
 * The freshest server delivery per message, keyed by both `message_id` and
 * `client_message_id`: the page's top-level `deliveries` (S6; they cover
 * receipts outside the event tail) and the `delivery` embedded in
 * `user_message` payloads; the later `updated_at` wins, a tie goes to the
 * page's list. Unknown states are skipped, so the next source decides.
 */
export function deliveryIndex(events: readonly EventRow[], deliveries?: readonly MessageDelivery[] | null): Map<string, DeliveryView> {
  const out = new Map<string, DeliveryView>();
  const offer = (ids: unknown[], value: unknown) => {
    const delivery = asDelivery(value);
    if (!delivery) return;
    for (const id of ids.map(text)) {
      if (!id) continue;
      const current = out.get(id);
      if (!current || (time(delivery.updated_at) ?? 0) >= (time(current.updated_at) ?? 0)) out.set(id, delivery);
    }
  };
  for (const event of events) {
    if (event.type !== "user_message") continue;
    offer([event.payload.message_id, event.payload.client_message_id], event.payload.delivery);
  }
  for (const entry of deliveries ?? []) offer([entry.message_id, entry.client_message_id], entry.delivery);
  return out;
}

/**
 * The delivery of one own message. Precedence: the server's S6 delivery (by
 * message or client id); while the server has not confirmed the message, the
 * local state; otherwise unknown (null), never a reconstruction.
 */
export function mergeDelivery(
  messageId: string | null | undefined,
  clientMessageId: string | null | undefined,
  server: ReadonlyMap<string, DeliveryView>,
  local?: LocalSend | null,
): DeliveryStatus | null {
  for (const id of [messageId, clientMessageId]) {
    const delivery = id ? server.get(id) : undefined;
    const status = delivery ? serverDelivery(delivery) : null;
    if (status) return status;
  }
  if (local?.state === "in_flight") return { kind: "sending", reason: null, attempts: 0, retryAt: null, since: null };
  if (local?.state === "rejected") return { kind: "not_sent", reason: local.code, attempts: 0, retryAt: null, since: null };
  return null;
}

/**
 * Wire and domain types of the Agents inbox and conversation (PLAN §2).
 *
 * Wire types mirror the server: S5 (`liveness`, `needs_operator`,
 * `last_operator_message`, api/src/services/agent-portal/owned.ts) and S6
 * (`delivery`, api/src/services/agent-portal/delivery-view.ts). Domain unions
 * are plain string unions, never TS `enum`, so `node --test` can strip them.
 */

/** S5 `liveness` as the server sends it. The admin snapshot sends live|offline|ended; `sleeping` comes from the daemon join. */
export type LivenessCode = "live" | "sleeping" | "offline" | "ended";

/** S5 `needs_operator.kind`. A future code still means the operator is needed. */
export type NeedsKind = "question" | "blocker" | "notice" | "attention";

/**
 * S5 `needs_operator`. For a viewer without `agent_portal.reveal_transcript`
 * the server sends only `{kind, since, severity?}`: no summary, prompt or choices.
 */
export interface NeedsOperator {
  kind: NeedsKind | (string & {});
  since: string | null;
  summary?: string | null;
  prompt_id?: string;
  prompt_version?: number;
  answer_mode?: "buttons" | "text" | "both" | (string & {});
  choices?: string[];
  severity?: string;
}

/** S6 `delivery.state`. */
export type DeliveryState =
  | "queued" | "waiting" | "delivering" | "retrying" | "delivered" | "read"
  | "working" | "replied" | "withdrawn" | "expired" | "failed";

/** S6 `delivery.reason`. */
export type DeliveryReason = "session_ended" | "attempts_exhausted" | "refused" | "operator_inactive" | "not_delivered" | "busy" | "receiver_not_ready";

/** Send errors the enqueue answers with (docs/interface-api.md › agent sessions). */
export type SendErrorCode = "agent_offline" | "agent_queue_full" | "agent_relay_not_ready" | "agent_session_finished";

/** S6 delivery object of one operator message. */
export interface DeliveryView {
  state: DeliveryState | (string & {});
  reason: DeliveryReason | (string & {}) | null;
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

/** One entry of the events page's top-level `deliveries` (S6). */
export interface MessageDelivery {
  message_id: string | null;
  client_message_id: string | null;
  delivery: DeliveryView;
}

/** S5 `last_operator_message`. */
export interface LastOperatorMessage {
  message_id: string;
  client_message_id: string | null;
  created_at: string;
  delivery: DeliveryView;
}

/** The listing class (Android `Liveness`): only `live` and `sleeping` are listed in Current. */
export type Liveness = LivenessCode;

/** How a message sent now would be handled. */
export type Sendability =
  /** Delivered at once. */
  | "now"
  /** Held by the server until the agent is free ("Busy · messages wait"). */
  | "waits"
  /** A sleeping daemon conversation resumes on the message. */
  | "wakes"
  /** An ended daemon conversation with a native transcript starts again on its host (PLAN §6 decision 8). */
  | "restarts"
  /** Offline, ended or read-only: the composer says why. */
  | "no";

/** The one state word of a row and the conversation header (vocabulary group `agent_state`). */
export type AgentState = "working" | "ready" | "busy" | "paused" | "sleeping" | "offline" | "ended";

/** Inbox sections (vocabulary group `section`). */
export type Section = "needs_you" | "working" | "ready" | "recent";

/** What a Needs-you item is about, in severity order (PLAN §1.1). */
export type NeedsYouKind = "blocker" | "question" | "not_sent" | "notice" | "attention";

/** The delivery vocabulary of an own message: two local states, then S6. */
export type DeliveryKind = "sending" | "not_sent" | "waking" | DeliveryState;

/** Per-recipient state of a room message (vocabulary group `room_recipient`). */
export type RoomRecipientState =
  | "not_reached" | "queued" | "delivering" | "delivered" | "working"
  | "answered" | "no_answer" | "expired" | "failed";

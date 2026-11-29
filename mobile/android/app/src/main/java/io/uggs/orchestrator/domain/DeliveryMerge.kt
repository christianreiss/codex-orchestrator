package io.uggs.orchestrator.domain

import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.Delivery
import io.uggs.orchestrator.core.model.DeliveryState
import io.uggs.orchestrator.core.model.MessageDelivery
import io.uggs.orchestrator.core.model.Presence
import io.uggs.orchestrator.core.model.TranscriptEvent
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.model.text
import io.uggs.orchestrator.core.time.epochMillis

/**
 * The delivery vocabulary of an own message (PLAN §1.6). The first four are local (the server has not
 * confirmed the message); the rest come from the server's S6 `delivery.state`.
 */
enum class DeliveryKind {
    Sending, Offline, NotSentRetrying, NotSent,
    Queued, Waiting, Delivering, Retrying, Delivered, Read, Working, Replied, Withdrawn, Expired, Failed;

    /** Always shown with glyph and word, also on older messages. */
    val alwaysLabelled: Boolean get() = this == Withdrawn || this == Expired || this == Failed || this == NotSent
    /** The operator may withdraw the message (server cancel route accepts only `queued`). */
    val withdrawable: Boolean get() = this == Queued || this == Waiting || this == Retrying
    /** Local failures offer "Retry now" and "Discard". */
    val locallyFailed: Boolean get() = this == NotSent || this == NotSentRetrying
    val terminal: Boolean get() = this == Replied || this == Withdrawn || this == Expired || this == Failed || this == NotSent
}

/**
 * One own message's delivery. [reason] is the server reason code (`busy`, `receiver_not_ready`,
 * `session_ended`, `attempts_exhausted`, `refused`, `operator_inactive`) or, for [DeliveryKind.NotSent],
 * the local error code; [retryAt] / [since] are wall-clock ms.
 */
data class DeliveryStatus(
    val kind: DeliveryKind,
    val reason: String? = null,
    val attempts: Int = 0,
    val retryAt: Long? = null,
    val since: Long? = null,
)

/** The outbox side of a send the server has not confirmed. */
sealed interface LocalSend {
    /** A request is in flight. */
    data object InFlight : LocalSend
    /** Waiting for the next automatic attempt ([nextAttemptAt] wall-clock ms, null: when the link returns). */
    data class Retrying(val attempts: Int, val nextAttemptAt: Long?) : LocalSend
    /** Rejected for good; [code] is the server error code, when there was one. */
    data class Rejected(val code: String?) : LocalSend
}

/** Maps a server S6 delivery to the vocabulary; null for a state this app does not know. */
fun serverDelivery(delivery: Delivery): DeliveryStatus? {
    val kind = when (delivery.state) {
        DeliveryState.Queued -> DeliveryKind.Queued
        DeliveryState.Waiting -> DeliveryKind.Waiting
        DeliveryState.Delivering -> DeliveryKind.Delivering
        DeliveryState.Retrying -> DeliveryKind.Retrying
        DeliveryState.Delivered -> DeliveryKind.Delivered
        DeliveryState.Read -> DeliveryKind.Read
        DeliveryState.Working -> DeliveryKind.Working
        DeliveryState.Replied -> DeliveryKind.Replied
        DeliveryState.Withdrawn -> DeliveryKind.Withdrawn
        DeliveryState.Expired -> DeliveryKind.Expired
        DeliveryState.Failed -> DeliveryKind.Failed
        DeliveryState.Unknown -> return null
    }
    val since = when (kind) {
        DeliveryKind.Delivered -> delivery.acceptedAt
        DeliveryKind.Read -> delivery.readAt
        DeliveryKind.Working -> delivery.processingAt
        DeliveryKind.Replied -> delivery.repliedAt
        else -> delivery.updatedAt
    }
    return DeliveryStatus(kind, delivery.reason, delivery.attempts, epochMillis(delivery.retryAt), epochMillis(since))
}

/**
 * The freshest server delivery per message, keyed by both `message_id` and `client_message_id`:
 * the page's top-level `deliveries` (S6; covers receipts outside the event tail) win over the
 * `delivery` embedded in older `user_message` payloads; between two, the later `updated_at` wins.
 */
fun deliveryIndex(events: List<TranscriptEvent>, deliveries: List<MessageDelivery>?): Map<String, Delivery> {
    val out = HashMap<String, Delivery>()
    fun offer(ids: List<String?>, delivery: Delivery?) {
        if (delivery == null || delivery.state == DeliveryState.Unknown) return
        for (id in ids.filterNotNull().filter { it.isNotBlank() }) {
            val current = out[id]
            if (current == null || (epochMillis(delivery.updatedAt) ?: 0) >= (epochMillis(current.updatedAt) ?: 0)) out[id] = delivery
        }
    }
    events.filter { it.type == "user_message" }.forEach { offer(listOf(it.messageId, it.clientMessageId), it.delivery) }
    deliveries?.forEach { offer(listOf(it.messageId, it.clientMessageId), it.delivery) }
    return out
}

/**
 * Receipt states derived from transcript events, for servers without S6 (0.x `deliveryIndex`). Receipts
 * are keyed to the instruction, never inferred from a later unrelated reply; a reply or read is durable
 * despite late transport events.
 */
fun receiptIndex(events: List<TranscriptEvent>): Map<String, String> {
    val result = mutableMapOf<String, String>()
    val ranks = mapOf("delivered" to 1, "read" to 2, "processing" to 3, "replied" to 4)
    events.forEach { event ->
        val id = event.payload.text("message_id") ?: return@forEach
        val state = when (event.type) {
            "message_accepted" -> "delivered"
            "message_read" -> "read"
            "message_processing" -> "processing"
            "assistant_message" -> "replied"
            else -> null
        }
        val current = result[id]
        if (state != null && (ranks[state] ?: 0) >= (ranks[current] ?: 0)) result[id] = state
        else if (state == null && (ranks[current] ?: 0) == 0) {
            if (event.type == "message_canceled") result[id] = if (event.payload.str("canceled_by") == "operator") "withdrawn" else "canceled"
            else if (event.type == "failed" && current == null) result[id] = "failed"
        }
    }
    return result
}

/**
 * The delivery of one own message (PLAN §1.3 #12). Precedence:
 * 1. a server S6 delivery for the message (by message or client id);
 * 2. while the server has not confirmed the message, the local outbox state ([local]);
 * 3. the 0.x receipt fallback from transcript events ([receipts]).
 *
 * [linkLive] is false while the app has no live link; a send waiting for the network then reads
 * "Sends when online". [agent] and [fresh] refine the fallback exactly as 0.x did.
 */
fun mergeDelivery(
    messageId: String?,
    clientMessageId: String?,
    server: Map<String, Delivery>,
    local: LocalSend?,
    receipts: Map<String, String>,
    agent: AgentSession?,
    fresh: Boolean,
    linkLive: Boolean,
): DeliveryStatus? {
    listOfNotNull(messageId, clientMessageId).firstNotNullOfOrNull { server[it] }?.let(::serverDelivery)?.let { return it }
    when (local) {
        LocalSend.InFlight -> return DeliveryStatus(if (linkLive) DeliveryKind.Sending else DeliveryKind.Offline)
        is LocalSend.Retrying -> return DeliveryStatus(if (linkLive) DeliveryKind.NotSentRetrying else DeliveryKind.Offline, attempts = local.attempts, retryAt = local.nextAttemptAt)
        is LocalSend.Rejected -> return DeliveryStatus(DeliveryKind.NotSent, reason = local.code)
        null -> Unit
    }
    val id = messageId ?: return null
    return when (receipts[id]) {
        "delivered" -> DeliveryStatus(DeliveryKind.Delivered)
        "read" -> DeliveryStatus(DeliveryKind.Read)
        "processing" -> DeliveryStatus(if (fresh && agent?.presence == Presence.Working && agent.activeTurnId == id) DeliveryKind.Working else DeliveryKind.Read)
        "replied" -> DeliveryStatus(DeliveryKind.Replied)
        "withdrawn" -> DeliveryStatus(DeliveryKind.Withdrawn)
        "canceled", "failed" -> DeliveryStatus(DeliveryKind.Failed)
        else -> DeliveryStatus(if (agent != null && fresh && isQueueable(agent)) DeliveryKind.Waiting else DeliveryKind.Queued)
    }
}

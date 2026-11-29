package io.uggs.orchestrator.core.model

import androidx.compose.runtime.Immutable
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

/**
 * One Portal transcript event. The payload stays free-form JSON (its shape depends on [type]);
 * read it with the null-safe accessors in `Json.kt`. A positive [cursor] identifies the event.
 */
@Immutable
@Serializable
data class TranscriptEvent(
    val cursor: Long = 0,
    val type: String = "",
    @SerialName("created_at") val createdAt: String? = null,
    val payload: JsonObject = JsonObject(emptyMap()),
) {
    /** S6 delivery of a `user_message` (the server computes it at read time). */
    val delivery: Delivery? get() = payload.obj("delivery")?.let { runCatching { AppJson.decodeFromJsonElement(Delivery.serializer(), it) }.getOrNull() }
    val messageId: String? get() = payload.text("message_id")
    val clientMessageId: String? get() = payload.text("client_message_id")
    val text: String? get() = payload.str("text")
}

/** `GET /companion/v1/agents/:id/events` (`after` cursor or `tail=1`). */
@Immutable
@Serializable
data class EventsPage(
    val events: List<TranscriptEvent> = emptyList(),
    @SerialName("next_cursor") val nextCursor: Long? = null,
    /** S6: operator messages whose delivery can still change, or changed in the last 10 min; newest first, ≤ 50. */
    val deliveries: List<MessageDelivery>? = null,
)

@Immutable
@Serializable
data class MessageDelivery(
    @SerialName("message_id") val messageId: String? = null,
    @SerialName("client_message_id") val clientMessageId: String? = null,
    val delivery: Delivery? = null,
)

/** `GET /companion/v1/search?q=&scope=all&limit=20&cursor=` (search_protocol 1; `agent_messaging.reveal_content`). */
@Immutable
@Serializable
data class SearchResponse(
    val results: List<SearchHit> = emptyList(),
    @SerialName("next_cursor") val nextCursor: String? = null,
    val truncated: Boolean = false,
)

@Immutable
@Serializable
data class SearchHighlight(val start: Int = -1, val length: Int = 0)

@Immutable
@Serializable
data class SearchHit(
    /** `room` or `direct`. */
    val scope: String? = null,
    @SerialName("conversation_key") val conversationKey: String? = null,
    @SerialName("conversation_id") val conversationId: String? = null,
    val title: String? = null,
    @SerialName("event_id") val eventId: String? = null,
    @SerialName("event_cursor") val eventCursor: Long? = null,
    @SerialName("created_at") val createdAt: String? = null,
    val actor: String? = null,
    val author: String? = null,
    val snippet: String? = null,
    val highlights: List<SearchHighlight> = emptyList(),
) {
    val isRoom: Boolean get() = scope == "room"
}

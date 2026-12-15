package io.uggs.orchestrator.domain.timeline

import io.uggs.orchestrator.core.model.NOTICE_SEVERITIES
import io.uggs.orchestrator.core.model.TranscriptEvent
import io.uggs.orchestrator.core.model.arr
import io.uggs.orchestrator.core.model.bool
import io.uggs.orchestrator.core.model.long
import io.uggs.orchestrator.core.model.objects
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.model.strings
import io.uggs.orchestrator.core.model.text
import io.uggs.orchestrator.core.time.parseInstant
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.time.Instant

/*
 * Engine-neutral chat model shared by direct Portal chats and rooms (carried from 0.x ChatDomain.kt).
 * A read-only projection of the server JSON; the timeline (ChatTimeline.kt) is built on it. The mappers
 * agree with [conversationEvents]. Pure: no Android imports.
 */

/** Which conversation a message, draft or upload belongs to. */
sealed interface ConversationKey {
    /** The per-conversation storage key (outbox, drafts, uploads): `<agentId>` or `room:<roomId>`. */
    val storageKey: String

    data class Direct(val agentId: String) : ConversationKey {
        override val storageKey get() = agentId
    }

    data class Room(val roomId: String) : ConversationKey {
        override val storageKey get() = ROOM_PREFIX + roomId
    }

    companion object {
        /** Same prefix as `data.outbox.ConversationKeys` (a 0.10.2 outbox stores these keys). */
        const val ROOM_PREFIX = "room:"
        fun fromStorageKey(key: String): ConversationKey =
            if (key.startsWith(ROOM_PREFIX)) Room(key.removePrefix(ROOM_PREFIX)) else Direct(key)
    }
}

/** Identity of one timeline item, and the target type of a reply reference. */
sealed interface MessageKey {
    /** Portal transcript cursor. Negative cursors are local send bubbles the server has not confirmed. */
    data class PortalEvent(val cursor: Long) : MessageKey {
        val local get() = cursor < 0
    }

    /** Room event UUID. */
    data class RoomEvent(val id: String) : MessageKey

    /** An unresolved Portal notice kept in view although the transcript tail no longer holds its event. */
    data class Notice(val id: String) : MessageKey
}

enum class ChatItemKind { Message, Membership, Other }

/**
 * Who wrote an item. [role] says which side of the conversation spoke; it does not say whether this
 * device's operator wrote it (rooms can have several admins).
 */
data class ChatAuthor(val role: Role, val id: String? = null, val name: String? = null) {
    enum class Role { Operator, Agent, Unknown }
}

/** One delivery state. [target] is a room member address id, or null for the single Portal recipient. */
data class ChatDelivery(val target: String?, val status: String)

data class ChatMessage(
    val key: MessageKey,
    val author: ChatAuthor,
    val text: String,
    val attachments: List<String>,
    val replyTo: MessageKey?,
    val kind: ChatItemKind,
    /** Server type (`user_message`, `attention`, …) or room `kind` (`chat`, `membership`, …). */
    val rawKind: String,
    val createdAt: Instant?,
    val createdAtRaw: String?,
    /** Portal receipt correlation id (`payload.message_id`); null for rooms. */
    val messageId: String? = null,
    /**
     * Id of an unconfirmed local send (Portal or room), the outbox entry id. Its delivery state comes from
     * the outbox through `domain.mergeDelivery`, not from the bubble.
     */
    val localId: String? = null,
    val deliveries: List<ChatDelivery> = emptyList(),
    /** Notice severity for Portal `attention` / `waiting_input` items. */
    val severity: String? = null,
    val noticeId: String? = null,
    /**
     * An important message ([severity] set) that no longer asks for the operator: acknowledged
     * ("Got it", an `important_acknowledged` receipt) or its notice resolved. It reads like any other
     * message with a muted marker.
     */
    val acknowledged: Boolean = false,
) {
    companion object
}

/** `important`, `critical` or `blocker`; anything else is not a notice. */
fun noticeSeverity(severity: String?): String? = severity?.takeIf { it in NOTICE_SEVERITIES }

/** The notice severity of a payload (`severity` field). */
fun noticeSeverity(payload: JsonObject?): String? = noticeSeverity(payload?.str("severity"))

fun eventTime(event: TranscriptEvent): Instant? = parseInstant(event.createdAt)
fun roomEventTime(event: JsonObject): Instant? = parseInstant(event.str("created_at"))

/** The bubble text: the message text, or for a classified notice its summary (else its question). */
fun messageText(event: TranscriptEvent): String {
    val payload = event.payload
    return payload.str("text")?.takeIf { it.isNotBlank() }
        ?: if (noticeSeverity(payload) != null) payload.str("summary")?.takeIf { it.isNotBlank() } ?: payload.str("question").orEmpty() else ""
}

private val MESSAGE_TYPES = setOf("user_message", "assistant_message")
private val NOTICE_TYPES = setOf("attention", "waiting_input")

/** True for an event the conversation shows as a bubble: a message or classified notice with text or attachments. */
fun isConversationEvent(event: TranscriptEvent): Boolean =
    (event.type in MESSAGE_TYPES || (event.type in NOTICE_TYPES && noticeSeverity(event.payload) != null)) &&
        (messageText(event).isNotBlank() || (event.payload.arr("attachments")?.size ?: 0) > 0)

fun conversationEvents(events: List<TranscriptEvent>): List<TranscriptEvent> = events.filter(::isConversationEvent)

/**
 * Maps one Portal transcript event; null for events the conversation does not show as a bubble
 * (receipts, progress, empty messages), by the same rule as [conversationEvents]. [receipts] is the
 * `domain.receiptIndex` of the transcript; receipts are separate events.
 */
/**
 * Important messages the transcript settles: those the operator acknowledged (`important_acknowledged`,
 * `payload.event_cursor`) and, by notice id, notices resolved (`attention_resolved`). A receipt always
 * follows its message, so a loaded message has its receipt loaded too. Reading or replying settles nothing.
 */
data class SettledImportant(val acknowledged: Set<Long> = emptySet(), val resolvedNotices: Set<String> = emptySet()) {
    fun settles(cursor: Long, noticeId: String?) = cursor in acknowledged || (noticeId != null && noticeId in resolvedNotices)
}

fun settledImportant(events: List<TranscriptEvent>): SettledImportant = SettledImportant(
    events.filter { it.type == "important_acknowledged" }.mapNotNull { it.payload.long("event_cursor") }.toSet(),
    events.filter { it.type == "attention_resolved" }.mapNotNull { it.payload.text("notice_id") }.toSet(),
)

fun ChatMessage.Companion.fromPortalEvent(event: TranscriptEvent, receipts: Map<String, String> = emptyMap(), settled: SettledImportant = SettledImportant()): ChatMessage? {
    if (!isConversationEvent(event)) return null
    val payload = event.payload
    val severity = if (payload.bool("important") == true) "important" else noticeSeverity(payload)
    val messageId = payload.text("message_id")
    return ChatMessage(
        key = MessageKey.PortalEvent(event.cursor),
        author = ChatAuthor(if (event.type == "user_message") ChatAuthor.Role.Operator else ChatAuthor.Role.Agent),
        text = messageText(event),
        attachments = payload.arr("attachments").stringList(),
        replyTo = payload.long("reply_to")?.takeIf { it > 0 }?.let { MessageKey.PortalEvent(it) },
        kind = ChatItemKind.Message,
        rawKind = event.type,
        createdAt = eventTime(event),
        createdAtRaw = event.createdAt,
        messageId = messageId,
        localId = payload.text("local_send_id"),
        deliveries = messageId?.let { receipts[it] }?.let { listOf(ChatDelivery(null, it)) } ?: emptyList(),
        severity = severity,
        noticeId = if (severity != null) payload.text("notice_id") else null,
        acknowledged = severity != null && settled.settles(event.cursor, payload.text("notice_id")),
    )
}

/** Maps one room event (`RoomEvent` of the server's agent-room-chat contract). */
fun ChatMessage.Companion.fromRoomEvent(event: JsonObject): ChatMessage {
    val actor = event.text("actor")
    return ChatMessage(
        key = MessageKey.RoomEvent(event.str("id").orEmpty()),
        author = ChatAuthor(
            when {
                actor?.startsWith("admin:") == true -> ChatAuthor.Role.Operator
                actor?.startsWith("agent:") == true -> ChatAuthor.Role.Agent
                else -> ChatAuthor.Role.Unknown
            },
            actor, event.text("name"),
        ),
        text = event.str("content").orEmpty(),
        attachments = event.arr("attachments").stringList(),
        replyTo = event.text("reply_to")?.let { MessageKey.RoomEvent(it) },
        kind = when (event.str("kind")) {
            "chat" -> ChatItemKind.Message
            "membership" -> ChatItemKind.Membership
            else -> ChatItemKind.Other
        },
        rawKind = event.str("kind").orEmpty(),
        createdAt = roomEventTime(event),
        createdAtRaw = event.str("created_at"),
        deliveries = event.arr("deliveries")?.objects()?.mapNotNull { delivery ->
            delivery.text("status")?.let { ChatDelivery(delivery.text("address_id"), it) }
        } ?: emptyList(),
        // Local bubbles of unconfirmed sends (data.rooms.roomLocalEvent); server events have none.
        localId = event.text("local_send_id"),
    )
}

/**
 * The local bubble of an unconfirmed direct send, shaped like a server `user_message`: a negative
 * [cursor], the outbox id as `message_id` and `local_send_id`, and the frozen [metadata] (attachments,
 * reply_to). It is drawn after the server events and never joins them.
 */
fun localPortalEvent(clientId: String, cursor: Long, text: String, metadata: JsonObject?, createdAt: String?): TranscriptEvent {
    require(cursor < 0) { "local bubbles use negative cursors" }
    val payload = LinkedHashMap<String, kotlinx.serialization.json.JsonElement>()
    metadata?.let { payload.putAll(it) }
    payload["text"] = JsonPrimitive(text)
    payload["message_id"] = JsonPrimitive(clientId)
    payload["local_send_id"] = JsonPrimitive(clientId)
    return TranscriptEvent(cursor = cursor, type = "user_message", createdAt = createdAt, payload = JsonObject(payload))
}

private fun JsonArray?.stringList(): List<String> = this?.strings()?.distinct() ?: emptyList()

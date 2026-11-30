package io.uggs.orchestrator.domain

import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.network.Endpoints
import io.uggs.orchestrator.core.time.epochMillis
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.UUID

/*
 * Pure model of conversation pushes (agent replies and questions, room messages) and of their notification
 * actions, carried from 0.x CompanionNotifications.kt. The push layer (AN5) turns these into Android
 * notifications, intents and outbox entries; nothing here touches Android or words anything.
 */

/** The conversation a push belongs to. [storageKey] is the outbox / draft key (`<session>` or `room:<id>`). */
sealed interface PushTarget {
    val id: String
    val storageKey: String

    data class Direct(val agentId: String) : PushTarget {
        override val id get() = agentId
        override val storageKey get() = agentId
    }

    data class Room(val roomId: String) : PushTarget {
        override val id get() = roomId
        override val storageKey get() = ROOM_PREFIX + roomId
    }

    companion object {
        const val ROOM_PREFIX = "room:"
        fun fromStorageKey(key: String): PushTarget = if (key.startsWith(ROOM_PREFIX)) Room(key.removePrefix(ROOM_PREFIX)) else Direct(key)
    }
}

/** One answer button of a question push: [id] is sent as the answer and `metadata.choice_value`. */
data class PromptOption(val id: String, val label: String)

/** Most answer buttons a notification shows; Android lays out at most three actions. */
const val NOTIFICATION_MAX_ACTIONS = 3
/** Messages kept in one room notification's conversation history. */
const val ROOM_NOTIFICATION_HISTORY = 6

/** Push kinds that belong to a conversation. */
object PushKinds {
    const val REPLY = "reply"
    const val ATTENTION = "attention"
    /** Protocol 2: a waiting-input prompt with `answer_mode`, pushed whether or not the chat is followed (S4). */
    const val QUESTION = "question"
    const val ROOM = "room"
    const val ROOM_READ = "room_read"
}

/** The server's `options` field: a JSON array of at most six `{id,label}` objects. Malformed entries are skipped. */
fun parsePromptOptions(raw: String?): List<PromptOption> {
    if (raw.isNullOrBlank() || raw.length > 4096) return emptyList()
    val array = runCatching { AppJson.parseToJsonElement(raw) as? JsonArray }.getOrNull() ?: return emptyList()
    return array.mapNotNull { element ->
        val item = element as? JsonObject ?: return@mapNotNull null
        val id = (item["id"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotBlank() && it.length <= 200 } ?: return@mapNotNull null
        val label = (item["label"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()?.takeIf { it.isNotEmpty() }?.take(60) ?: return@mapNotNull null
        PromptOption(id, label)
    }.distinctBy { it.id }.take(6)
}

/**
 * `conversation_key` of a push: `room:<id>` or `agent:<id>` (the server's agent form), falling back to
 * `room_id` for room pushes and `target_id` otherwise (older servers).
 */
fun pushTarget(data: Map<String, String>): PushTarget? {
    val key = data["conversation_key"]?.takeIf { it.isNotBlank() && it.length <= 300 }
    val parsed = when {
        key == null -> null
        key.startsWith(PushTarget.ROOM_PREFIX) -> PushTarget.Room(key.removePrefix(PushTarget.ROOM_PREFIX))
        key.startsWith("agent:") -> PushTarget.Direct(key.removePrefix("agent:"))
        else -> null
    }
    if (parsed != null && parsed.id.isNotBlank()) return parsed
    val room = data["kind"] in setOf(PushKinds.ROOM, PushKinds.ROOM_READ)
    val target = (if (room) data["room_id"] ?: data["target_id"] else data["target_id"])?.takeIf { it.isNotBlank() && it.length <= 256 } ?: return null
    return if (room) PushTarget.Room(target) else PushTarget.Direct(target)
}

/** A push that belongs to one conversation: an agent reply, notice or question (`reply`/`attention`/`question`) or a room message (`room`). */
data class ConversationPush(
    val kind: String,
    val notificationId: String,
    val target: PushTarget,
    /** Room title, or the agent's name. */
    val title: String?,
    val sender: String?,
    val engine: String?,
    /** Neutral, server-bounded text; never message content for rooms. */
    val summary: String?,
    /** Portal event cursor of an agent push. */
    val eventCursor: Long?,
    /** Room event UUID (room pushes). */
    val eventId: String?,
    /** The event's `created_at`, exactly as sent (room `through`). */
    val ts: String?,
    val reason: String?,
    val promptId: String?,
    val answerMode: String?,
    val options: List<PromptOption>,
    val severity: String?,
) {
    val room: Boolean get() = target is PushTarget.Room
    val targetId: String get() = target.id
    /** Wall-clock ms of [ts]; null when absent or malformed. */
    val time: Long? get() = epochMillis(ts)
}

private fun Map<String, String>.field(name: String, max: Int = 256): String? = this[name]?.trim()?.takeIf { it.isNotEmpty() && it.length <= max }

/** Null for approvals, read syncs, quota pushes, unknown kinds and malformed data. */
fun parseConversationPush(data: Map<String, String>): ConversationPush? {
    val kind = data["kind"]?.takeIf { it in setOf(PushKinds.REPLY, PushKinds.ATTENTION, PushKinds.QUESTION, PushKinds.ROOM) } ?: return null
    val id = data.field("notification_id") ?: return null
    val target = pushTarget(data) ?: return null
    if ((kind == PushKinds.ROOM) != (target is PushTarget.Room)) return null
    val prompt = data.field("prompt_id")?.takeIf { target is PushTarget.Direct }
    return ConversationPush(
        kind = kind, notificationId = id, target = target,
        title = data.field(if (kind == PushKinds.ROOM) "room_title" else "agent_name", 200),
        sender = data.field("sender_name", 200) ?: data.field("agent_name", 200),
        engine = data.field("engine", 40),
        summary = compactSummary(data["summary"]),
        eventCursor = data["event_cursor"]?.toLongOrNull()?.takeIf { it > 0 },
        eventId = data.field("event_id", 64),
        ts = data.field("ts", 64),
        reason = data.field("reason", 40),
        promptId = prompt,
        answerMode = data.field("answer_mode", 40),
        options = if (prompt != null) parsePromptOptions(data["options"]) else emptyList(),
        severity = data["severity"]?.takeIf { it in setOf("important", "critical", "blocker") },
    )
}

enum class PushActionKind { Reply, MarkRead, Answer }
data class PushAction(val kind: PushActionKind, val option: PromptOption? = null)

/**
 * Notification buttons, at most [NOTIFICATION_MAX_ACTIONS]: answer buttons of a question first, then Reply
 * and Mark read in the slots left. Free-text-only questions get no answer buttons.
 */
fun pushActions(push: ConversationPush): List<PushAction> {
    val answers = if (push.promptId != null && push.answerMode != "text") push.options.map { PushAction(PushActionKind.Answer, it) } else emptyList()
    return (answers.take(NOTIFICATION_MAX_ACTIONS) + PushAction(PushActionKind.Reply) + PushAction(PushActionKind.MarkRead)).take(NOTIFICATION_MAX_ACTIONS)
}

/** Stable per notification and content: a repeated delivery of the same action resends the same id, so the server deduplicates it. */
fun notificationSendId(notificationId: String, discriminator: String): String =
    UUID.nameUUIDFromBytes("notification:$notificationId:$discriminator".toByteArray(Charsets.UTF_8)).toString()

/** What a notification write is; the outbox stores it as `send`, `answer` or `room_send`. */
enum class NotificationWriteKind { Message, Answer, RoomSend }

/**
 * A write a notification action makes, ready for the outbox: [id] is the idempotency id (also inside
 * [body]), [conversation] the storage key, [path] relative to `/companion/v1`.
 */
data class NotificationWrite(val id: String, val conversation: String, val path: String, val body: JsonObject, val kind: NotificationWriteKind)

/**
 * The write of a typed reply. Rooms share without asking (`/rooms/send`) and quote the notified event; an
 * open question is answered with the text; otherwise a plain message.
 */
fun notificationReplyWrite(push: ConversationPush, text: String): NotificationWrite? {
    val content = text.trim().takeIf { it.isNotEmpty() } ?: return null
    val uuid = notificationSendId(push.notificationId, "reply:$content")
    return when (val target = push.target) {
        is PushTarget.Room -> {
            val body = buildJsonObject {
                put("room_id", target.roomId); put("client_request_id", uuid); put("content", content)
                put("attachments", JsonArray(emptyList()))
                push.eventId?.takeIf { it.isNotBlank() }?.let { put("reply_to", it) }
            }
            NotificationWrite(uuid, target.storageKey, Endpoints.ROOMS_SEND, body, NotificationWriteKind.RoomSend)
        }
        is PushTarget.Direct -> {
            val prompt = push.promptId
            val body = buildJsonObject {
                put("client_message_id", uuid); put(if (prompt != null) "answer" else "content", content)
                put("metadata", buildJsonObject { put("attachments", JsonArray(emptyList())) })
            }
            if (prompt != null) NotificationWrite(uuid, target.storageKey, Endpoints.answer(target.agentId, prompt), body, NotificationWriteKind.Answer)
            else NotificationWrite(uuid, target.storageKey, Endpoints.messages(target.agentId), body, NotificationWriteKind.Message)
        }
    }
}

/** An answer button: `{client_message_id, answer:<id>, metadata:{choice_value:<id>}}`, like the in-app decision card, without a version. */
fun notificationAnswerWrite(push: ConversationPush, option: PromptOption): NotificationWrite? {
    val target = push.target as? PushTarget.Direct ?: return null
    val prompt = push.promptId ?: return null
    val uuid = notificationSendId(push.notificationId, "answer:$prompt")
    val body = buildJsonObject {
        put("client_message_id", uuid); put("answer", option.id)
        put("metadata", buildJsonObject { put("attachments", JsonArray(emptyList())); put("choice_value", option.id) })
    }
    return NotificationWrite(uuid, target.storageKey, Endpoints.answer(target.agentId, prompt), body, NotificationWriteKind.Answer)
}

/**
 * Everything an action needs once the notification is gone, carried as intent extras (strings only).
 * [scope] fences a pairing change between posting and tapping.
 */
data class NotificationActionRequest(
    val action: PushActionKind,
    val scope: String,
    val tag: String?,
    val id: Int,
    val push: ConversationPush,
    val option: PromptOption? = null,
) {
    fun extras(): Map<String, String> = buildMap {
        put("action", action.name); put("scope", scope); put("notification_id_int", id.toString())
        tag?.let { put("tag", it) }
        put("kind", push.kind); put("notification_id", push.notificationId); put("conversation_key", push.target.storageKey)
        push.title?.let { put("title", it) }; push.sender?.let { put("sender", it) }
        push.eventCursor?.let { put("event_cursor", it.toString()) }; push.eventId?.let { put("event_id", it) }
        push.ts?.let { put("ts", it) }; push.promptId?.let { put("prompt_id", it) }
        option?.let { put("option_id", it.id); put("option_label", it.label) }
    }

    companion object {
        fun parse(extras: Map<String, String?>): NotificationActionRequest? = runCatching {
            val action = PushActionKind.valueOf(extras["action"]!!)
            val target = PushTarget.fromStorageKey(extras["conversation_key"]!!.also { require(it.isNotBlank()) })
            require(target.id.isNotBlank())
            val kind = extras["kind"]!!
            require((kind == PushKinds.ROOM) == (target is PushTarget.Room))
            val push = ConversationPush(kind, extras["notification_id"]!!.also { require(it.isNotBlank()) }, target, extras["title"], extras["sender"], null, null,
                extras["event_cursor"]?.toLongOrNull(), extras["event_id"], extras["ts"], null, extras["prompt_id"]?.takeIf { target is PushTarget.Direct }, null, emptyList(), null)
            val option = extras["option_id"]?.let { PromptOption(it, extras["option_label"].orEmpty()) }
            require(action != PushActionKind.Answer || (option != null && push.promptId != null))
            NotificationActionRequest(action, extras["scope"]!!, extras["tag"], extras["notification_id_int"]!!.toInt(), push, option)
        }.getOrNull()
    }
}

/** One line of a room notification's conversation history. */
data class NotificationLine(val sender: String?, val text: String, val time: Long)

/** Appends [line] to a notification's history, keeping the newest [ROOM_NOTIFICATION_HISTORY] in time order. */
fun appendNotificationLine(history: List<NotificationLine>, line: NotificationLine): List<NotificationLine> =
    (history + line).sortedBy { it.time }.takeLast(ROOM_NOTIFICATION_HISTORY)

package io.uggs.orchestrator.data.outbox

import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.arr
import io.uggs.orchestrator.core.model.bool
import io.uggs.orchestrator.core.model.int
import io.uggs.orchestrator.core.model.obj
import io.uggs.orchestrator.core.model.present
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.FailureKind
import io.uggs.orchestrator.core.network.failureKind
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Conversation keys: a direct chat is the session id, a room is `room:<id>` (0.x `ConversationKey`). */
object ConversationKeys {
    const val ROOM_PREFIX = "room:"
    fun room(id: String) = ROOM_PREFIX + id
    fun isRoom(key: String) = key.startsWith(ROOM_PREFIX)
}

/** Operation types of 1.0 outbox entries; 0.10.2 entries carry no type and are [SEND]. */
object OutboxOps {
    const val SEND = "send"
    const val ROOM_SEND = "room_send"
    const val ANSWER = "answer"
    const val WITHDRAW = "withdraw"
    const val START = "start"
    const val SIGN_OUT = "sign_out"
    const val FEEDBACK = "feedback"
}

/**
 * One write the server has not confirmed (carried from 0.x `OutboxEntry`). [body] is the request body
 * frozen when the operator acted: every retry, also after a restart, POSTs exactly these bytes with the
 * same [id] (`client_message_id` or `client_request_id`), so the server deduplicates it.
 */
data class OutboxEntry(
    val id: String,
    /** The conversation key ([ConversationKeys]); for non-conversation ops a stable pseudo key (`start:<host>`). */
    val conversation: String,
    val path: String,
    val body: String,
    val createdAt: String,
    /** A definitive rejection: never retried automatically, only by an explicit retry. */
    val failed: Boolean = false,
    val error: String? = null,
    val attempts: Int = 0,
    /** Monotonic time of the next automatic attempt. Not persisted: a restart retries at once. */
    val nextAttemptAt: Long = 0,
    /** [OutboxOps]; null (absent) is a 0.10.2 send, which [op] reads as [OutboxOps.SEND] or [OutboxOps.ROOM_SEND]. */
    val type: String? = null,
) {
    val room: Boolean get() = ConversationKeys.isRoom(conversation)
    val op: String get() = type ?: if (room) OutboxOps.ROOM_SEND else OutboxOps.SEND

    fun json(): JsonObject = buildJsonObject {
        put("id", id); put("conversation", conversation); put("path", path); put("body", body)
        put("created_at", createdAt); put("failed", failed); put("attempts", attempts)
        error?.let { put("error", it) }
        type?.let { put("type", it) }
    }

    companion object {
        /** Null for an entry that is malformed or whose body is no longer a JSON object. */
        fun parse(json: JsonObject): OutboxEntry? = runCatching {
            val body = json.str("body")!!
            require(AppJson.parseToJsonElement(body) is JsonObject) // Must still be a valid request.
            OutboxEntry(
                id = json.str("id")!!.also { require(it.isNotBlank()) },
                conversation = json.str("conversation")!!.also { require(it.isNotBlank()) },
                path = json.str("path")!!.also { require(it.startsWith("/")) },
                body = body,
                createdAt = json.str("created_at").orEmpty(),
                failed = json.bool("failed") ?: false,
                error = json.str("error")?.takeIf { it.isNotBlank() },
                attempts = json.int("attempts") ?: 0,
                type = json.str("type")?.takeIf { it.isNotBlank() },
            )
        }.getOrNull()
    }
}

/** Composer state of one conversation: text and the message it answers (Portal cursor or room event id). */
data class ChatDraft(val text: String, val replyTo: String? = null)

const val OUTBOX_FIRST_RETRY_MS = 30_000L
const val OUTBOX_MAX_RETRY_MS = 5 * 60_000L

/** Automatic retries back off from 30 s, doubling, to five minutes. [attempts] counts failed tries so far. */
fun outboxRetryDelay(attempts: Int): Long = (OUTBOX_FIRST_RETRY_MS shl (attempts - 1).coerceIn(0, 4)).coerceAtMost(OUTBOX_MAX_RETRY_MS)

/** The result of one attempt; [kind] classifies a rejection (PLAN §2.5). */
sealed interface OutboxResult {
    data class Accepted(val response: JsonObject) : OutboxResult
    data class Rejected(val error: AppError, val kind: FailureKind = error.failureKind()) : OutboxResult
}

/**
 * The entry after an attempt failed: definitive rejections stop; transient ones wait for the next
 * backoff step (a 429 at least its `Retry-After`); a session hold keeps the entry due at once, the
 * repository stops pumping until the session is resolved.
 */
fun OutboxEntry.afterFailure(result: OutboxResult.Rejected, now: Long, describe: (AppError) -> String = { it.toString() }): OutboxEntry =
    when (result.kind) {
        FailureKind.Definitive -> copy(failed = true, error = describe(result.error), nextAttemptAt = 0)
        FailureKind.HoldForSession -> copy(error = describe(result.error), nextAttemptAt = 0)
        FailureKind.Transient -> {
            val retryAfter = ((result.error as? AppError.RateLimited)?.retryAfterSeconds ?: 0) * 1000L
            copy(attempts = attempts + 1, error = describe(result.error), nextAttemptAt = now + maxOf(outboxRetryDelay(attempts + 1), retryAfter))
        }
    }

/** An immutable snapshot of the outbox; [drafts] iterate in edit order (the oldest edit first). */
data class OutboxSnapshot(val entries: List<OutboxEntry> = emptyList(), val drafts: Map<String, ChatDraft> = emptyMap()) {
    val isEmpty: Boolean get() = entries.isEmpty() && drafts.isEmpty()
    fun entries(conversation: String) = entries.filter { it.conversation == conversation }
}

/**
 * Unconfirmed writes and composer drafts of one paired account, persisted as one encrypted blob in the
 * 0.10.2 format (`version: 1`; 1.0 entries add an optional `type`). Carried from 0.x `ChatOutbox` with
 * Compose state replaced by a [StateFlow]; not thread-safe — confine it to one thread (the repository
 * uses the main thread, like 0.x `OutboxHub`).
 *
 * Budget: at most [MAX_ENTRIES] entries, [MAX_DRAFTS] drafts and [MAX_BYTES] serialized. Over budget, the
 * least recently edited drafts go first, then definitively failed entries, and only then the oldest
 * unconfirmed ones. Unreadable, foreign (other pairing) or other-version data restores as empty.
 */
class ChatOutbox(owner: String = "", saved: String? = null) {
    companion object {
        const val VERSION = 1
        const val MAX_ENTRIES = 50
        const val MAX_DRAFTS = 100
        const val MAX_BYTES = 1024 * 1024
    }

    var owner = owner; private set
    private val state = MutableStateFlow(OutboxSnapshot())
    val snapshot: StateFlow<OutboxSnapshot> = state.asStateFlow()
    val entries: List<OutboxEntry> get() = state.value.entries
    /** Insertion order is edit order: the oldest edit is trimmed first. */
    val drafts: Map<String, ChatDraft> get() = state.value.drafts
    /** Counts wipes, so a restore that started before one does not bring wiped content back. */
    var wipes = 0L; private set
    var onChange: (() -> Unit)? = null

    init { if (saved != null) restore(owner, saved) }

    /** Adds saved state under the same owner; anything already in memory wins. Malformed data is ignored. */
    fun restore(owner: String, saved: String?) {
        if (owner != this.owner) reset(owner)
        val document = runCatching {
            saved?.takeIf { it.toByteArray(Charsets.UTF_8).size <= MAX_BYTES }?.let { AppJson.parseToJsonElement(it) as? JsonObject }
        }.getOrNull() ?: return
        if (document.int("version") != VERSION || document.str("owner") != owner || owner.isBlank()) return
        val parsed = (document.arr("entries") ?: JsonArray(emptyList())).mapNotNull { (it as? JsonObject)?.let(OutboxEntry::parse) }.distinctBy { it.id }
        val savedDrafts = linkedMapOf<String, ChatDraft>()
        document.obj("drafts")?.let { map ->
            // An object's key order is not reliable; the saved list keeps it.
            val order = document.arr("draft_order")?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content } ?: map.keys.toList()
            order.forEach { key ->
                val draft = map.obj(key) ?: return@forEach
                savedDrafts[key] = ChatDraft(draft.str("text").orEmpty(), draft.str("reply_to")?.takeIf { it.isNotBlank() && draft.present("reply_to") })
            }
        }
        val current = state.value
        val entries = parsed.filter { saved -> current.entries.none { it.id == saved.id } } + current.entries
        val drafts = LinkedHashMap(savedDrafts.filterKeys { it !in current.drafts }).apply { putAll(current.drafts) }
        commit(entries, drafts)
    }

    /** Drops everything and binds the outbox to [owner] (a new pairing). */
    fun reset(owner: String) { this.owner = owner; clear() }

    fun entry(id: String) = entries.firstOrNull { it.id == id }
    fun entries(conversation: String) = entries.filter { it.conversation == conversation }

    /** Persists a new entry; call before the network request. Replaces an entry with the same id. */
    fun enqueue(entry: OutboxEntry) = commit(entries.filterNot { it.id == entry.id } + entry, drafts)
    fun update(id: String, transform: (OutboxEntry) -> OutboxEntry) {
        if (entries.none { it.id == id }) return
        commit(entries.map { if (it.id == id) transform(it) else it }, drafts)
    }
    fun remove(id: String) { if (entries.any { it.id == id }) commit(entries.filterNot { it.id == id }, drafts, trim = false) }
    /** Marks all automatic retries due now, e.g. when connectivity returns. Not a persisted change. */
    fun retryNow() { if (entries.any { it.nextAttemptAt > 0 }) state.value = state.value.copy(entries = entries.map { it.copy(nextAttemptAt = 0) }) }

    fun draft(key: String?): ChatDraft? = key?.let { drafts[it] }
    fun setDraft(key: String, text: String, replyTo: String?) {
        val value = ChatDraft(text, replyTo)
        if (drafts[key] == value || (drafts[key] == null && text.isEmpty() && replyTo == null)) return
        commit(entries, LinkedHashMap(drafts).apply { remove(key); if (text.isNotEmpty() || replyTo != null) put(key, value) })
    }

    fun clear() {
        wipes++
        val had = !state.value.isEmpty
        state.value = OutboxSnapshot()
        if (had) changed()
    }

    /** Wipes entries (and, with [drafts], drafts) of the conversations matching [match]. */
    fun clearWhere(drafts: Boolean = true, match: (String) -> Boolean) {
        wipes++
        val keptEntries = entries.filterNot { match(it.conversation) }
        val keptDrafts = if (drafts) this.drafts.filterKeys { !match(it) } else this.drafts
        if (keptEntries.size == entries.size && keptDrafts.size == this.drafts.size) return
        commit(keptEntries, LinkedHashMap(keptDrafts), trim = false)
    }

    val isEmpty: Boolean get() = state.value.isEmpty

    /** The blob, or null when nothing is left to keep (the file is deleted). */
    fun json(): String? = if (isEmpty) null else document(entries, drafts).toString()

    private fun document(entries: List<OutboxEntry>, drafts: Map<String, ChatDraft>) = buildJsonObject {
        put("version", VERSION); put("owner", owner)
        put("entries", JsonArray(entries.map { it.json() }))
        put("drafts", buildJsonObject {
            drafts.forEach { (key, draft) -> put(key, buildJsonObject { put("text", draft.text); draft.replyTo?.let { put("reply_to", it) } }) }
        })
        put("draft_order", buildJsonArray { drafts.keys.forEach { add(JsonPrimitive(it)) } })
    }

    private fun commit(entries: List<OutboxEntry>, drafts: Map<String, ChatDraft>, trim: Boolean = true) {
        var e = entries
        var d: Map<String, ChatDraft> = drafts
        if (trim) {
            while (e.size > MAX_ENTRIES) e = dropEntry(e)
            if (d.size > MAX_DRAFTS) d = LinkedHashMap(d.entries.drop(d.size - MAX_DRAFTS).associate { it.key to it.value })
            while ((e.isNotEmpty() || d.isNotEmpty()) && document(e, d).toString().toByteArray(Charsets.UTF_8).size > MAX_BYTES) {
                if (d.isNotEmpty()) d = LinkedHashMap(d).apply { remove(keys.first()) } else e = dropEntry(e)
            }
        }
        state.value = OutboxSnapshot(e, d)
        changed()
    }

    private fun dropEntry(entries: List<OutboxEntry>): List<OutboxEntry> {
        val victim = entries.firstOrNull { it.failed } ?: entries.first()
        return entries.filterNot { it === victim }
    }

    private fun changed() { onChange?.invoke() }
}

package io.uggs.orchestrator.data.transcript

import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.Delivery
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.model.PendingPrompt
import io.uggs.orchestrator.core.model.TranscriptEvent
import io.uggs.orchestrator.core.model.long
import io.uggs.orchestrator.core.model.obj
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.AppException
import io.uggs.orchestrator.core.network.Endpoints
import io.uggs.orchestrator.core.network.Idempotency
import io.uggs.orchestrator.core.store.BlobWriter
import io.uggs.orchestrator.core.time.Clock
import io.uggs.orchestrator.data.RefreshReason
import io.uggs.orchestrator.data.RefreshingResource
import io.uggs.orchestrator.data.Resource
import io.uggs.orchestrator.data.outbox.OutboxEntry
import io.uggs.orchestrator.data.outbox.OutboxOps
import io.uggs.orchestrator.data.outbox.OutboxRepository
import io.uggs.orchestrator.data.outbox.OutboxResult
import io.uggs.orchestrator.data.outbox.OutboxSnapshot
import io.uggs.orchestrator.domain.deliveryIndex
import io.uggs.orchestrator.domain.timeline.localPortalEvent
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.File
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * One direct conversation: confirmed server [events] (by cursor), the [cursor] they are current to, and
 * the freshest S6 delivery per own message (by `message_id` and `client_message_id`). [fromCache]: restored
 * from the offline cache and not yet confirmed by the server.
 */
data class Transcript(
    val sessionId: String,
    val events: List<TranscriptEvent> = emptyList(),
    val cursor: Long = 0,
    val deliveries: Map<String, Delivery> = emptyMap(),
    val fromCache: Boolean = false,
)

@Serializable
private data class FollowRequest(val followed: Boolean)

@Serializable
private data class FollowResponse(val followed: Boolean = false)

/**
 * Direct (Portal) transcripts: paging (`tail=1`, then `after=`), the S6 deliveries, follows, and the
 * operator's writes — sends, answers and withdraws — through the [outbox] (frozen body, same
 * `client_message_id` on every retry). Replaces 0.x `CompanionModel` transcript code and `DirectChatSend`.
 *
 * [agent] looks up the current card (for `reply_cursor` and the cache's liveness rule); [legacyFiles] are
 * the 0.x caches deleted at the first [restoreCache].
 */
class TranscriptRepository(
    private val scope: CoroutineScope,
    private val api: () -> ApiClient?,
    private val outbox: OutboxRepository,
    private val cacheWriter: BlobWriter,
    private val clock: Clock,
    private val owner: String,
    private val agent: (String) -> AgentSession? = { null },
    private val legacyFiles: () -> List<File> = { emptyList() },
) {
    private val cacheLock = Any()
    private var cache = ChatHistoryCache(owner)
    @Volatile var cacheWipes = 0L; private set
    private val generation = AtomicInteger()
    private val resources = ConcurrentHashMap<String, RefreshingResource<Transcript>>()
    /** Open conversations (reference counted): live invalidations without hints refresh these. */
    private val opened = ConcurrentHashMap<String, Int>()
    @Volatile private var capabilities: Set<String> = emptySet()

    init {
        scope.launch {
            outbox.delivered.collect { delivered ->
                val op = delivered.entry.op
                if ((op == OutboxOps.SEND || op == OutboxOps.ANSWER || op == OutboxOps.WITHDRAW) && opened.containsKey(delivered.entry.conversation))
                    runCatching { refresh(delivered.entry.conversation, RefreshReason.Action) }
            }
        }
    }

    /** A transcript wipe happens when `agent_portal.reveal_transcript` is lost. */
    suspend fun applyMe(me: Me) {
        capabilities = me.capabilities.toSet()
        if (Capability.PORTAL_TRANSCRIPT !in capabilities) clearTranscripts()
    }

    /** An empty cache deletes the file even when this process never wrote it (`persist(null)` would be skipped then). */
    private fun persistCache() { if (cache.isEmpty) cacheWriter.discard() else cacheWriter.persist(cache.json()) }

    /** Adopts the cache from disk (live data wins) and deletes the 0.x cache files. */
    suspend fun restoreCache() {
        val wipes = cacheWipes
        val saved = withContext(Dispatchers.IO) { legacyFiles().forEach { deleteLegacyTranscriptCaches(it) }; cacheWriter.read() }
        val restored = ChatHistoryCache(owner, saved)
        synchronized(cacheLock) {
            if (wipes != cacheWipes || restored.isEmpty) return
            if (!cache.isEmpty) return
            cache = restored
        }
        resources.forEach { (id, resource) -> if (resource.flow.value.data == null) seed(id, resource) }
    }

    /** Cached cards (offline, never live) for a conversation header at cold start. */
    fun cachedAgents(): List<AgentSession> = synchronized(cacheLock) { cache.agents() }

    /** An authoritative agents snapshot evicts cached chats that ended, went read-only or vanished. */
    fun reconcile(agents: List<AgentSession>) = synchronized(cacheLock) { cache.reconcile(agents); persistCache() }

    private fun seed(id: String, resource: RefreshingResource<Transcript>) {
        val (events, cursor) = synchronized(cacheLock) { cache.events(id) to cache.cursor(id) }
        if (events.isNotEmpty()) resource.set(Transcript(id, events, cursor, deliveryIndex(events, null), fromCache = true))
    }

    /** The transcript of [session]; it starts with the cached events, if any. Call [refresh] to load. */
    fun transcript(session: String): StateFlow<Resource<Transcript>> = resource(session).flow

    private fun resource(session: String): RefreshingResource<Transcript> = resources.getOrPut(session) {
        RefreshingResource(clock::now) { load(session) }.also { seed(session, it) }
    }

    fun open(session: String) { opened.merge(session, 1, Int::plus) }
    fun close(session: String) { opened.computeIfPresent(session) { _, n -> (n - 1).takeIf { it > 0 } } }

    /** Loads what is new for [session] (coalesced: one in flight plus one pending). */
    suspend fun refresh(session: String, reason: RefreshReason) = resource(session).refresh(reason)

    /**
     * A live `changed` frame for the agents scope: with session hints only those open conversations
     * reload; without hints every open one does.
     */
    suspend fun onInvalidation(sessions: Set<String>?) {
        val targets = opened.keys.filter { sessions == null || it in sessions }
        for (id in targets) runCatching { refresh(id, RefreshReason.Live) }
    }

    private suspend fun load(session: String): Result<Transcript> {
        if (Capability.PORTAL_TRANSCRIPT !in capabilities) return Result.failure(AppException(AppError.Forbidden("agent_portal.reveal_transcript")))
        val client = api() ?: return Result.failure(AppException(AppError.Local(IllegalStateException("not paired"))))
        val epoch = generation.get()
        val current = resources[session]?.flow?.value?.data
        val card = agent(session)
        return try {
            val loaded = loadDirectHistory(client, session, card?.replyCursor, current?.events.orEmpty(), current?.cursor ?: 0, eventsLoaded = current != null)
            val deliveries = (current?.deliveries.orEmpty()) + deliveryIndex(loaded.events, loaded.deliveries)
            val result = Transcript(session, loaded.events, loaded.cursor, deliveries)
            if (epoch != generation.get()) return Result.success(Transcript(session))
            if (card != null) synchronized(cacheLock) { cache.remember(card, loaded.events, loaded.cursor); persistCache() }
            Result.success(result)
        } catch (e: AppException) {
            if (e.error.httpStatus == 404 || e.error.httpStatus == 403) synchronized(cacheLock) { cache.remove(session); persistCache() }
            Result.failure(e)
        }
    }

    // ---- Writes ----

    /**
     * Local bubbles of the unconfirmed sends and answers of [session] (negative cursors, oldest first). A
     * send the [events] already hold (its ACK was lost) is not drawn twice.
     */
    fun localEvents(session: String, events: List<TranscriptEvent> = emptyList(), snapshot: OutboxSnapshot = outbox.snapshot.value): List<TranscriptEvent> {
        val confirmed = events.filter { it.type == "user_message" }.flatMap { listOfNotNull(it.messageId, it.clientMessageId) }.toSet()
        return snapshot.entries(session).filter { (it.op == OutboxOps.SEND || it.op == OutboxOps.ANSWER) && it.id !in confirmed }
            .mapIndexed { index, entry -> localBubble(entry, -(index + 1L)) }
    }

    private fun localBubble(entry: OutboxEntry, cursor: Long): TranscriptEvent {
        val body = runCatching { AppJson.parseToJsonElement(entry.body) as? JsonObject }.getOrNull() ?: JsonObject(emptyMap())
        val text = body.str(if (entry.op == OutboxOps.ANSWER) "answer" else "content").orEmpty()
        return localPortalEvent(entry.id, cursor, text, body.obj("metadata"), entry.createdAt)
    }

    private fun metadata(attachments: List<String>, replyTo: Long?, choiceValue: String? = null): JsonObject? {
        if (attachments.isEmpty() && replyTo == null && choiceValue == null) return null
        return buildJsonObject {
            if (attachments.isNotEmpty()) put("attachments", JsonArray(attachments.distinct().map(::JsonPrimitive)))
            replyTo?.takeIf { it > 0 }?.let { put("reply_to", it) }
            choiceValue?.let { put("choice_value", it) }
        }
    }

    private fun now() = Instant.ofEpochMilli(clock.now()).toString()

    /**
     * Sends a message. A repeated tap with the same text, attachments and reply while the first is still
     * unconfirmed retries that message (same `client_message_id`) instead of creating a second one.
     */
    suspend fun send(session: String, content: String, attachments: List<String> = emptyList(), replyTo: Long? = null): OutboxResult? {
        if (Capability.PORTAL_MANAGE !in capabilities || (content.isBlank() && attachments.isEmpty())) return null
        val path = Endpoints.messages(session)
        val meta = metadata(attachments, replyTo)
        val body = { id: String -> buildJsonObject { put("client_message_id", id); put("content", content); meta?.let { put("metadata", it) } } }
        val result = write(session, path, OutboxOps.SEND, body) { existing -> existing.str("content") == content && existing.obj("metadata") == meta }
        // The text now lives in the message's local bubble; the composer starts empty.
        outbox.setDraft(session, "", null)
        return result
    }

    /** Answers [prompt]; [choiceValue] is the chosen value of a choice prompt (S2 `choices`), [replyTo] the message a typed answer quotes. */
    suspend fun answer(session: String, prompt: PendingPrompt, answer: String, choiceValue: String? = null, attachments: List<String> = emptyList(), replyTo: Long? = null): OutboxResult? {
        if (Capability.PORTAL_MANAGE !in capabilities || prompt.id.isBlank()) return null
        val path = Endpoints.answer(session, prompt.id)
        val meta = metadata(attachments, replyTo, choiceValue)
        val body = { id: String ->
            buildJsonObject { put("client_message_id", id); put("answer", answer); meta?.let { put("metadata", it) }; prompt.version?.takeIf { it > 0 }?.let { put("version", it) } }
        }
        return write(session, path, OutboxOps.ANSWER, body) { existing -> existing.str("answer") == answer && existing.obj("metadata") == meta }
    }

    /** Withdraws a queued message (`POST …/messages/:id/cancel`; the server accepts only `queued`). */
    suspend fun withdraw(session: String, messageId: String): OutboxResult? {
        if (Capability.PORTAL_MANAGE !in capabilities) return null
        return write(session, Endpoints.cancelMessage(session, messageId), OutboxOps.WITHDRAW, { JsonObject(emptyMap()) }) { true }
    }

    private suspend fun write(session: String, path: String, op: String, body: (String) -> JsonObject, same: (JsonObject) -> Boolean): OutboxResult? {
        val pending = outbox.snapshot.value.entries(session).lastOrNull { entry ->
            entry.op == op && entry.path == path && runCatching { (AppJson.parseToJsonElement(entry.body) as? JsonObject)?.let(same) }.getOrNull() == true
        }
        if (pending != null) return if (pending.failed) outbox.retry(pending.id) else outbox.sendInOrder(session, pending.id)
        val id = Idempotency.newKey()
        val entry = OutboxEntry(id, session, path, body(id).toString(), now(), type = op)
        outbox.enqueue(entry, attempt = false)
        return outbox.sendInOrder(session, id)
    }

    /** "Retry now" on an unconfirmed direct send or answer: the same id and frozen body. */
    suspend fun retry(entryId: String): OutboxResult? =
        outbox.snapshot.value.entries.firstOrNull { it.id == entryId && !it.room }?.let { outbox.retry(it.id) }

    /**
     * Drops a send refused for good. With [restoreDraft] ("Edit") its text and reply go back to the composer,
     * unless the operator already typed a new draft there; plain "Discard" drops the text too.
     */
    suspend fun discard(entryId: String, restoreDraft: Boolean = false): OutboxEntry? {
        val entry = outbox.snapshot.value.entries.firstOrNull { it.id == entryId && !it.room } ?: return null
        val dropped = outbox.discard(entry.id) ?: return null
        if (!restoreDraft) return dropped
        val body = runCatching { AppJson.parseToJsonElement(dropped.body) as? JsonObject }.getOrNull() ?: return dropped
        val meta = body.obj("metadata")
        val text = when {
            dropped.op == OutboxOps.SEND -> body.str("content").orEmpty()
            // A typed answer is edited like a message; a chosen button has no words to edit.
            dropped.op == OutboxOps.ANSWER && meta?.str("choice_value") == null -> body.str("answer").orEmpty()
            else -> return dropped
        }
        if (outbox.draft(dropped.conversation)?.text.isNullOrBlank()) outbox.setDraft(dropped.conversation, text, meta?.long("reply_to")?.toString())
        return dropped
    }

    /** Follows (push for every reply) or unfollows [session] on this device; an idempotent PUT. */
    suspend fun follow(session: String, followed: Boolean): ApiResult<Boolean> {
        val client = api() ?: return ApiResult.Err(AppError.Offline)
        return when (val answer = client.send("PUT", Endpoints.follow(session), FollowRequest(followed), FollowRequest.serializer(), FollowResponse.serializer())) {
            is ApiResult.Ok -> ApiResult.Ok(answer.value.followed)
            is ApiResult.Err -> answer
        }
    }

    // ---- Wipes ----

    private fun clearTranscripts() {
        generation.incrementAndGet()
        resources.values.forEach { it.reset() }
        resources.clear()
        synchronized(cacheLock) { cacheWipes++; cache.clear(); persistCache() }
    }

    /** Sign-out: transcripts and the cache go (the outbox is cleared by its own repository). */
    fun clear() { clearTranscripts(); opened.clear() }
}

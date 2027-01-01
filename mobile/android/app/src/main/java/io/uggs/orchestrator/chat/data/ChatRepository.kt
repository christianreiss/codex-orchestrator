package io.uggs.orchestrator.chat.data

import androidx.compose.runtime.Immutable
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.AppException
import io.uggs.orchestrator.core.network.Idempotency
import io.uggs.orchestrator.core.network.errorOrNull
import io.uggs.orchestrator.core.network.getOrThrow
import io.uggs.orchestrator.core.store.BlobWriter
import io.uggs.orchestrator.data.RefreshReason
import io.uggs.orchestrator.data.RefreshingResource
import io.uggs.orchestrator.data.Resource
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onCompletion
import kotlinx.coroutines.flow.onStart
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** The conversations as the list shows them. */
@Immutable
data class ConversationList(val rows: List<Conversation> = emptyList(), val nextCursor: Int? = null, val archived: Boolean = false)

/** One conversation: what the server stored, the answer as it arrives, and how fresh this is. */
@Immutable
data class Thread(
    val id: String,
    val detail: ConversationDetail? = null,
    val live: RunState? = null,
    /** False while the stream of a running answer is being picked up again. */
    val connected: Boolean = true,
    val loading: Boolean = false,
    val error: AppError? = null,
    /** Read from the server since it was opened, so its end is the end; what the device kept may be behind. */
    val fresh: Boolean = false,
) {
    /** The branch on show, with the running answer as far as it got. */
    val messages: List<Message> get() {
        val stored = detail?.messages.orEmpty()
        val run = detail?.run ?: return stored
        val parts = live?.takeIf { it.lastId > 0 }?.parts
        return stored.map { if (it.id != run.messageId) it else it.copy(status = "running", parts = if (parts == null) it.parts else mergeActions(parts, it.parts)) }
    }
}

/** Every file that was sent or made in it. */
fun ConversationDetail.files(): List<String> = messages.flatMap { message -> message.files.map { it.id } + message.parts.filterIsInstance<Part.File>().map { it.file.id } }

/** What the device keeps of the chat for a start without network: the list and the conversations opened last. */
@Serializable
private data class ChatCache(val version: Int = 1, val owner: String = "", val list: List<Conversation> = emptyList(), val threads: List<ConversationDetail> = emptyList())

/** What a write came to. */
sealed interface Outcome<out T> {
    data class Done<T>(val value: T) : Outcome<T>
    data class Refused(val error: AppError) : Outcome<Nothing>
}
fun <T> ApiResult<T>.outcome(): Outcome<T> = when (this) { is ApiResult.Ok -> Outcome.Done(value); is ApiResult.Err -> Outcome.Refused(error) }

/**
 * Iris Chat of one pairing: status, list, open conversations and their running answers. The server is the truth; the live
 * scope `chat` says what changed ([onChanged]). A running answer is followed only while somebody watches its conversation, so
 * the server knows when nobody looks and can say so with a push.
 */
class ChatRepository(
    private val scope: CoroutineScope,
    val api: ChatApi,
    private val writer: BlobWriter,
    private val owner: String,
    clock: () -> Long,
    private val lingerMs: Long = LINGER_MS,
    /** The conversation is gone, here or elsewhere. */
    private val onGone: (ConversationDetail) -> Unit = {},
) {
    private val statusState = RefreshingResource<ChatStatus>(clock) { result(api.status()) }
    val status: StateFlow<Resource<ChatStatus>> = statusState.flow
    suspend fun refreshStatus(reason: RefreshReason = RefreshReason.Open) = statusState.refresh(reason)

    // ---- The list ----

    private val listState = RefreshingResource<ConversationList>(clock) {
        // As many pages as are on show, so that a change does not fold the list back.
        val wanted = listState().value.data?.rows?.size ?: 0
        result(api.conversations()).mapCatching { first ->
            var rows = first.conversations
            var next = first.nextCursor
            while (next != null && rows.size < wanted) { val page = api.conversations(cursor = next).getOrThrow(); rows = rows + page.conversations; next = page.nextCursor }
            ConversationList(rows.distinctBy { it.id }, next)
        }
    }
    private fun listState() = list
    val list: StateFlow<Resource<ConversationList>> get() = listState.flow
    suspend fun refreshList(reason: RefreshReason = RefreshReason.Open) { listState.refresh(reason); persist() }
    suspend fun loadMore(): AppError? {
        val shown = list.value.data ?: return null
        val cursor = shown.nextCursor ?: return null
        return when (val page = api.conversations(cursor = cursor)) {
            is ApiResult.Err -> page.error
            is ApiResult.Ok -> { listState.update { it.copy(rows = (it.rows + page.value.conversations).distinctBy { row -> row.id }, nextCursor = page.value.nextCursor) }; null }
        }
    }
    /** How many conversations hold something new. */
    val unread: Flow<Int> = list.map { it.data?.rows.orEmpty().count { row -> row.unread } }.distinctUntilChanged()

    // ---- Conversations ----

    private val threads = MutableStateFlow<Map<String, Thread>>(emptyMap())
    /** Most recently used last; what falls out of [KEEP] is read again when it is opened. */
    private val recent = ArrayDeque<String>()
    private val watchers = mutableMapOf<String, Int>()
    private val followers = mutableMapOf<String, Pair<String, Job>>()

    /** The conversation while somebody shows it; its running answer is followed as long as this is collected. */
    fun watch(id: String): Flow<Thread> = threads.map { it[id] ?: Thread(id, loading = true) }.distinctUntilChanged()
        .onStart { enter(id) }.onCompletion { leave(id) }

    fun peek(id: String): Thread? = threads.value[id]
    /** Somebody has this conversation on the screen. */
    fun watched(id: String): Boolean = synchronized(watchers) { (watchers[id] ?: 0) > 0 }

    /** A push says that something happened there; the live link may be down. */
    fun changedElsewhere(id: String) { scope.launch { refreshList(RefreshReason.Live); if (watched(id)) load(id) } }

    private fun enter(id: String) {
        val first = synchronized(watchers) { watchers[id] = (watchers[id] ?: 0) + 1; recent.remove(id); recent.addLast(id); watchers[id] == 1 }
        // Nobody kept it up to date meanwhile.
        if (first) edit(id) { it.copy(fresh = false) }
        scope.launch { load(id) }
        followIfNeeded(id)
    }
    private fun leave(id: String) {
        // A turned device comes back within a moment; the stream goes on meanwhile.
        scope.launch {
            delay(lingerMs)
            synchronized(watchers) {
                val left = (watchers[id] ?: 1) - 1
                if (left > 0) watchers[id] = left else { watchers.remove(id); followers.remove(id)?.second?.cancel() }
            }
        }
    }

    suspend fun load(id: String) {
        edit(id) { it.copy(loading = true, error = if (it.detail == null) null else it.error) }
        when (val answer = api.conversation(id)) {
            is ApiResult.Ok -> show(answer.value)
            is ApiResult.Err -> {
                if (answer.error is AppError.NotFound) peek(id)?.detail?.let(onGone)
                edit(id) { it.copy(loading = false, error = answer.error, detail = if (answer.error is AppError.NotFound) null else it.detail) }
                if (answer.error is AppError.NotFound) listState.update { it.copy(rows = it.rows.filterNot { row -> row.id == id }) }
            }
        }
    }
    private fun show(detail: ConversationDetail) {
        val id = detail.conversation.id
        edit(id) { old ->
            val same = old.detail?.run != null && old.detail.run.id == detail.run?.id
            old.copy(detail = detail, live = if (same) old.live else null, loading = false, error = null, fresh = true)
        }
        followIfNeeded(id)
        persist()
    }
    private fun edit(id: String, change: (Thread) -> Thread) {
        threads.update { all ->
            val next = all + (id to change(all[id] ?: Thread(id)))
            val keep = synchronized(watchers) { while (recent.size > KEEP) recent.removeFirst(); recent.toSet() + watchers.keys + id }
            next.filterKeys { it in keep }
        }
    }

    private fun followIfNeeded(id: String) {
        val run = threads.value[id]?.detail?.run
        synchronized(watchers) {
            val current = followers[id]
            if (run == null || !watchedNow(id)) return
            if (current?.first == run.id && current.second.isActive) return
            current?.second?.cancel()
            followers[id] = run.id to scope.launch {
                val end = followRun(
                    open = { last -> api.events(run.id, last) },
                    from = threads.value[id]?.live ?: RunState(),
                    onConnected = { up -> edit(id) { if (it.connected == up) it else it.copy(connected = up) } },
                ) { state -> edit(id) { thread -> if (thread.detail?.run?.id == run.id) thread.copy(live = state) else thread } }
                when (end) {
                    is RunEnd.Finished -> {
                        edit(id) { thread ->
                            thread.copy(live = null, connected = true, detail = thread.detail?.let { detail -> detail.copy(run = null, messages = detail.messages.map { if (it.id == end.message.id) end.message else it }) })
                        }
                        persist()
                        load(id)
                    }
                    RunEnd.Gone -> load(id)
                }
            }
        }
    }
    private fun watchedNow(id: String) = (watchers[id] ?: 0) > 0

    /** The live scope `chat`: [ids] changed, or anything may have (null). */
    suspend fun onChanged(ids: Set<String>?, reason: RefreshReason = RefreshReason.Live) {
        if (status.value.data == null || ids == null) refreshStatus(reason)
        if (status.value.data?.enabled == false) return
        refreshList(reason)
        for (id in threads.value.keys) if (ids == null || id in ids) {
            if (watched(id)) load(id) else edit(id) { it.copy(live = null) }
        }
    }

    // ---- Writes ----

    /** Creates the conversation if it is new, then sends. The same ids may be sent again: the server answers with what it stored. */
    suspend fun send(id: String, create: CreateRequest?, request: SendRequest): Outcome<Unit> {
        if (create != null) api.create(create).errorOrNull()?.let { return Outcome.Refused(it) }
        return when (val sent = api.send(id, request)) {
            is ApiResult.Err -> Outcome.Refused(sent.error)
            is ApiResult.Ok -> {
                edit(id) { thread ->
                    val kept = thread.detail?.messages.orEmpty()
                    val cut = kept.indexOfFirst { it.parentId == request.parentId }
                    val head = thread.detail?.conversation ?: Conversation(id, selection = request.selection, projectId = create?.projectId, fleetAdmin = create?.fleetAdmin == true, memoryOff = create?.memoryOff == true)
                    thread.copy(
                        detail = ConversationDetail(head.copy(running = true), (if (cut < 0) kept else kept.take(cut)) + sent.value.message + sent.value.answer, sent.value.run, thread.detail?.documents.orEmpty()),
                        live = null, loading = false, error = null, fresh = true,
                    )
                }
                followIfNeeded(id)
                scope.launch { refreshList(RefreshReason.Action) }
                Outcome.Done(Unit)
            }
        }
    }
    suspend fun retry(id: String, message: String, selection: Selection, webSearch: Boolean, mode: String): Outcome<Unit> =
        when (val sent = api.retry(id, message, RetryRequest(Idempotency.newKey(), selection, webSearch, mode))) {
            is ApiResult.Err -> Outcome.Refused(sent.error)
            is ApiResult.Ok -> {
                edit(id) { thread ->
                    val kept = thread.detail?.messages.orEmpty()
                    val cut = kept.indexOfFirst { it.id == message }
                    thread.copy(detail = thread.detail?.copy(messages = (if (cut < 0) kept else kept.take(cut)) + sent.value.answer, run = sent.value.run), live = null)
                }
                followIfNeeded(id)
                Outcome.Done(Unit)
            }
        }
    suspend fun branch(id: String, message: String): Outcome<Unit> = when (val shown = api.branch(id, message)) {
        is ApiResult.Err -> Outcome.Refused(shown.error)
        is ApiResult.Ok -> { show(shown.value); Outcome.Done(Unit) }
    }
    suspend fun stop(id: String): AppError? = peek(id)?.detail?.run?.let { api.stop(it.id).errorOrNull() }

    suspend fun rename(id: String, title: String) = change(id, "title" to JsonPrimitive(title)) { it.copy(title = title) }
    suspend fun pin(id: String, on: Boolean) = change(id, "pinned" to JsonPrimitive(on)) { it.copy(pinned = on) }
    suspend fun archive(id: String, on: Boolean) = change(id, "archived" to JsonPrimitive(on)) { it.copy(archived = on) }
    suspend fun move(id: String, project: String?) = change(id, "project_id" to (project?.let(::JsonPrimitive) ?: JsonNull)) { it.copy(projectId = project) }
    suspend fun keep(id: String) = change(id, "temporary" to JsonPrimitive(false)) { it.copy(temporaryUntil = null) }
    suspend fun fleetAdmin(id: String, on: Boolean) = change(id, "fleet_admin" to JsonPrimitive(on)) { it.copy(fleetAdmin = on) }
    suspend fun memoryOff(id: String, off: Boolean) = change(id, "memory_off" to JsonPrimitive(off)) { it.copy(memoryOff = off) }
    suspend fun select(id: String, selection: Selection) = change(id, "selection" to AppJson.encodeToJsonElement(Selection.serializer(), selection)) { it.copy(selection = selection) }

    /** Shows the change at once and takes it back when the server refuses. */
    private suspend fun change(id: String, field: Pair<String, JsonElement>, apply: (Conversation) -> Conversation): AppError? {
        val before = peek(id)?.detail?.conversation ?: list.value.data?.rows?.firstOrNull { it.id == id }
        fun put(row: (Conversation) -> Conversation) {
            if (peek(id) != null) edit(id) { thread -> thread.copy(detail = thread.detail?.let { it.copy(conversation = row(it.conversation)) }) }
            listState.update { all -> all.copy(rows = all.rows.map { if (it.id == id) row(it) else it }) }
        }
        put(apply)
        val error = api.patch(id, JsonObject(mapOf(field))).errorOrNull()
        if (error != null && before != null) put { before }
        refreshList(RefreshReason.Action)
        return error
    }
    suspend fun delete(id: String): AppError? {
        api.delete(id).errorOrNull()?.takeIf { it !is AppError.NotFound }?.let { return it }
        peek(id)?.detail?.let(onGone)
        synchronized(watchers) { followers.remove(id)?.second?.cancel(); recent.remove(id) }
        threads.update { it - id }
        listState.update { all -> all.copy(rows = all.rows.filterNot { it.id == id }) }
        persist()
        return null
    }

    /** The user looked at it. */
    suspend fun seen(id: String) {
        if (api.seen(id) !is ApiResult.Ok) return
        if (peek(id) != null) edit(id) { thread -> thread.copy(detail = thread.detail?.let { it.copy(conversation = it.conversation.copy(unread = false)) }) }
        listState.update { all -> all.copy(rows = all.rows.map { if (it.id == id) it.copy(unread = false) else it }) }
    }

    /** Decides a card. What the server answers is what counts, also when somebody else was faster. */
    suspend fun decide(id: String, action: String, approve: Boolean, confirmText: String?): Outcome<ChatAction> = when (val decided = api.decide(action, approve, confirmText)) {
        is ApiResult.Err -> { load(id); Outcome.Refused(decided.error) }
        is ApiResult.Ok -> {
            fun List<Part>.with(card: ChatAction) = map { if (it is Part.Action && it.action.id == card.id) Part.Action(latest(it.action, card)) else it }
            edit(id) { thread ->
                thread.copy(live = thread.live?.let { it.copy(parts = it.parts.with(decided.value)) },
                    detail = thread.detail?.let { detail -> detail.copy(messages = detail.messages.map { it.copy(parts = it.parts.with(decided.value)) }) })
            }
            Outcome.Done(decided.value)
        }
    }

    // ---- Cache ----

    suspend fun restoreCache() {
        val epoch = writer.epoch
        val saved = runCatching { writer.read()?.let { AppJson.decodeFromString(ChatCache.serializer(), it) } }.getOrNull()?.takeIf { it.version == 1 && it.owner == owner } ?: return
        if (writer.epoch != epoch) return
        if (list.value.data == null) listState.set(ConversationList(saved.list))
        threads.update { now -> saved.threads.associate { it.conversation.id to Thread(it.conversation.id, it) } + now }
        synchronized(watchers) { for (thread in saved.threads) if (thread.conversation.id !in recent) recent.addFirst(thread.conversation.id) }
    }
    fun temporary(id: String): Boolean = (peek(id)?.detail?.conversation ?: list.value.data?.rows?.firstOrNull { it.id == id })?.temporaryUntil != null
    private var saving: Job? = null
    /** Soon, and once for many changes: the whole cache is written each time. */
    private fun persist() = synchronized(watchers) {
        if (saving?.isActive != true) saving = scope.launch { delay(SAVE_AFTER_MS); write() }
    }
    fun saveNow() { synchronized(watchers) { saving?.cancel(); saving = null }; write() }
    private fun write() {
        if (list.value.data == null && threads.value.isEmpty()) return
        val order = synchronized(watchers) { recent.toList().asReversed() }
        val now = threads.value
        var room = CACHE_CHARS
        // The newest first, as many as fit, and never a temporary one.
        val kept = order.mapNotNull { now[it]?.detail }.filter { it.conversation.temporaryUntil == null }.takeWhile { detail ->
            room -= detail.messages.sumOf { message -> message.parts.sumOf(::weight) + 400 }
            room > 0
        }
        writer.persist(AppJson.encodeToString(ChatCache.serializer(), ChatCache(owner = owner, list = list.value.data?.rows.orEmpty().take(CACHE_ROWS), threads = kept)))
    }
    private fun weight(part: Part): Int = when (part) {
        is Part.Text -> part.text.length
        is Part.Thinking -> part.text.length
        is Part.Code -> part.code.length + (part.output?.length ?: 0)
        is Part.Action -> part.action.text.length
        is Part.Search -> part.results.sumOf { it.url.length + it.title.length }
        else -> 200
    }

    /** Sign-out, or the right to chat is gone: nothing stays. */
    fun clear() {
        synchronized(watchers) { saving?.cancel(); followers.values.forEach { it.second.cancel() }; followers.clear(); recent.clear() }
        threads.value = emptyMap()
        listState.reset(); statusState.reset()
        writer.discard()
    }

    private fun <T> result(answer: ApiResult<T>): Result<T> = when (answer) { is ApiResult.Ok -> Result.success(answer.value); is ApiResult.Err -> Result.failure(AppException(answer.error)) }

    companion object {
        const val FILE = "iris-chat.bin"
        const val MAX_BYTES = 4 * 1024 * 1024
        /** Characters of conversations in the cache; in the worst case four bytes each. */
        private const val CACHE_CHARS = 900_000
        private const val CACHE_ROWS = 100
        private const val KEEP = 20
        private const val LINGER_MS = 3_000L
        private const val SAVE_AFTER_MS = 1_000L
    }
}

private val ACTION_RANK = mapOf("pending" to 0, "running" to 1)
/** A card only moves forward, so of two versions the further one is true. */
fun latest(a: ChatAction, b: ChatAction): ChatAction = if ((ACTION_RANK[b.state] ?: 2) > (ACTION_RANK[a.state] ?: 2)) b else a

/** A card decided while the answer is still written is newer in the stored message than in the stream. */
fun mergeActions(parts: List<Part>, stored: List<Part>): List<Part> {
    val known = stored.filterIsInstance<Part.Action>().associate { it.action.id to it.action }
    return if (known.isEmpty()) parts else parts.map { part -> if (part is Part.Action) known[part.action.id]?.let { Part.Action(latest(part.action, it)) } ?: part else part }
}

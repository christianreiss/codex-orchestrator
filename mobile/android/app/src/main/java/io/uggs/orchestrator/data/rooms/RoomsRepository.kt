package io.uggs.orchestrator.data.rooms

import io.uggs.orchestrator.core.live.LiveFrame
import io.uggs.orchestrator.core.live.RoomActivityActor
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.model.Room
import io.uggs.orchestrator.core.model.RoomChangesPage
import io.uggs.orchestrator.core.model.RoomManageRequest
import io.uggs.orchestrator.core.model.RoomPushMode
import io.uggs.orchestrator.core.model.RoomPushSetting
import io.uggs.orchestrator.core.model.RoomReadPage
import io.uggs.orchestrator.core.model.RoomView
import io.uggs.orchestrator.core.model.RoomsPage
import io.uggs.orchestrator.core.model.arr
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.model.strings
import io.uggs.orchestrator.core.model.text
import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.AppException
import io.uggs.orchestrator.core.network.Endpoints
import io.uggs.orchestrator.core.network.Idempotency
import io.uggs.orchestrator.core.network.getOrThrow
import io.uggs.orchestrator.core.store.BlobWriter
import io.uggs.orchestrator.core.time.Clock
import io.uggs.orchestrator.data.RefreshReason
import io.uggs.orchestrator.data.RefreshingResource
import io.uggs.orchestrator.data.Resource
import io.uggs.orchestrator.data.outbox.ConversationKeys
import io.uggs.orchestrator.data.outbox.Delivered
import io.uggs.orchestrator.data.outbox.OutboxEntry
import io.uggs.orchestrator.data.outbox.OutboxOps
import io.uggs.orchestrator.data.outbox.OutboxRepository
import io.uggs.orchestrator.data.outbox.OutboxResult
import io.uggs.orchestrator.data.outbox.OutboxSnapshot
import io.uggs.orchestrator.domain.RoomRecipients
import io.uggs.orchestrator.domain.forMembers
import io.uggs.orchestrator.domain.isLiveRoom
import io.uggs.orchestrator.domain.roomSendBody
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.time.Instant
import java.util.concurrent.atomic.AtomicInteger

/**
 * The room directory of one view. [view] `live` (S7, `rooms_live_protocol` ≥ 1) is filtered by the
 * server; `active` rows still need the client filter ([listed]). [fromCache]: restored from the offline
 * cache (members not reachable) and not yet confirmed by the server.
 */
data class RoomDirectory(
    val view: RoomView,
    val rooms: List<Room> = emptyList(),
    val nextOffset: Int? = null,
    /** False when the server's room service is switched off. */
    val enabled: Boolean = true,
    /** False after a 404: this server has no rooms. */
    val supported: Boolean = true,
    val fromCache: Boolean = false,
) {
    val serverFiltered: Boolean get() = view == RoomView.Live
    /** Rows the inbox lists: the server's live view, or the same predicate applied here ([isLiveRoom]). */
    fun listed(now: Long): List<Room> = if (serverFiltered || view == RoomView.History) rooms else rooms.filter { isLiveRoom(it, now) }
}

/** The open room: its [events] (confirmed server rows, oldest first) and how they are being loaded. */
data class RoomTimeline(
    val roomId: String,
    val room: Room? = null,
    val events: List<JsonObject> = emptyList(),
    /** History cursor for "Earlier messages"; null when the start of the room is loaded. */
    val nextBefore: String? = null,
    val loading: Boolean = false,
    val error: AppError? = null,
    /** Completed reads since the room was opened (a pending jump is "not loaded" only after one). */
    val syncs: Int = 0,
    /** This device's push mode, once loaded (`room_notifications_protocol` 1). */
    val pushMode: RoomPushMode? = null,
    val fromCache: Boolean = false,
)

/**
 * Rooms: the directory, the open room's timeline, live activity and room sends.
 * Replaces 0.x `RoomChats` without Compose state. The offline cache keeps the 0.x file and format
 * ([RoomHistoryCache]). Room sends go through the [outbox] (`room_send` ops), so they survive a restart
 * and are retried with the same `client_request_id`.
 *
 * [scope] is the session's scope (cancelled at sign-out). [cacheWriter] persists the offline cache.
 */
class RoomsRepository(
    private val scope: CoroutineScope,
    private val api: () -> ApiClient?,
    private val outbox: OutboxRepository,
    private val cacheWriter: BlobWriter,
    private val clock: Clock,
    private val owner: String,
) {
    private val cacheLock = Any()
    private var cache = RoomHistoryCache(owner)
    /** Counts content wipes, fencing a cache restore that started earlier. */
    @Volatile var cacheWipes = 0L; private set
    /** Bumped on wipes (sign-out, content loss): fences every read in flight. */
    private val generation = AtomicInteger()
    /** Bumped on open/close: fences reads of a room that is no longer open. */
    private val selection = AtomicInteger()
    /** Bumped on a view switch: fences directory pages of the previous view. */
    private val directoryEpoch = AtomicInteger()
    private val readLock = Mutex()

    @Volatile var protocols = RoomProtocols(); private set
    /** Null until the first [applyMe]: unknown rights mean no read and no wipe (a cold start must not drop the cache). */
    @Volatile private var capabilities: Set<String>? = null
    @Volatile private var history = false
    private val hintLock = Any()
    private var pendingHints: MutableSet<String>? = mutableSetOf()
    private var hintsAll = true

    private val directoryResource = RefreshingResource(clock::now) { reason -> loadDirectory(reason) }
    val directory: StateFlow<Resource<RoomDirectory>> = directoryResource.flow

    private val timelineState = MutableStateFlow<RoomTimeline?>(null)
    val timeline: StateFlow<RoomTimeline?> = timelineState.asStateFlow()

    private val activityState = MutableStateFlow<Map<String, RoomActivity>>(emptyMap())
    /** Ephemeral `room_activity` per room; never persisted. */
    val activity: StateFlow<Map<String, RoomActivity>> = activityState.asStateFlow()

    init {
        scope.launch { outbox.delivered.collect { if (it.entry.op == OutboxOps.ROOM_SEND) roomSent(it) } }
    }

    private fun key(roomId: String) = ConversationKeys.room(roomId)
    private val view: RoomView get() = when { history -> RoomView.History; protocols.live -> RoomView.Live; else -> RoomView.Active }

    /** Protocol flags and capabilities from `/me`; they describe the server, so [clear] keeps them. */
    fun applyMe(me: Me) { protocols = RoomProtocols.from(me); capabilities = me.capabilities.toSet() }
    private val granted: Set<String> get() = capabilities.orEmpty()

    /** An empty cache deletes the file even when this process never wrote it (`persist(null)` would be skipped then). */
    private fun persistCache() { if (cache.isEmpty) cacheWriter.discard() else cacheWriter.persist(cache.json()) }
    private inline fun <T> withCache(persist: Boolean = true, block: RoomHistoryCache.() -> T): T =
        synchronized(cacheLock) { cache.block().also { if (persist) persistCache() } }

    /**
     * Adopts the cache from disk at cold start: rooms render before the server answers. Live data loaded
     * meanwhile wins; a wipe that happened during the read discards it.
     */
    suspend fun restoreCache() {
        val wipes = cacheWipes
        val saved = withContext(Dispatchers.IO) { cacheWriter.read() }
        val restored = RoomHistoryCache(owner, saved)
        synchronized(cacheLock) {
            if (wipes != cacheWipes || !cache.isEmpty || restored.isEmpty) return
            cache = restored
        }
        if (directoryResource.flow.value.data == null && !history) directoryResource.set(RoomDirectory(view, restored.rooms(), fromCache = true))
        timelineState.update { tl -> if (tl != null && tl.events.isEmpty()) tl.copy(events = restored.events(tl.roomId), fromCache = true) else tl }
    }

    /** Switches between the main directory and History; each keeps its own pagination. */
    fun showHistory(value: Boolean) {
        if (history == value) return
        directoryEpoch.incrementAndGet(); history = value
        directoryResource.set(RoomDirectory(view))
    }

    /**
     * Reloads the directory and, when it changed, the open room. With delta sync `/rooms/changes` says
     * which rooms changed, and the open room is only read (as a delta) when it did or a live [rooms] hint
     * (S1) names it; without the change log, hints narrow the read to the named rooms. The directory is
     * always reloaded: reachability is not change-logged.
     */
    suspend fun refresh(reason: RefreshReason, rooms: Set<String>? = null) {
        synchronized(hintLock) { if (rooms == null) hintsAll = true else pendingHints?.addAll(rooms) }
        directoryResource.refresh(reason)
    }

    private fun takeHints(): Set<String>? = synchronized(hintLock) {
        val hints = if (hintsAll) null else pendingHints?.toSet()
        hintsAll = false; pendingHints = mutableSetOf()
        hints
    }

    private suspend fun loadDirectory(@Suppress("UNUSED_PARAMETER") reason: RefreshReason): Result<RoomDirectory> {
        val hints = takeHints()
        val currentView = view
        val client = api() ?: return Result.failure(AppException(AppError.Local(IllegalStateException("not paired"))))
        val caps = capabilities
            ?: return directoryResource.flow.value.data?.let { Result.success(it) } ?: Result.failure(AppException(AppError.Local(IllegalStateException("rights not known yet"))))
        if (Capability.MESSAGING_READ !in caps) { clear(); return Result.success(RoomDirectory(currentView)) }
        if (Capability.MESSAGING_CONTENT !in caps) dropContent()
        // Fences are taken after this load's own wipes, so they only catch wipes that happen while it runs.
        val epoch = generation.get()
        val viewEpoch = directoryEpoch.get()
        fun stale() = epoch != generation.get() || viewEpoch != directoryEpoch.get()
        val delta = protocols.delta
        var changed: Set<String>? = null
        var nextChanges: Long? = null
        if (delta) {
            val listing = changedRooms(client, withCache(persist = false) { changesAfter })
            if (stale()) return Result.success(current(currentView))
            if (listing != null && listing.enabled) {
                nextChanges = listing.next
                if (!listing.resync && withCache(persist = false) { changesAfter } != null) changed = listing.rooms
            }
        }
        val page = when (val answer = client.get(Endpoints.rooms(currentView), RoomsPage.serializer())) {
            is ApiResult.Ok -> answer.value
            is ApiResult.Err -> {
                if (answer.error.httpStatus == 404) { if (!stale()) clear(); return Result.success(RoomDirectory(currentView, supported = false)) }
                return Result.failure(AppException(answer.error))
            }
        }
        if (stale()) return Result.success(current(currentView))
        val previous = directoryResource.flow.value.data?.takeIf { it.view == currentView }
        // A refresh replaces the first page but preserves explicitly loaded older rooms.
        val rows = page.rooms.filter { it.id.isNotBlank() }
        val merged = if (page.hasMore) rows + previous?.rooms.orEmpty().filter { old -> rows.none { it.id == old.id } } else rows
        val next = page.nextOffset?.let { maxOf(previous?.nextOffset ?: 0, it) }
        withCache {
            if (currentView != RoomView.History) rememberRooms(merged)
            // Stored only once the directory it covers is loaded.
            nextChanges?.let { changesAfter = it }
        }
        if (!page.enabled) close()
        val result = RoomDirectory(currentView, merged, next, page.enabled)
        timelineState.value?.roomId?.let { id ->
            // The change log is authoritative where it exists; a hint adds to it (the log entry may have been
            // consumed by an earlier refresh). Without the log, hints narrow the sync to the named rooms.
            val due = if (changed != null) id in changed || hints?.contains(id) == true else hints == null || id in hints
            if (page.enabled && Capability.MESSAGING_CONTENT in caps && due) sync(id)
        }
        return Result.success(result)
    }

    private fun current(view: RoomView) = directoryResource.flow.value.data?.takeIf { it.view == view } ?: RoomDirectory(view)

    private data class RoomChanges(val rooms: Set<String>, val next: Long, val resync: Boolean, val enabled: Boolean)

    /** `/rooms/changes` from [after] (0 at first), following `has_more` up to [ROOM_CHANGES_MAX_PAGES]; null if unsupported. */
    private suspend fun changedRooms(client: ApiClient, after: Long?): RoomChanges? {
        var cursor = after ?: 0
        val changed = linkedSetOf<String>()
        repeat(ROOM_CHANGES_MAX_PAGES) {
            val page = when (val answer = client.get(Endpoints.roomChanges(cursor.toString()), RoomChangesPage.serializer())) {
                is ApiResult.Ok -> answer.value
                is ApiResult.Err -> if (answer.error.httpStatus == 404 || answer.error.httpStatus == 400) return null else throw AppException(answer.error)
            }
            if (!page.enabled) return RoomChanges(emptySet(), cursor, resync = false, enabled = false)
            val next = (page.nextAfter ?: cursor).coerceAtLeast(0)
            if (page.resync) return RoomChanges(emptySet(), next, resync = true, enabled = true)
            page.rooms.mapNotNull { it.roomId.takeIf(String::isNotBlank) }.forEach(changed::add)
            cursor = maxOf(cursor, next)
            if (!page.hasMore) return RoomChanges(changed, cursor, resync = false, enabled = true)
        }
        // Too many pages: continue from here next time, and read everything now.
        return RoomChanges(emptySet(), cursor, resync = true, enabled = true)
    }

    /** Loads the next directory page of the current view. */
    suspend fun loadMore() {
        val dir = directoryResource.flow.value.data ?: return
        val offset = dir.nextOffset ?: return
        val viewEpoch = directoryEpoch.get(); val epoch = generation.get()
        val page = api()?.get(Endpoints.rooms(dir.view, offset), RoomsPage.serializer())?.getOrThrow() ?: return
        if (viewEpoch != directoryEpoch.get() || epoch != generation.get()) return
        directoryResource.update { it.copy(rooms = (it.rooms + page.rooms.filter { r -> r.id.isNotBlank() }).distinctBy(Room::id), nextOffset = page.nextOffset) }
    }

    // ---- The open room ----

    /** Opens [roomId]: saved events render at once (also offline); a read (delta when possible) follows. */
    fun open(roomId: String, room: Room? = null) {
        selection.incrementAndGet()
        val (events, cursor) = withCache(persist = false) {
            val events = events(roomId)
            // A delta-synced cache has no server history cursor; the oldest cached event gives it.
            events to (if (protocols.delta && after(roomId) != null && hasEarlier(roomId)) events.firstOrNull()?.let(::roomHistoryCursor) else null)
        }
        val known = room ?: directoryResource.flow.value.data?.rooms?.firstOrNull { it.id == roomId }
        timelineState.value = RoomTimeline(roomId, known, events, cursor, fromCache = events.isNotEmpty())
        scope.launch { sync(roomId) }
    }

    fun close() { selection.incrementAndGet(); timelineState.value = null }

    /**
     * Closes [roomId] only while it is still the open room: a two-pane switch opens the next room before the
     * previous screen leaves, and that screen must not close the new one.
     */
    fun close(roomId: String) {
        if (timelineState.value?.roomId != roomId) return
        selection.incrementAndGet()
        timelineState.update { if (it?.roomId == roomId) null else it }
    }

    /** Brings [roomId] (when open) up to date: a delta read from its cached cursor, else a full read. */
    suspend fun sync(roomId: String) = readLock.withLock {
        if (protocols.delta && withCache(persist = false) { after(roomId) } != null) readDeltaLocked(roomId) else readLocked(roomId, null)
    }

    /** "Earlier messages" of the open room. */
    suspend fun older() {
        val tl = timelineState.value ?: return
        val before = tl.nextBefore ?: return
        readLock.withLock { readLocked(tl.roomId, before) }
    }

    private fun isCurrent(epoch: Int, view: Int, roomId: String) =
        epoch == generation.get() && view == selection.get() && timelineState.value?.roomId == roomId && Capability.MESSAGING_CONTENT in granted

    private inline fun updateTimeline(roomId: String, view: Int, transform: (RoomTimeline) -> RoomTimeline) {
        timelineState.update { tl -> if (tl != null && tl.roomId == roomId && view == selection.get()) transform(tl) else tl }
    }

    private suspend fun readLocked(roomId: String, before: String?) {
        val epoch = generation.get(); val view = selection.get()
        if (!isCurrent(epoch, view, roomId)) return
        val client = api() ?: return
        updateTimeline(roomId, view) { it.copy(loading = true) }
        try {
            val body = buildJsonObject { put("room_id", roomId); before?.let { put("before", it) } }
            val page = client.send("POST", Endpoints.ROOMS_READ, body, JsonObject.serializer(), RoomReadPage.serializer()).getOrThrow()
            if (!isCurrent(epoch, view, roomId)) return
            val tl = timelineState.value ?: return
            val events = mergeRoomEvents(tl.events, page.events)
            val nextBefore = if (before != null || tl.nextBefore == null) page.nextBefore?.takeIf { it.isNotBlank() } else tl.nextBefore
            // A newest-page read carries the change head taken with it; an older page keeps the cursor
            // the newer events are current to.
            val after = if (!protocols.delta) null else if (before == null) page.nextAfter?.takeIf { it >= 0 } else withCache(persist = false) { after(roomId) }
            withCache { rememberEvents(roomId, events, after, nextBefore != null) }
            page.room?.let(::patchRow)
            updateTimeline(roomId, view) { it.copy(room = page.room ?: it.room, events = events, nextBefore = nextBefore, error = null, fromCache = false) }
        } catch (e: CancellationException) { throw e }
        catch (e: Exception) { readFailed(e, roomId, epoch, view) }
        finally { if (epoch == generation.get()) updateTimeline(roomId, view) { it.copy(loading = false, syncs = it.syncs + 1) } }
    }

    /**
     * Delta read (`after`): new events and receipt updates merge into the timeline, members and status
     * replace the room. `resync`, or more than [ROOM_DELTA_MAX_PAGES] pages, reads in full.
     */
    private suspend fun readDeltaLocked(roomId: String) {
        val epoch = generation.get(); val view = selection.get()
        if (!isCurrent(epoch, view, roomId)) return
        var after = withCache(persist = false) { after(roomId) } ?: return readLocked(roomId, null)
        val client = api() ?: return
        updateTimeline(roomId, view) { it.copy(loading = true) }
        var finished = true
        try {
            val start = timelineState.value ?: return
            val earlier = start.nextBefore != null || withCache(persist = false) { hasEarlier(roomId) }
            var merged = start.events
            var room: Room? = null
            var pages = 0
            while (true) {
                val body = buildJsonObject { put("room_id", roomId); put("after", after) }
                val page = client.send("POST", Endpoints.ROOMS_READ, body, JsonObject.serializer(), RoomReadPage.serializer()).getOrThrow()
                if (!isCurrent(epoch, view, roomId)) return
                if (page.resync) { finished = false; readLocked(roomId, null); return }
                room = page.room ?: room
                merged = mergeRoomDelta(merged, page.events, earlier)
                after = maxOf(after, page.nextAfter ?: after)
                if (!page.hasMore) break
                if (++pages >= ROOM_DELTA_MAX_PAGES) { finished = false; readLocked(roomId, null); return }
            }
            withCache { rememberEvents(roomId, merged, after, earlier) }
            room?.let(::patchRow)
            updateTimeline(roomId, view) { it.copy(room = room ?: it.room, events = merged, error = null, fromCache = false) }
        } catch (e: CancellationException) { throw e }
        catch (e: Exception) { readFailed(e, roomId, epoch, view) }
        finally { if (finished && epoch == generation.get()) updateTimeline(roomId, view) { it.copy(loading = false, syncs = it.syncs + 1) } }
    }

    /**
     * A read failed. 403/404/410 mean the room is gone for this operator: its content, cache and room
     * sends go. Other errors (including 401, which only holds the session) keep everything.
     */
    private fun readFailed(e: Exception, roomId: String, epoch: Int, view: Int) {
        if (!isCurrent(epoch, view, roomId)) return
        val error = (e as? AppException)?.error ?: AppError.Local(e)
        if (error.httpStatus in setOf(403, 404, 410)) {
            updateTimeline(roomId, view) { it.copy(events = emptyList(), room = null) }
            scope.launch { outbox.clearWhere { it == key(roomId) } }
            withCache { forget(roomId) }
        }
        updateTimeline(roomId, view) { it.copy(error = error) }
    }

    /** Server `unread` / `read_at` of a read response onto the directory row. */
    private fun patchRow(room: Room) {
        if (room.id.isBlank() || (room.unread == null && room.readAt == null)) return
        directoryResource.update { dir ->
            dir.copy(rooms = dir.rooms.map { row -> if (row.id != room.id) row else row.copy(unread = room.unread ?: row.unread, readAt = room.readAt ?: row.readAt) })
        }
    }

    /** Marks the open room seen through [through] (the newest seen event's exact `created_at`). */
    suspend fun seen(roomId: String, through: String): Boolean {
        val epoch = generation.get()
        val client = api() ?: return false
        val body = buildJsonObject { put("room_id", roomId); put("through", through) }
        val ok = client.send("POST", Endpoints.ROOMS_SEEN, body, JsonObject.serializer(), JsonObject.serializer()) is ApiResult.Ok
        if (ok && epoch == generation.get()) readElsewhere(roomId, through)
        return ok
    }

    /** The operator read [roomId] (here, on another device, or from a notification): its row is read. */
    fun readElsewhere(roomId: String, readAt: String?) {
        directoryResource.update { dir ->
            dir.copy(rooms = dir.rooms.map { if (it.id == roomId) it.copy(unread = 0, readAt = readAt?.takeIf(String::isNotBlank) ?: it.readAt) else it })
        }
    }

    // ---- Push modes ----

    /** Loads this device's push mode of the open room (`room_notifications_protocol` 1 only). */
    suspend fun loadPushMode(roomId: String): RoomPushMode? {
        if (!protocols.notifications) return null
        val view = selection.get()
        val mode = api()?.get(Endpoints.roomNotifications(roomId), RoomPushSetting.serializer())?.getOrNullMode() ?: return null
        updateTimeline(roomId, view) { it.copy(pushMode = mode) }
        return mode
    }

    /** Sets the push mode; an idempotent PUT. The choice shows at once and is taken back on failure. */
    suspend fun setPushMode(roomId: String, mode: RoomPushMode): ApiResult<RoomPushMode> {
        if (!protocols.notifications) return ApiResult.Err(AppError.Local(IllegalStateException("room notifications unsupported")))
        val client = api() ?: return ApiResult.Err(AppError.Offline)
        val view = selection.get()
        val previous = timelineState.value?.takeIf { it.roomId == roomId }?.pushMode
        updateTimeline(roomId, view) { it.copy(pushMode = mode) }
        return when (val answer = client.send("PUT", Endpoints.roomNotifications(roomId), RoomPushSetting(mode.wire), RoomPushSetting.serializer(), RoomPushSetting.serializer())) {
            is ApiResult.Ok -> {
                val saved = RoomPushMode.fromWire(answer.value.mode) ?: mode
                updateTimeline(roomId, view) { it.copy(pushMode = saved) }
                ApiResult.Ok(saved)
            }
            is ApiResult.Err -> { updateTimeline(roomId, view) { it.copy(pushMode = previous) }; answer }
        }
    }

    private fun ApiResult<RoomPushSetting>.getOrNullMode(): RoomPushMode? = (this as? ApiResult.Ok)?.value?.mode?.let(RoomPushMode::fromWire)

    /** Ends a conference ("End conference"); [requestId] is kept by the caller for a retry after a lost answer. */
    suspend fun closeRoom(roomId: String, requestId: String): ApiResult<JsonObject> {
        val client = api() ?: return ApiResult.Err(AppError.Offline)
        return client.send("POST", Endpoints.ROOMS_MANAGE, RoomManageRequest(requestId, roomId, "close"), RoomManageRequest.serializer(), JsonObject.serializer(), requestId)
    }

    // ---- Sends ----

    /** Local bubbles of the unconfirmed sends of [roomId], oldest first, drawn after the server events. */
    fun localEvents(roomId: String, snapshot: OutboxSnapshot = outbox.snapshot.value): List<JsonObject> =
        snapshot.entries(key(roomId)).filter { it.op == OutboxOps.ROOM_SEND }.map(::roomLocalEvent)

    /**
     * Sends a message to [roomId]. It is persisted (frozen body, new `client_request_id`) before any request,
     * and the draft moves into its local bubble at once. Older unconfirmed sends of the room go first, so
     * messages keep their order. Returns the new send's attempt, null when nothing was sent. [immediate] is what
     * the switch "Deliver during the current turn" shows. Only what differs from the server's own rule is written:
     * on, or off for the fleet owner. It is frozen into the body (also across a restart) and dropped on a server
     * without `room_send_timing_protocol`.
     */
    suspend fun send(roomId: String, content: String, attachments: List<String> = emptyList(), recipients: RoomRecipients = RoomRecipients.Share, replyTo: String? = null, immediate: Boolean? = null): OutboxResult? {
        val caps = granted
        if (Capability.MESSAGING_MANAGE !in caps || Capability.MESSAGING_CONTENT !in caps) return null
        val room = timelineState.value?.takeIf { it.roomId == roomId }?.room ?: directoryResource.flow.value.data?.rooms?.firstOrNull { it.id == roomId }
        if (room?.status != "open") return null
        if (content.isBlank() && attachments.isEmpty()) return null
        val id = Idempotency.newKey()
        val body = roomSendBody(roomId, id, content, attachments, recipients.forMembers(room.members), replyTo, immediate?.takeIf { protocols.sendTiming && (it || protocols.owner) })
        val entry = OutboxEntry(id, key(roomId), Endpoints.ROOMS_SEND, body.toString(), Instant.ofEpochMilli(clock.now()).toString(), type = OutboxOps.ROOM_SEND)
        outbox.enqueue(entry, attempt = false)
        outbox.setDraft(key(roomId), "", null)
        return outbox.sendInOrder(key(roomId), entry.id)
    }

    /** "Retry now" from a bubble; also re-arms a definitively failed send (same id and body). */
    suspend fun retry(entryId: String): OutboxResult? = outbox.snapshot.value.entries.firstOrNull { it.id == entryId && it.room }?.let { outbox.retry(it.id) }

    /**
     * Drops a definitively failed send. With [restoreDraft] ("Edit") its text and reply return to an empty
     * composer; without it ("Discard") the text goes too.
     */
    suspend fun discard(entryId: String, restoreDraft: Boolean = true): OutboxEntry? {
        val entry = outbox.snapshot.value.entries.firstOrNull { it.id == entryId && it.room } ?: return null
        val dropped = outbox.discard(entry.id) ?: return null
        if (!restoreDraft) return dropped
        val body = runCatching { AppJson.parseToJsonElement(dropped.body) as? JsonObject }.getOrNull() ?: return dropped
        if (outbox.draft(dropped.conversation) == null) outbox.setDraft(dropped.conversation, body.str("content").orEmpty(), body.text("reply_to"))
        return dropped
    }

    /** A room send was confirmed: the stored event replaces its bubble without a gap, then the room syncs. */
    private suspend fun roomSent(delivered: Delivered) {
        val roomId = roomIdOf(delivered.entry) ?: return
        acceptedRoomEvent(delivered.response, roomId)?.let { event ->
            timelineState.update { tl -> if (tl?.roomId == roomId) tl.copy(events = mergeRoomEvents(tl.events, listOf(event))) else tl }
        }
        if (timelineState.value?.roomId == roomId) sync(roomId)
    }

    /** Attachment ids of a frozen room send (for upload cleanup after delivery). */
    fun attachmentsOf(entry: OutboxEntry): List<String> =
        runCatching { (AppJson.parseToJsonElement(entry.body) as JsonObject).arr("attachments")?.strings().orEmpty() }.getOrDefault(emptyList())

    // ---- Live activity ----

    fun onActivity(frame: LiveFrame.RoomActivity) {
        activityState.update { applyRoomActivity(it, frame.roomId, frame.actors, frame.ttlSeconds, clock.elapsed()) }
    }

    fun activeActors(roomId: String): List<RoomActivityActor> = activeRoomActors(activityState.value, roomId, clock.elapsed())

    /** Working members per room from unexpired frames (they win over the snapshot's `working_count`). */
    fun workingByRoom(): Map<String, Int> {
        val now = clock.elapsed()
        return activityState.value.filterValues { it.expiresAt > now }.mapValues { it.value.actors.size }
    }

    // ---- Wipes ----

    /** Content access lost: the open room closes, cached content and room sends and drafts go; the directory stays. */
    private suspend fun dropContent() {
        generation.incrementAndGet(); close()
        outbox.clearWhere(match = ConversationKeys::isRoom)
        // A cache that was never restored may still hold content on disk: then the file goes as a whole.
        synchronized(cacheLock) { cacheWipes++; cache.stripContent(); persistCache() }
    }

    /** Sign-out, revocation or loss of room access: wipes the directory, the cache and room sends and drafts. */
    suspend fun clear() {
        generation.incrementAndGet(); selection.incrementAndGet(); directoryEpoch.incrementAndGet()
        timelineState.value = null; activityState.value = emptyMap(); history = false
        directoryResource.reset()
        outbox.clearWhere(match = ConversationKeys::isRoom)
        synchronized(cacheLock) { cacheWipes++; cache.clear(); persistCache() }
    }
}

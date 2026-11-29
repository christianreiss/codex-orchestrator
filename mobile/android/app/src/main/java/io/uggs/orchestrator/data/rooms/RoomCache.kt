package io.uggs.orchestrator.data.rooms

import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Room
import io.uggs.orchestrator.core.model.arr
import io.uggs.orchestrator.core.model.bool
import io.uggs.orchestrator.core.model.int
import io.uggs.orchestrator.core.model.long
import io.uggs.orchestrator.core.model.objects
import io.uggs.orchestrator.core.model.present
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.store.SessionFiles
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Offline copy of the room directory (first loaded rows of the main view) and the newest [MAX_EVENTS]
 * events of recently read rooms, so rooms render at cold start and without a connection until the
 * server answers (carried from 0.x `RoomHistoryCache`, same file and document format, so 0.10.2 caches
 * survive the upgrade). Confirmed server rows only: cached rows confer no live presence (members restore
 * as not reachable). Room content is only kept while `agent_messaging.reveal_content` is granted
 * ([stripContent] otherwise).
 *
 * Delta sync keeps each timeline's `next_after` change cursor and whether older history exists beside
 * its events, plus the `/rooms/changes` cursor; all are optional fields of version 1. The 0.10.2 `pinned`
 * field (room annotations, removed in 1.0) is ignored on read and no longer written.
 *
 * Not thread-safe: the repository confines it behind one lock.
 */
class RoomHistoryCache(private val owner: String, saved: String? = null) {
    companion object {
        const val VERSION = 1
        const val MAX_ROOMS = 200
        const val MAX_TIMELINES = 20
        const val MAX_EVENTS = 100
        const val MAX_BYTES = SessionFiles.ROOMS_MAX_BYTES
        const val FILE = SessionFiles.ROOMS

        private fun cachedRoom(room: JsonObject): Room? = runCatching {
            AppJson.decodeFromJsonElement(Room.serializer(), room).let { it.copy(members = it.members.map { m -> m.copy(reachable = false) }) }
        }.getOrNull()
    }

    private var directory: List<JsonObject> = emptyList()
    private val timelines = linkedMapOf<String, List<JsonObject>>()
    /** Delta cursor (`next_after`) per cached timeline; dropped with the timeline. */
    private val cursors = mutableMapOf<String, Long>()
    /** Timelines that may have events older than their first cached event. */
    private val earlier = mutableSetOf<String>()
    /** `/rooms/changes` cursor; null until the first change listing. */
    var changesAfter: Long? = null

    init {
        try {
            val document = saved?.takeIf { it.toByteArray(Charsets.UTF_8).size <= MAX_BYTES }?.let { AppJson.parseToJsonElement(it) as? JsonObject }
            if (document != null && document.int("version") == VERSION && owner.isNotBlank() && document.str("owner") == owner) {
                directory = (document["rooms"] as JsonArray).map { it as JsonObject }.filter { !it.str("id").isNullOrBlank() }
                for (element in document["timelines"] as JsonArray) {
                    val entry = element as JsonObject
                    val events = (entry["events"] as JsonArray).map { it as JsonObject }.filter { !it.str("id").isNullOrBlank() }
                    val id = entry.str("room_id")!!
                    if (events.isNotEmpty()) {
                        timelines[id] = events.takeLast(MAX_EVENTS)
                        entry.long("after")?.takeIf { it >= 0 }?.let { cursors[id] = it }
                        if (entry.bool("earlier") == true || events.size > MAX_EVENTS) earlier.add(id)
                    }
                }
                changesAfter = document.long("changes_after")?.takeIf { it >= 0 }
                trim()
            }
        } catch (_: Exception) { clear() }
    }

    val isEmpty get() = directory.isEmpty() && timelines.isEmpty()

    /** The cached directory rows, members not reachable. */
    fun rooms(): List<Room> = directory.mapNotNull(::cachedRoom)
    fun events(roomId: String): List<JsonObject> = timelines[roomId].orEmpty()

    fun rememberRooms(rooms: List<Room>) {
        directory = rooms.take(MAX_ROOMS).map { AppJson.encodeToJsonElement(Room.serializer(), it) as JsonObject }
        trim()
    }

    /**
     * Keeps the newest events of [roomId]; it becomes the most recently used room. [after] is the delta
     * cursor these events are current to (null keeps none); [hasEarlier] whether older history exists
     * before them (also true when the tail was cut here).
     */
    fun rememberEvents(roomId: String, events: List<JsonObject>, after: Long? = null, hasEarlier: Boolean = false) {
        timelines.remove(roomId); cursors.remove(roomId); earlier.remove(roomId)
        val tail = events.filter { !it.str("id").isNullOrBlank() && !it.present("local_send_id") }.takeLast(MAX_EVENTS)
        if (tail.isNotEmpty()) {
            timelines[roomId] = tail
            after?.let { cursors[roomId] = it }
            if (hasEarlier || events.size > tail.size) earlier.add(roomId)
        }
        trim()
    }
    fun after(roomId: String): Long? = cursors[roomId]?.takeIf { roomId in timelines }
    fun hasEarlier(roomId: String): Boolean = roomId in earlier

    fun forget(roomId: String) { timelines.remove(roomId); cursors.remove(roomId); earlier.remove(roomId) }
    /** Drops every room's content, keeping only the directory (and its change cursor). */
    fun stripContent() { timelines.clear(); cursors.clear(); earlier.clear() }
    fun clear() { directory = emptyList(); timelines.clear(); cursors.clear(); earlier.clear(); changesAfter = null }

    fun json(): String = buildJsonObject {
        put("version", VERSION); put("owner", owner)
        put("rooms", JsonArray(directory))
        put("timelines", JsonArray(timelines.map { (id, events) ->
            buildJsonObject {
                put("room_id", id); put("events", JsonArray(events))
                cursors[id]?.let { put("after", it) }
                if (id in earlier) put("earlier", true)
            }
        }))
        changesAfter?.let { put("changes_after", JsonPrimitive(it)) }
    }.toString()

    /** Over budget, the least recently read room loses half its events, then whole rooms go, then directory rows. */
    private fun trim() {
        while (timelines.size > MAX_TIMELINES) forget(timelines.keys.first())
        while (!isEmpty && json().toByteArray(Charsets.UTF_8).size > MAX_BYTES) {
            if (timelines.isNotEmpty()) {
                val oldest = timelines.keys.first()
                val events = timelines.getValue(oldest)
                if (timelines.size > 1 || events.size <= 1) forget(oldest)
                else { timelines[oldest] = events.drop(events.size / 2); earlier.add(oldest) }
            } else directory = directory.dropLast(maxOf(1, directory.size / 2))
        }
    }
}

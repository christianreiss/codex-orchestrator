package io.uggs.orchestrator.data.rooms

import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.model.arr
import io.uggs.orchestrator.core.model.int
import io.uggs.orchestrator.core.model.objects
import io.uggs.orchestrator.core.model.present
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.model.text
import io.uggs.orchestrator.data.outbox.OutboxEntry
import io.uggs.orchestrator.domain.LOCAL_ROOM_ACTOR
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.Base64

/*
 * Room delta sync, live activity and local-send rules (server R3 protocols; carried from 0.x RoomSync.kt
 * and RoomChats.kt). Pure, so the merge, TTL and fallback rules are JVM-tested; RoomsRepository does the I/O.
 */

/** Delta pages read in one sync before the app gives up and reads the room in full. */
const val ROOM_DELTA_MAX_PAGES = 10
/** `/rooms/changes` pages read in one refresh before it is treated like a resync. */
const val ROOM_CHANGES_MAX_PAGES = 10

/** Server protocol flags from `/me`; all off (pre-1.0 behaviour) for servers that omit them. */
data class RoomProtocols(
    /** `room_delta_protocol` 1: delta reads and `/rooms/changes`. */
    val delta: Boolean = false,
    /** `room_notifications_protocol` 1: per-room push modes. */
    val notifications: Boolean = false,
    /** `rooms_live_protocol` ≥ 1 (S7): the server filters `view=live`. */
    val live: Boolean = false,
    /** This operator's own actor (`admin:<id>`), for own-message detection. */
    val actor: String? = null,
) {
    companion object {
        fun from(me: Me) = RoomProtocols(
            delta = me.roomDeltaProtocol == 1,
            notifications = me.roomNotificationsProtocol == 1,
            live = (me.roomsLiveProtocol ?: 0) >= 1,
            actor = me.actor?.takeIf { it.startsWith("admin:") && it.length in 7..128 },
        )
    }
}

private val roomEventOrder = compareBy<JsonObject>({ it.str("created_at").orEmpty() }, { it.str("id").orEmpty() })

private fun JsonObject.eventId(): String? = str("id")?.takeIf { it.isNotBlank() }

/**
 * Merges delta [fresh] events into the loaded timeline [old] (oldest first). A known id is replaced
 * (receipt updates carry current `deliveries`); a new event is added, unless older history exists
 * ([hasEarlier]) and it sorts before the first loaded event: that would open an invisible gap, and the
 * event is loaded with "Earlier messages" instead.
 */
fun mergeRoomDelta(old: List<JsonObject>, fresh: List<JsonObject>, hasEarlier: Boolean): List<JsonObject> {
    val first = old.minWithOrNull(roomEventOrder)
    val byId = LinkedHashMap<String, JsonObject>()
    old.forEach { event -> event.eventId()?.let { byId[it] = event } }
    fresh.forEach { event ->
        val id = event.eventId() ?: return@forEach
        if (id in byId || !hasEarlier || first == null || roomEventOrder.compare(event, first) >= 0) byId[id] = event
    }
    return byId.values.sortedWith(roomEventOrder)
}

/** A history page or a refresh merged by identity; a later copy of an id wins, equal times order by id. */
fun mergeRoomEvents(old: List<JsonObject>, fresh: List<JsonObject>): List<JsonObject> =
    (old + fresh).filter { it.eventId() != null }.associateBy { it.eventId()!! }.values.sortedWith(roomEventOrder)

/**
 * The `/rooms/read` history cursor for events before [oldest]: the server's own `next_before` format
 * (base64url JSON `{time,id}` of the page's oldest event, see agent-room-chat `read`). Used when a room
 * opens from its delta-synced cache, which has no server cursor.
 */
fun roomHistoryCursor(oldest: JsonObject): String {
    val json = buildJsonObject { put("time", oldest.str("created_at").orEmpty()); put("id", oldest.str("id").orEmpty()) }.toString()
    return Base64.getUrlEncoder().withoutPadding().encodeToString(json.toByteArray(Charsets.UTF_8))
}

/** One working member of a `room_activity` frame. */
data class RoomActivityActor(val addressId: String, val name: String, val state: String)
/** Live activity of one room, valid until [expiresAt] (monotonic ms). Never persisted. */
data class RoomActivity(val actors: List<RoomActivityActor>, val expiresAt: Long)

/** A parsed `room_activity` frame: who is working in a room, for [ttlSeconds] unless renewed (0 or no actors clears). */
data class RoomActivityFrame(val roomId: String, val actors: List<RoomActivityActor>, val ttlSeconds: Int)

/** Parses a `room_activity` frame (for `core/live`); null when it names no room. Bad actors are dropped. */
fun parseRoomActivity(frame: JsonObject): RoomActivityFrame? {
    if (frame.str("type") != "room_activity") return null
    val room = frame.str("room_id")?.takeIf { it.isNotBlank() && it.length <= 64 } ?: return null
    val actors = frame.arr("actors")?.objects().orEmpty().mapNotNull { actor ->
        val id = actor.text("address_id") ?: return@mapNotNull null
        RoomActivityActor(id, actor.text("name").orEmpty(), actor.str("state") ?: "working")
    }.distinctBy { it.addressId }.take(20)
    return RoomActivityFrame(room, actors, frame.int("ttl_s") ?: 0)
}

/** Applies a frame: `actors:[]` or `ttl_s:0` clears the room; otherwise it lasts `ttl_s` (≤ 60 s) from [now]. */
fun applyRoomActivity(current: Map<String, RoomActivity>, roomId: String, actors: List<RoomActivityActor>, ttlSeconds: Int, now: Long): Map<String, RoomActivity> {
    val pruned = current.filterValues { it.expiresAt > now }
    return if (actors.isEmpty() || ttlSeconds <= 0) pruned - roomId
    else pruned + (roomId to RoomActivity(actors, now + ttlSeconds.coerceAtMost(60) * 1000L))
}

/** Actors still working in [roomId] at [now]; an expired frame counts as cleared. */
fun activeRoomActors(current: Map<String, RoomActivity>, roomId: String, now: Long): List<RoomActivityActor> =
    current[roomId]?.takeIf { it.expiresAt > now }?.actors.orEmpty()

/**
 * The local bubble of an unconfirmed room send, shaped like a server room event of this operator
 * ([LOCAL_ROOM_ACTOR]). It is drawn after the server events and never joins them, so read markers and
 * "seen" only ever see confirmed rows. Its delivery state is the outbox's (`OutboxRepository.localSend`).
 */
fun roomLocalEvent(entry: OutboxEntry): JsonObject {
    val body = runCatching { AppJson.parseToJsonElement(entry.body) as? JsonObject }.getOrNull() ?: JsonObject(emptyMap())
    return buildJsonObject {
        put("id", entry.id); put("room_id", body.str("room_id").orEmpty()); put("kind", "chat"); put("actor", LOCAL_ROOM_ACTOR)
        put("content", body.str("content").orEmpty()); put("attachments", body.arr("attachments") ?: JsonArray(emptyList()))
        put("created_at", entry.createdAt); put("local_send_id", entry.id)
        body.text("reply_to")?.let { put("reply_to", it) }
    }
}

/** A `/rooms/send` answer that is the stored room event itself (the server returns it, also for a deduplicated retry). */
fun acceptedRoomEvent(response: JsonObject, roomId: String): JsonObject? = response.takeIf {
    !it.str("id").isNullOrBlank() && !it.str("created_at").isNullOrBlank() && it.present("kind") && (!it.present("room_id") || it.str("room_id") == roomId)
}

/** The room id inside a frozen `/rooms/send` body. */
internal fun roomIdOf(entry: OutboxEntry): String? =
    runCatching { (AppJson.parseToJsonElement(entry.body) as? JsonObject)?.str("room_id") }.getOrNull()

internal fun JsonObject.withReachable(value: Boolean): JsonObject = JsonObject(this + ("reachable" to JsonPrimitive(value)))

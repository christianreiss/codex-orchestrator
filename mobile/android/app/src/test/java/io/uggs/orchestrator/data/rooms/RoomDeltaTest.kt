package io.uggs.orchestrator.data.rooms

import io.uggs.orchestrator.core.live.LiveFrame
import io.uggs.orchestrator.core.live.RoomActivityActor
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.model.Room
import io.uggs.orchestrator.core.model.RoomMember
import io.uggs.orchestrator.core.model.RoomPushMode
import io.uggs.orchestrator.core.model.arr
import io.uggs.orchestrator.core.model.long
import io.uggs.orchestrator.core.model.objects
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.data.RefreshReason
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.TimeUnit

/** Delta sync of rooms (R3 C3) against a scripted server: cursors, has_more, resync, changes, fallback. */
class RoomDeltaTest {
    private val roomId = "6f0e1c2b-0000-4000-8000-0000000000aa"
    private val h = RoomsHarness()
    @After fun stop() = h.close()

    private fun event(id: String, second: Int, status: String? = null) = buildJsonObject {
        put("id", id); put("kind", "chat"); put("content", "m$id"); put("actor", "agent:a")
        put("created_at", "2026-10-29T10:00:%02d.000Z".format(second))
        status?.let { put("deliveries", JsonArray(listOf(buildJsonObject { put("address_id", "x"); put("status", it) }))) }
    }
    private fun room(unread: Int = 0, members: Int = 1) =
        Room(id = roomId, status = "open", unread = unread, members = (0 until members).map { RoomMember(id = "m$it", name = "Agent $it") })
    private fun roomJson(room: Room = room()) = AppJson.encodeToString(Room.serializer(), room)
    private fun delta(events: List<JsonObject>, next: Long, more: Boolean, room: Room = room()) =
        """{"room":${roomJson(room)},"resync":false,"events":${JsonArray(events)},"changes":[],"next_after":$next,"has_more":$more}"""
    private fun full(events: List<JsonObject>, next: Long) = """{"room":${roomJson()},"events":${JsonArray(events)},"next_after":$next,"next_before":null}"""
    private val directory = """{"rooms":[{"id":"$roomId","status":"open","title":"Release","unread":3}],"has_more":false,"next_offset":null}"""
    private fun ids(events: List<JsonObject>) = events.map { it.str("id") }
    private fun RoomsRepository.events() = timeline.value!!.events
    private fun RoomsRepository.settled(syncs: Int = 1) = timeline.value.let { it != null && !it.loading && it.syncs >= syncs }

    /** A repository whose room has a cached timeline current to change [after]. */
    private suspend fun cached(after: Long, vararg events: JsonObject, hasEarlier: Boolean = false): RoomsRepository {
        h.seedCache(RoomHistoryCache(testOwner).apply { rememberRooms(listOf(room())); rememberEvents(roomId, events.toList(), after, hasEarlier) })
        return h.repository(me(delta = true)).apply { restoreCache() }
    }

    @Test fun openingACachedRoomReadsOnlyTheDeltaAndFollowsHasMore() = runBlocking {
        val rooms = cached(10, event("e1", 1, "queued"), hasEarlier = true)
        assertTrue("the cached directory renders before the server answers", rooms.directory.value.data!!.fromCache)
        h.handler = { _, path, body ->
            when {
                path != "/rooms/read" -> ok("{}")
                body.long("after") == 10L -> ok(delta(listOf(event("e2", 2)), 20, more = true))
                else -> ok(delta(listOf(event("e1", 1, "completed"), event("e2", 2), event("e0", 0)), 25, more = false, room = room(unread = 0, members = 2)))
            }
        }
        rooms.open(roomId, Room(id = roomId, status = "open"))
        assertEquals("cached events render at once", listOf("e1"), ids(rooms.timeline.value!!.events))
        assertEquals("the oldest cached event gives the history cursor", roomHistoryCursor(event("e1", 1)), rooms.timeline.value!!.nextBefore)
        until("delta pages read") { h.reads().size == 2 && rooms.settled() }
        assertEquals(listOf(10L, 20L), h.reads().map { it.long("after") })
        assertFalse("delta reads never ask for history", h.reads().any { "before" in it })
        assertEquals("e0 predates the loaded history and waits for Earlier messages", listOf("e1", "e2"), ids(rooms.events()))
        assertEquals("completed", rooms.events()[0].arr("deliveries")!!.objects().single().str("status"))
        assertEquals(2, rooms.timeline.value!!.room!!.members.size)
        assertEquals(25L, h.savedCache().after(roomId))
        assertTrue(h.savedCache().hasEarlier(roomId))
    }

    @Test fun aResyncReadsTheRoomInFullAndContinuesFromThatRead() = runBlocking {
        val rooms = cached(3, event("e1", 1))
        h.handler = { _, path, body ->
            when {
                path != "/rooms/read" -> ok("{}")
                "after" in body -> ok("""{"room_id":"$roomId","resync":true,"next_after":12}""")
                else -> ok(full(listOf(event("e5", 5), event("e6", 6)), 40))
            }
        }
        rooms.open(roomId)
        until("full read after resync") { h.reads().size == 2 && rooms.settled() }
        assertTrue("after" in h.reads()[0])
        assertFalse("after" in h.reads()[1])
        assertEquals(listOf("e1", "e5", "e6"), ids(rooms.events()))
        assertEquals(40L, h.savedCache().after(roomId))
        assertNull(rooms.timeline.value!!.error)
    }

    @Test fun endlessHasMoreIsCappedByAFullRead() = runBlocking {
        val rooms = cached(1, event("e1", 1))
        var next = 1L
        h.handler = { _, path, body ->
            when {
                path != "/rooms/read" -> ok("{}")
                "after" in body -> ok(delta(emptyList(), ++next, more = true))
                else -> ok(full(listOf(event("e9", 9)), 500))
            }
        }
        rooms.open(roomId)
        until("capped") { h.reads().any { "after" !in it } && rooms.settled() }
        assertEquals(ROOM_DELTA_MAX_PAGES, h.reads().count { "after" in it })
        assertEquals(500L, h.savedCache().after(roomId))
        assertEquals(listOf("e1", "e9"), ids(rooms.events()))
    }

    @Test fun refreshAsksForChangesAndReadsTheOpenRoomOnlyWhenItChanged() = runBlocking {
        val rooms = h.repository(me(delta = true))
        var changed = "[]"
        h.handler = { _, path, body ->
            when {
                path == "/rooms/changes?after=0" -> ok("""{"enabled":true,"rooms":[{"room_id":"$roomId","seq":50}],"next_after":50,"resync":false,"has_more":false}""")
                path == "/rooms/changes?after=50" -> ok("""{"enabled":true,"rooms":$changed,"next_after":${if (changed == "[]") 50 else 60},"resync":false,"has_more":false}""")
                path.startsWith("/rooms/changes") -> ok("""{"enabled":true,"rooms":$changed,"next_after":70,"resync":false,"has_more":false}""")
                path.startsWith("/rooms?") -> ok(directory)
                path == "/rooms/read" && "after" !in body -> ok(full(listOf(event("e1", 1)), 50))
                path == "/rooms/read" -> ok(delta(listOf(event("e2", 2)), 60, more = false))
                else -> ok("{}")
            }
        }
        rooms.refresh(RefreshReason.Start)
        assertEquals(listOf("/rooms/changes?after=0", "/rooms?view=active"), h.paths())
        assertEquals(50L, h.savedCache().changesAfter)
        rooms.open(rooms.directory.value.data!!.rooms.single().id)
        until("opened") { h.reads().size == 1 && rooms.settled() }
        h.requests.clear()
        rooms.refresh(RefreshReason.Live)
        assertEquals("nothing changed: the directory (reachability) but no room read", listOf("/rooms/changes?after=50", "/rooms?view=active"), h.paths())
        changed = """[{"room_id":"$roomId","seq":60}]"""
        h.requests.clear()
        rooms.refresh(RefreshReason.Live)
        assertEquals(listOf("/rooms/changes?after=50", "/rooms?view=active", "/rooms/read"), h.paths())
        assertEquals(50L, h.reads().single().long("after"))
        assertEquals(listOf("e1", "e2"), ids(rooms.events()))
        assertEquals(60L, h.savedCache().changesAfter)
        assertEquals(60L, h.savedCache().after(roomId))
        // The change log wins over a hint for another room (its entry is consumed by this refresh).
        changed = """[{"room_id":"$roomId","seq":70}]"""
        h.requests.clear()
        rooms.refresh(RefreshReason.Live, rooms = setOf("other-room"))
        assertEquals(listOf("/rooms/changes?after=60", "/rooms?view=active", "/rooms/read"), h.paths())
        // A hint naming the room reads it even when the log entry was already consumed.
        changed = "[]"
        h.requests.clear()
        rooms.refresh(RefreshReason.Live, rooms = setOf(roomId))
        assertEquals(listOf("/rooms/changes?after=70", "/rooms?view=active", "/rooms/read"), h.paths())
    }

    @Test fun changesResyncReloadsEverything() = runBlocking {
        // Directory access only (no reveal_content), as in 0.x: the directory and its change cursor still load.
        val rooms = h.repository(me(Capability.MESSAGING_READ, delta = true))
        h.handler = { _, path, _ ->
            when {
                path == "/rooms/changes?after=0" -> ok("""{"enabled":true,"rooms":[],"next_after":5,"resync":false,"has_more":false}""")
                path.startsWith("/rooms/changes") -> ok("""{"enabled":true,"rooms":[],"next_after":90,"resync":true,"has_more":false}""")
                path.startsWith("/rooms?") -> ok(directory)
                else -> ok("{}")
            }
        }
        rooms.refresh(RefreshReason.Start)
        h.requests.clear()
        rooms.refresh(RefreshReason.Live)
        assertEquals(listOf("/rooms/changes?after=5", "/rooms?view=active"), h.paths())
        assertEquals(90L, h.savedCache().changesAfter)
        assertEquals(listOf(roomId), rooms.directory.value.data!!.rooms.map { it.id })
    }

    @Test fun olderServersKeepFullReadsAndNeverAskForChanges() = runBlocking {
        val rooms = h.repository(me())
        h.handler = { _, path, _ ->
            when {
                path.startsWith("/rooms?") -> ok(directory)
                path == "/rooms/read" -> ok("""{"room":{"id":"$roomId","status":"open","members":[]},"events":[${event("e1", 1)}],"next_before":null}""")
                else -> ok("{}")
            }
        }
        rooms.refresh(RefreshReason.Start)
        rooms.open(rooms.directory.value.data!!.rooms.single().id)
        until("read") { h.reads().size == 1 && rooms.settled() }
        rooms.refresh(RefreshReason.Live)
        assertFalse(h.paths().any { it.startsWith("/rooms/changes") })
        assertTrue(h.reads().none { "after" in it })
        assertEquals(2, h.reads().size)
        assertNull("no cursor without the protocol", h.savedCache().after(roomId))
        assertEquals("the directory row keeps the server's unread count", 3, rooms.directory.value.data!!.rooms.single().unread)
        rooms.refresh(RefreshReason.Live, rooms = setOf("other-room"))
        assertEquals("without the change log a hint for another room skips the read", 2, h.reads().size)
        rooms.refresh(RefreshReason.Live, rooms = setOf(roomId))
        assertEquals(3, h.reads().size)
    }

    @Test fun notificationModeLoadsAndSavesOnlyWithTheProtocol() = runBlocking {
        var failPut = false
        h.handler = { method, path, body ->
            when {
                path == "/rooms/$roomId/notifications" && method == "PUT" ->
                    if (failPut) status(503) else ok("""{"room_id":"$roomId","mode":"${body.str("mode")}"}""").setBodyDelay(300, TimeUnit.MILLISECONDS)
                path == "/rooms/$roomId/notifications" -> ok("""{"room_id":"$roomId","mode":"default"}""")
                path == "/rooms/read" -> ok(full(listOf(event("e1", 1)), 1))
                else -> ok("{}")
            }
        }
        val off = h.repository(me(delta = true))
        off.open(roomId)
        assertNull(off.loadPushMode(roomId))
        assertTrue(off.setPushMode(roomId, RoomPushMode.Mute) is ApiResult.Err)
        assertFalse(h.paths().any { it.endsWith("/notifications") })
        off.close()

        val on = h.repository(me(delta = true, notifications = true))
        on.open(roomId)
        assertEquals(RoomPushMode.Default, on.loadPushMode(roomId))
        assertEquals(RoomPushMode.Default, on.timeline.value!!.pushMode)
        val save = h.scope.launch { on.setPushMode(roomId, RoomPushMode.Follow) }
        until("the choice shows at once") { on.timeline.value!!.pushMode == RoomPushMode.Follow }
        assertFalse("before the server answered", save.isCompleted)
        save.join()
        assertTrue(h.requests.any { it.first == "PUT" && it.third.contains("follow") })
        failPut = true
        assertTrue(on.setPushMode(roomId, RoomPushMode.Mute) is ApiResult.Err)
        assertEquals("a failed save is taken back", RoomPushMode.Follow, on.timeline.value!!.pushMode)
    }

    @Test fun activityFramesShowUntilTheirTtl() = runBlocking {
        val rooms = h.repository()
        val frame = LiveFrame.RoomActivity(roomId, listOf(RoomActivityActor("m0", "Agent 0", "working")), 8)
        rooms.onActivity(frame)
        assertEquals(listOf("m0"), rooms.activeActors(roomId).map { it.addressId })
        assertEquals(mapOf(roomId to 1), rooms.workingByRoom())
        h.clock.advance(8_000)
        assertTrue(rooms.activeActors(roomId).isEmpty())
        assertTrue(rooms.workingByRoom().isEmpty())
        rooms.onActivity(frame)
        rooms.onActivity(LiveFrame.RoomActivity(roomId, emptyList(), 0))
        assertTrue(rooms.activeActors(roomId).isEmpty())
        rooms.onActivity(frame)
        rooms.clear()
        assertTrue("activity is never kept past a wipe", rooms.activity.value.isEmpty())
    }
}

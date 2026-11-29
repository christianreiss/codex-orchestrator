package io.uggs.orchestrator.data.rooms

import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.Room
import io.uggs.orchestrator.core.model.RoomMember
import io.uggs.orchestrator.core.model.RoomView
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.data.RefreshReason
import io.uggs.orchestrator.data.outbox.ConversationKeys
import io.uggs.orchestrator.data.outbox.OutboxEntry
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Test
import java.time.Instant
import java.util.concurrent.TimeUnit

/** Directory views and paging, wipes against late reads, read failures, seen and manage (0.x RoomChatsTest I/O cases). */
class RoomsRepositoryTest {
    private val h = RoomsHarness()
    @After fun stop() = h.close()
    private fun body(path: String) = AppJson.parseToJsonElement(h.requests.last { it.second == path }.third) as JsonObject

    @Test fun switchingToHistoryUsesItsOwnDirectoryAndPagination() = runBlocking {
        // Directory access only, as in 0.x: rows and pages load without reveal_content.
        val rooms = h.repository(me(Capability.MESSAGING_READ))
        h.handler = { _, path, _ ->
            when (path) {
                "/rooms?view=active" -> ok("""{"rooms":[{"id":"active"}],"has_more":false,"next_offset":null}""")
                "/rooms?view=history" -> ok("""{"rooms":[{"id":"closed"}],"has_more":true,"next_offset":50}""")
                "/rooms?view=history&offset=50" -> ok("""{"rooms":[{"id":"older"},{"id":"closed"}],"has_more":false,"next_offset":null}""")
                else -> status(404)
            }
        }
        rooms.refresh(RefreshReason.Start)
        assertEquals(listOf("active"), rooms.directory.value.data!!.rooms.map { it.id })
        rooms.showHistory(true)
        assertTrue(rooms.directory.value.data!!.rooms.isEmpty())
        rooms.refresh(RefreshReason.Pull)
        assertEquals(RoomView.History, rooms.directory.value.data!!.view)
        assertEquals(listOf("closed"), rooms.directory.value.data!!.rooms.map { it.id })
        assertEquals(50, rooms.directory.value.data!!.nextOffset)
        rooms.loadMore()
        assertEquals("/rooms?view=history&offset=50", h.paths().last())
        assertEquals("pages reconcile by identity", listOf("closed", "older"), rooms.directory.value.data!!.rooms.map { it.id })
        assertNull(rooms.directory.value.data!!.nextOffset)
        rooms.showHistory(false)
        assertNull(rooms.directory.value.data!!.nextOffset)
        assertTrue(rooms.directory.value.data!!.rooms.isEmpty())
        assertFalse("History rows are never cached", h.savedCacheText().orEmpty().contains("closed"))
    }

    @Test fun theLiveViewIsFilteredByTheServerAndActiveRowsByTheClient() = runBlocking {
        val live = Room(id = "live", status = "open", members = listOf(RoomMember(id = "m", engine = "claude", reachable = true)))
        val stale = Room(id = "stale", status = "open", members = listOf(RoomMember(id = "m", engine = "claude", reachable = false)))
        val page = """{"rooms":[${AppJson.encodeToString(Room.serializer(), live)},${AppJson.encodeToString(Room.serializer(), stale)}],"has_more":false}"""
        h.handler = { _, _, _ -> ok(page) }
        val modern = h.repository(me(live = true))
        modern.refresh(RefreshReason.Start)
        assertEquals("/rooms?view=live", h.paths().single())
        val now = Instant.parse("2026-10-29T10:00:00Z").toEpochMilli()
        assertEquals("the server already filtered view=live", listOf("live", "stale"), modern.directory.value.data!!.listed(now).map { it.id })
        h.requests.clear()
        val older = h.repository(me())
        older.refresh(RefreshReason.Start)
        assertEquals("/rooms?view=active", h.paths().single())
        assertEquals("view=active needs the client filter", listOf("live"), older.directory.value.data!!.listed(now).map { it.id })
        val ended = live.copy(deadlineAt = "2026-10-29T09:00:00Z")
        assertTrue(RoomDirectory(RoomView.Active, listOf(ended)).listed(now).isEmpty())
        assertEquals(listOf("stale"), RoomDirectory(RoomView.History, listOf(stale)).listed(now).map { it.id })
    }

    @Test fun aLateReadCannotRestorePrivateContentAfterClearing() = runBlocking {
        h.handler = { _, path, _ ->
            if (path == "/rooms/read") ok("""{"room":{"id":"room","status":"open"},"events":[{"id":"event","content":"private","created_at":"2026-10-18T09:00:00Z"}],"next_before":null}""")
                .setBodyDelay(400, TimeUnit.MILLISECONDS)
            else ok("{}")
        }
        val rooms = h.repository()
        rooms.open("room")
        until("read sent") { h.reads().isNotEmpty() }
        rooms.clear()
        delay(650)
        assertNull(rooms.timeline.value)
        assertFalse(h.savedCacheText().orEmpty().contains("private"))
        // A room opened again after the wipe reads afresh; the stale answer never lands in it.
        rooms.open("room")
        assertTrue(rooms.timeline.value!!.events.isEmpty())
    }

    @Test fun serversWithoutRoomsAndOperatorsWithoutReadAccessShowNothing() = runBlocking {
        h.handler = { _, path, _ -> if (path.startsWith("/rooms?")) status(404) else ok("{}") }
        val rooms = h.repository()
        rooms.refresh(RefreshReason.Start)
        assertFalse(rooms.directory.value.data!!.supported)
        h.handler = { _, _, _ -> ok("""{"rooms":[{"id":"r"}]}""") }
        h.requests.clear()
        val blind = h.repository(me("agent_portal.transcript"))
        blind.refresh(RefreshReason.Start)
        assertTrue("no room request without messaging read access", h.requests.isEmpty())
        assertTrue(blind.directory.value.data!!.rooms.isEmpty())
        h.handler = { _, _, _ -> ok("""{"enabled":false,"rooms":[]}""") }
        val off = h.repository()
        off.refresh(RefreshReason.Start)
        assertFalse(off.directory.value.data!!.enabled)
    }

    @Test fun aRoomThatIsGoneTakesItsContentAndSendsButAnExpiredSessionKeepsThem() = runBlocking {
        var code = 401
        h.handler = { _, path, _ -> if (path == "/rooms/read") status(code) else ok("{}") }
        val key = ConversationKeys.room("room")
        h.seedCache(RoomHistoryCache(testOwner).apply { rememberEvents("room", listOf(AppJson.parseToJsonElement("""{"id":"e1","content":"kept","created_at":"2026-10-18T09:00:00Z"}""") as JsonObject)) })
        val rooms = h.repository()
        rooms.restoreCache()
        h.outbox.enqueue(OutboxEntry("s", key, "/rooms/send", """{"room_id":"room"}""", "now"), attempt = false)
        rooms.open("room")
        until("401 read") { rooms.timeline.value!!.error != null }
        assertEquals(listOf("e1"), rooms.timeline.value!!.events.map { it.str("id") })
        assertEquals(1, h.outbox.snapshot.value.entries(key).size)
        assertTrue(h.savedCacheText()!!.contains("kept"))
        code = 404
        rooms.sync("room")
        assertTrue(rooms.timeline.value!!.events.isEmpty())
        assertEquals(404, rooms.timeline.value!!.error!!.httpStatus)
        until("room sends dropped") { h.outbox.snapshot.value.entries(key).isEmpty() }
        assertFalse(h.savedCacheText().orEmpty().contains("kept"))
    }

    @Test fun seenMarksTheRowReadAndManageClosesWithTheCallersRequestId() = runBlocking {
        h.handler = { _, path, _ ->
            when (path) {
                "/rooms?view=active" -> ok("""{"rooms":[{"id":"r","status":"open","unread":4}]}""")
                "/rooms/seen" -> ok("""{"ok":true}""")
                "/rooms/manage" -> ok("""{"ok":true}""")
                else -> ok("{}")
            }
        }
        val rooms = h.repository()
        rooms.refresh(RefreshReason.Start)
        assertTrue(rooms.seen("r", "2026-10-29T10:00:00.123Z"))
        assertEquals(mapOf("room_id" to "r", "through" to "2026-10-29T10:00:00.123Z"), body("/rooms/seen").mapValues { it.value.toString().trim('"') })
        val row = rooms.directory.value.data!!.rooms.single()
        assertEquals(0, row.unread); assertEquals("2026-10-29T10:00:00.123Z", row.readAt)
        rooms.closeRoom("r", "req-7")
        assertEquals(mapOf("client_request_id" to "req-7", "room_id" to "r", "action" to "close"), body("/rooms/manage").mapValues { it.value.toString().trim('"') })
        assertEquals("req-7", h.keys.last { it.first == "/rooms/manage" }.second)
    }

    @Test fun wipesInANewProcessDeleteTheCacheFileItNeverWrote() = runBlocking {
        val content = RoomHistoryCache(testOwner).apply {
            rememberRooms(listOf(Room(id = "r", status = "open")))
            rememberEvents("r", listOf(AppJson.parseToJsonElement("""{"id":"e1","content":"secret","created_at":"2026-10-18T09:00:00Z"}""") as JsonObject))
        }
        h.handler = { _, _, _ -> status(503) }
        // Sign-out before any cache restore or write.
        h.seedCache(content)
        val first = h.freshRoomWriter()
        h.repository(cacheWriter = first).clear()
        first.flush() // the new process's writer deletes the file; savedCacheText() flushes only the old one
        assertNull(h.savedCacheText())
        // Content access lost before any cache restore: the unread content on disk goes too.
        h.seedCache(content)
        val writer = h.freshRoomWriter()
        h.repository(me(Capability.MESSAGING_READ), cacheWriter = writer).refresh(RefreshReason.Start)
        writer.flush()
        assertFalse(h.savedCacheText().orEmpty().contains("secret"))
    }

    @Test fun aRefreshBeforeTheFirstMeNeitherReadsNorWipes() = runBlocking {
        val key = ConversationKeys.room("r")
        h.seedCache(RoomHistoryCache(testOwner).apply {
            rememberRooms(listOf(Room(id = "r", status = "open")))
            rememberEvents("r", listOf(AppJson.parseToJsonElement("""{"id":"e1","content":"kept","created_at":"2026-10-18T09:00:00Z"}""") as JsonObject))
        })
        h.outbox.setDraft(key, "draft", null)
        val rooms = h.repository(me = null)
        rooms.restoreCache()
        rooms.refresh(RefreshReason.Start)
        assertTrue("no request before the rights are known", h.requests.isEmpty())
        assertTrue(h.savedCacheText().orEmpty().contains("kept"))
        assertEquals("draft", h.outbox.draft(key)?.text)
        assertEquals(listOf("r"), rooms.directory.value.data!!.rooms.map { it.id })
    }
}

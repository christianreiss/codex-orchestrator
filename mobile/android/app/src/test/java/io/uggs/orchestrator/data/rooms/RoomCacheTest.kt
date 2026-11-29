package io.uggs.orchestrator.data.rooms

import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Room
import io.uggs.orchestrator.core.model.RoomMember
import io.uggs.orchestrator.core.model.arr
import io.uggs.orchestrator.core.model.objects
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.store.Connection
import io.uggs.orchestrator.core.store.SessionFiles
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.*
import org.junit.Test

/** The offline room cache (0.x RoomCacheTest) plus the 0.10.2 file format it must keep reading. */
class RoomCacheTest {
    private val owner = testOwner
    private fun room(id: String) = Room(id = id, title = "Room $id", status = "open", unread = 2, members = listOf(RoomMember(id = "m-$id", reachable = true)))
    private fun event(id: Int, content: String = "Message $id") = buildJsonObject {
        put("id", "e$id"); put("kind", "chat"); put("content", content); put("created_at", "2026-10-29T10:%02d:00Z".format(id % 60))
    }
    private fun ids(events: List<JsonObject>) = events.map { it.str("id") }
    private fun with(json: String, key: String, value: kotlinx.serialization.json.JsonElement) =
        JsonObject(AppJson.parseToJsonElement(json) as JsonObject + (key to value)).toString()

    @Test fun roomsAndRecentEventsRestoreWithoutLivePresence() {
        val cache = RoomHistoryCache(owner)
        cache.rememberRooms(listOf(room("a"), room("b")))
        cache.rememberEvents("a", listOf(event(1), event(2)))
        val restored = RoomHistoryCache(owner, cache.json())
        assertEquals(listOf("a", "b"), restored.rooms().map { it.id })
        val row = restored.rooms().first()
        assertFalse("cached rows confer no live presence", row.members.single().reachable)
        assertEquals(2, row.unread)
        assertEquals(listOf("e1", "e2"), ids(restored.events("a")))
        assertTrue(restored.events("b").isEmpty())
        assertFalse(cache.json().contains("private-token"))
        assertEquals("the file name of 0.x is kept", "room-cache.bin", SessionFiles.ROOMS)
    }

    @Test fun keepsTheNewestEventsOfTheMostRecentlyReadRooms() {
        val cache = RoomHistoryCache(owner)
        cache.rememberEvents("a", (1..150).map { event(it) })
        assertEquals(RoomHistoryCache.MAX_EVENTS, cache.events("a").size)
        assertEquals("e150", cache.events("a").last().str("id"))
        assertEquals("e51", cache.events("a").first().str("id"))
        repeat(RoomHistoryCache.MAX_TIMELINES) { cache.rememberEvents("r$it", listOf(event(it))) }
        assertTrue("the least recently read room goes first", cache.events("a").isEmpty())
        cache.rememberEvents("r0", listOf(event(1), event(2)))
        cache.rememberEvents("new", listOf(event(3)))
        assertEquals(2, cache.events("r0").size)
        assertTrue(cache.events("r1").isEmpty())
        // Unconfirmed local bubbles are never cached.
        cache.rememberEvents("local", listOf(JsonObject(event(4) + ("local_send_id" to JsonPrimitive("x")))))
        assertTrue(cache.events("local").isEmpty())
    }

    @Test fun sizeBudgetHalvesThenDropsOldTimelines() {
        val big = "x".repeat(30 * 1024)
        val cache = RoomHistoryCache(owner)
        cache.rememberEvents("old", (1..40).map { event(it, big) })
        cache.rememberEvents("new", (1..40).map { event(it, big) })
        assertTrue(cache.json().toByteArray().size <= RoomHistoryCache.MAX_BYTES)
        assertTrue(cache.events("old").isEmpty())
        assertEquals(40, cache.events("new").size)
        cache.rememberEvents("new", (1..100).map { event(it, big) })
        assertTrue(cache.json().toByteArray().size <= RoomHistoryCache.MAX_BYTES)
        assertEquals("e100", cache.events("new").last().str("id"))
        assertTrue(cache.events("new").size < 100)
        assertTrue("a halved tail has earlier history", cache.hasEarlier("new"))
    }

    @Test fun losingContentAccessKeepsOnlyTheDirectory() {
        val cache = RoomHistoryCache(owner).apply { rememberRooms(listOf(room("a"))); rememberEvents("a", listOf(event(1))) }
        cache.stripContent()
        val restored = RoomHistoryCache(owner, cache.json())
        assertEquals(1, restored.rooms().size)
        assertTrue(restored.events("a").isEmpty())
        assertFalse(cache.json().contains("Message 1"))
        cache.clear()
        assertTrue(cache.isEmpty)
    }

    @Test fun corruptForeignAndOldBlobsRestoreAsEmpty() {
        val good = RoomHistoryCache(owner).apply { rememberRooms(listOf(room("a"))); rememberEvents("a", listOf(event(1))) }.json()
        assertFalse(RoomHistoryCache(owner, good).isEmpty)
        for (bad in listOf("{", "[]", "null", good.replace("\"version\":1", "\"version\":0"), with(good, "owner", JsonPrimitive("x")),
            with(good, "timelines", JsonPrimitive("broken")), with(good, "rooms", JsonPrimitive(3)), "x".repeat(RoomHistoryCache.MAX_BYTES + 1))) {
            assertTrue(bad.take(40), RoomHistoryCache(owner, bad).isEmpty)
        }
        assertTrue(RoomHistoryCache("", good).isEmpty)
    }

    @Test fun aCacheWrittenBy0102IsReadAndRewrittenWithoutPins() {
        val legacy = javaClass.getResource("/fixtures/rooms/room-cache-0.10.2.json")!!.readText().trim()
        val cache = RoomHistoryCache(owner, legacy)
        val aa = "6f0e1c2b-0000-4000-8000-0000000000aa"; val bb = "6f0e1c2b-0000-4000-8000-0000000000bb"
        assertEquals("rows without an id are dropped", listOf(aa, bb), cache.rooms().map { it.id })
        val release = cache.rooms().first()
        assertEquals("Release", release.title); assertEquals(2, release.unread)
        assertEquals("2026-10-29T10:01:00.000Z", release.members.first().readThrough)
        assertTrue("restored members are never reachable", release.members.none { it.reachable })
        assertNull("a JSON null name stays absent", release.members.last().name)
        assertEquals("events without an id are dropped", listOf("e1", "e2"), ids(cache.events(aa)))
        assertEquals("e1", cache.events(aa)[1].str("reply_to"))
        assertEquals("completed", cache.events(aa)[1].arr("deliveries")!!.objects().single().str("status"))
        assertEquals(41L, cache.after(aa)); assertTrue(cache.hasEarlier(aa))
        assertNull(cache.after(bb)); assertFalse(cache.hasEarlier(bb))
        assertEquals(99L, cache.changesAfter)
        // Rewritten in the same version-1 document, without the removed annotations.
        val rewritten = cache.json()
        assertFalse(rewritten.contains("pinned"))
        val again = RoomHistoryCache(owner, rewritten)
        assertEquals(listOf(aa, bb), again.rooms().map { it.id })
        assertEquals(listOf("e1", "e2"), ids(again.events(aa)))
        assertEquals(41L, again.after(aa)); assertEquals(99L, again.changesAfter)
        assertTrue("another pairing never reads it", RoomHistoryCache(Connection("https://fleet.example", "other", "phone").owner, legacy).isEmpty)
    }
}

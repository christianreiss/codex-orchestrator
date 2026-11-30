package io.uggs.orchestrator.data.rooms

import io.uggs.orchestrator.core.live.LiveFrame
import io.uggs.orchestrator.core.live.RoomActivityActor
import io.uggs.orchestrator.core.live.parseLiveFrame
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.model.arr
import io.uggs.orchestrator.core.model.objects
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.model.strings
import io.uggs.orchestrator.data.outbox.ConversationKeys
import io.uggs.orchestrator.data.outbox.OutboxEntry
import io.uggs.orchestrator.data.outbox.OutboxOps
import io.uggs.orchestrator.domain.LOCAL_ROOM_ACTOR
import io.uggs.orchestrator.domain.RoomRecipients
import io.uggs.orchestrator.domain.roomSendBody
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.*
import org.junit.Test
import java.util.Base64

/** Pure R3 rules: delta merge, history cursor, activity TTL, protocol fallback, frames, local sends. */
class RoomSyncTest {
    private fun event(id: String, second: Int, content: String = "m$id", status: String? = null) = buildJsonObject {
        put("id", id); put("kind", "chat"); put("content", content); put("actor", "agent:a")
        put("created_at", "2026-10-29T10:00:%02d.000Z".format(second))
        status?.let { put("deliveries", JsonArray(listOf(buildJsonObject { put("address_id", "x"); put("status", it) }))) }
    }
    private fun ids(events: List<JsonObject>) = events.map { it.str("id") }
    private fun json(text: String) = AppJson.parseToJsonElement(text) as JsonObject

    @Test fun deltaMergeAddsNewEventsReplacesReceiptsAndDropsDuplicates() {
        val old = listOf(event("a", 1), event("b", 2, status = "queued"))
        val merged = mergeRoomDelta(old, listOf(event("c", 3), event("b", 2, status = "completed"), event("c", 3)), hasEarlier = true)
        assertEquals(listOf("a", "b", "c"), ids(merged))
        assertEquals("completed", merged[1].arr("deliveries")!!.objects().single().str("status"))
    }

    @Test fun outOfOrderDeltaEventsSortInButNeverOpenAGapBeforeTheLoadedHistory() {
        val old = listOf(event("b", 10), event("d", 30))
        // "c" arrived late (older created_at than "d"); "a" predates everything loaded.
        val fresh = listOf(event("e", 40), event("c", 20), event("a", 5))
        assertEquals(listOf("b", "c", "d", "e"), ids(mergeRoomDelta(old, fresh, hasEarlier = true)))
        assertEquals("a complete room keeps older events too", listOf("a", "b", "c", "d", "e"), ids(mergeRoomDelta(old, fresh, hasEarlier = false)))
        assertEquals(listOf("a"), ids(mergeRoomDelta(emptyList(), listOf(event("a", 5)), hasEarlier = true)))
        assertEquals("equal times order by id", listOf("x1", "x2"), ids(mergeRoomDelta(listOf(event("x2", 9)), listOf(event("x1", 9)), hasEarlier = false)))
        assertEquals("events without an id are dropped", listOf("b", "d"), ids(mergeRoomDelta(old, listOf(JsonObject(emptyMap())), hasEarlier = false)))
    }

    @Test fun paginationReconcilesByIdentityAndKeepsEqualTimeEvents() {
        fun at(id: String, text: String) = buildJsonObject { put("id", id); put("content", text); put("created_at", "2026-10-18T09:00:00Z") }
        val result = mergeRoomEvents(listOf(at("b", "old")), listOf(at("a", "earlier"), at("b", "updated")))
        assertEquals(listOf("a", "b"), ids(result))
        assertEquals("updated", result[1].str("content"))
    }

    @Test fun historyCursorMatchesTheServerFormat() {
        val cursor = roomHistoryCursor(event("e1", 7))
        assertFalse(cursor.contains("=") || cursor.contains("+") || cursor.contains("/"))
        val decoded = json(String(Base64.getUrlDecoder().decode(cursor), Charsets.UTF_8))
        assertEquals("2026-10-29T10:00:07.000Z", decoded.str("time"))
        assertEquals("e1", decoded.str("id"))
    }

    @Test fun activityExpiresAfterItsTtlAndClearsOnEmptyOrZero() {
        val builder = RoomActivityActor("addr-1", "Builder", "working")
        var state = applyRoomActivity(emptyMap(), "room", listOf(builder), 8, now = 1_000)
        assertEquals(listOf(builder), activeRoomActors(state, "room", 8_999))
        assertTrue("expired without renewal", activeRoomActors(state, "room", 9_000).isEmpty())
        state = applyRoomActivity(state, "room", listOf(builder), 8, now = 5_000)
        assertEquals("a renewal extends it", listOf(builder), activeRoomActors(state, "room", 12_000))
        assertTrue(activeRoomActors(applyRoomActivity(state, "room", emptyList(), 8, 6_000), "room", 6_001).isEmpty())
        assertTrue(activeRoomActors(applyRoomActivity(state, "room", listOf(builder), 0, 6_000), "room", 6_001).isEmpty())
        val other = applyRoomActivity(state, "other", listOf(builder), 8, 20_000)
        assertFalse("applying prunes expired rooms", "room" in other)
        assertTrue(activeRoomActors(other, "missing", 20_000).isEmpty())
        assertEquals("a huge TTL is capped", 1_000 + 60_000L, applyRoomActivity(emptyMap(), "r", listOf(builder), 9_999, 1_000).getValue("r").expiresAt)
    }

    @Test fun protocolFlagsDefaultOffForOlderServers() {
        assertEquals(RoomProtocols(), RoomProtocols.from(AppJson.decodeFromString(Me.serializer(), """{"read_sync_protocol":1}""")))
        val current = RoomProtocols.from(Me(roomDeltaProtocol = 1, roomNotificationsProtocol = 1, actor = "admin:3"))
        assertEquals(RoomProtocols(delta = true, notifications = true, actor = "admin:3"), current)
        assertFalse("an unknown future version is not assumed compatible", RoomProtocols.from(Me(roomDeltaProtocol = 2)).delta)
        assertTrue("live is a minimum version", RoomProtocols.from(Me(roomsLiveProtocol = 2)).live)
        assertTrue(RoomProtocols.from(AppJson.decodeFromString(Me.serializer(), """{"room_send_timing_protocol":1}""")).sendTiming)
        assertFalse("no flag: the strict body would refuse the field", RoomProtocols.from(Me()).sendTiming)
        assertFalse(RoomProtocols.from(Me(roomSendTimingProtocol = 2)).sendTiming)
        assertFalse(RoomProtocols.from(Me(roomsLiveProtocol = 0)).live)
        assertNull(RoomProtocols.from(Me(actor = "agent:x")).actor)
        assertNull(RoomProtocols.from(Me(actor = "admin:")).actor)
        assertNull(RoomProtocols.from(AppJson.decodeFromString(Me.serializer(), """{"actor":null}""")).actor)
    }

    @Test fun roomActivityFramesParseAndBadOnesAreIgnored() {
        fun parse(text: String) = parseLiveFrame(text) as? LiveFrame.RoomActivity
        val frame = parse("""{"type":"room_activity","room_id":"r1","actors":[{"address_id":"a1","name":"Builder","state":"working"},{"address_id":"a1","name":"dup"},{"name":"no id"}],"ttl_s":8,"ts":"x"}""")
        assertEquals(LiveFrame.RoomActivity("r1", listOf(RoomActivityActor("a1", "Builder", "working")), 8), frame)
        assertEquals(LiveFrame.RoomActivity("r1", emptyList(), 0), parse("""{"type":"room_activity","room_id":"r1","actors":[],"ttl_s":0}"""))
        assertEquals(LiveFrame.RoomActivity("r1", emptyList(), 8), parse("""{"type":"room_activity","room_id":"r1","actors":["bad"],"ttl_s":8}"""))
        assertNull(parse("""{"type":"room_activity","actors":[]}"""))
        assertNull(parse("""{"type":"changed","scopes":["rooms"]}"""))
        assertNull("an oversized room id is not a room", parse("""{"type":"room_activity","room_id":"${"r".repeat(65)}","ttl_s":8}"""))
    }

    @Test fun cacheKeepsDeltaCursorsBesideTheirTimelines() {
        val cache = RoomHistoryCache(testOwner)
        cache.rememberEvents("a", listOf(event("e1", 1)), after = 41, hasEarlier = true)
        cache.rememberEvents("b", listOf(event("e2", 2)), after = 7)
        cache.rememberEvents("c", (1..120).map { event("c$it", it % 60) }, after = 9)
        cache.changesAfter = 99
        val restored = RoomHistoryCache(testOwner, cache.json())
        assertEquals(41L, restored.after("a")); assertTrue(restored.hasEarlier("a"))
        assertEquals(7L, restored.after("b")); assertFalse(restored.hasEarlier("b"))
        assertTrue("a cut tail has earlier history", restored.hasEarlier("c"))
        assertEquals(99L, restored.changesAfter)
        restored.forget("a")
        assertNull(restored.after("a"))
        restored.stripContent()
        assertNull(restored.after("b")); assertEquals("the directory cursor stays", 99L, restored.changesAfter)
        restored.clear(); assertNull(restored.changesAfter)
        // A cache written before delta sync loads without cursors.
        val document = json(cache.json())
        val timelines = document.arr("timelines")!!.objects()
        val legacy = JsonObject(document - "changes_after" + ("timelines" to JsonArray(listOf(JsonObject(timelines[0] - "after")) + timelines.drop(1))))
        val old = RoomHistoryCache(testOwner, legacy.toString())
        assertNull(old.changesAfter)
        assertEquals(listOf("e1"), ids(old.events("a")))
        assertNull(old.after("a"))
    }

    @Test fun localSendsLookLikeOwnRoomEventsUntilTheServerAnswersWithTheStoredOne() {
        val body = roomSendBody("room-1", "req-1", "Ship it", listOf("f1"), RoomRecipients.Members(setOf("m1")), "e1")
        val entry = OutboxEntry("req-1", ConversationKeys.room("room-1"), "/rooms/send", body.toString(), "2026-10-29T10:00:00Z", type = OutboxOps.ROOM_SEND)
        val local = roomLocalEvent(entry)
        assertEquals(LOCAL_ROOM_ACTOR, local.str("actor"))
        assertEquals("req-1", local.str("local_send_id")); assertEquals("req-1", local.str("id"))
        assertEquals("room-1", local.str("room_id")); assertEquals("Ship it", local.str("content")); assertEquals("e1", local.str("reply_to"))
        assertEquals(listOf("f1"), local.arr("attachments")!!.strings())
        assertEquals("room-1", roomIdOf(entry))
        assertEquals("a broken frozen body still renders a bubble", "", roomLocalEvent(entry.copy(body = "{")).str("content"))
        val stored = event("s1", 1)
        assertEquals(stored, acceptedRoomEvent(stored, "room-1"))
        assertEquals(stored, acceptedRoomEvent(JsonObject(stored + ("room_id" to JsonPrimitive("room-1"))), "room-1")?.let { JsonObject(it - "room_id") })
        assertNull("another room's event", acceptedRoomEvent(JsonObject(stored + ("room_id" to JsonPrimitive("room-2"))), "room-1"))
        assertNull("a bare acknowledgement is no event", acceptedRoomEvent(json("""{"ok":true,"id":"s1"}"""), "room-1"))
    }
}

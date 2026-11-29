package io.uggs.orchestrator.core.live

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.random.Random

/** Replaces 0.x CompanionSlicesTest's frame and backoff cases. */
class LiveFramesTest {
    @Test fun helloCarriesResyncAndTheCursor() {
        assertEquals(LiveFrame.Hello(true, LiveCursor("e1", "42")), parseLiveFrame("""{"type":"hello","epoch":"e1","sequence":"42","resync":true,"ts":"x"}"""))
        assertEquals(LiveFrame.Hello(false, null), parseLiveFrame("""{"type":"hello"}"""))
    }

    @Test fun changedFramesKeepTheirHintsLowercased() {
        val frame = parseLiveFrame("""{"type":"changed","scopes":["agents","rooms"],"sessions":["ABC"],"rooms":["r1"],"epoch":"e","sequence":"1"}""") as LiveFrame.Changed
        assertEquals(setOf("agents", "rooms"), frame.scopes)
        assertEquals(setOf("abc"), frame.sessions)
        assertEquals(setOf("r1"), frame.rooms)
        val bare = parseLiveFrame("""{"type":"changed"}""") as LiveFrame.Changed
        assertTrue(bare.scopes.isEmpty())
        assertNull(bare.sessions)
        assertNull(bare.rooms)
    }

    @Test fun unknownAndMalformedFramesAreIgnored() {
        assertEquals(LiveFrame.Ping, parseLiveFrame("""{"type":"ping"}"""))
        assertNull(parseLiveFrame("""{"type":"other"}"""))
        assertNull(parseLiveFrame("not json"))
        assertNull(parseLiveFrame("""["array"]"""))
        assertNull(parseLiveFrame("""{"type":null}"""))
    }

    @Test fun roomActivityIsBoundedAndDeduplicated() {
        val actors = (1..30).joinToString(",") { """{"address_id":"a$it","name":"N$it","state":"working"}""" }
        val frame = parseLiveFrame("""{"type":"room_activity","room_id":"r1","actors":[$actors,{"address_id":"a1"},{"name":"no id"}],"ttl_s":8}""") as LiveFrame.RoomActivity
        assertEquals(20, frame.actors.size)
        assertEquals(8, frame.ttlSeconds)
        assertEquals(RoomActivityActor("a1", "N1", "working"), frame.actors.first())
        assertNull(parseLiveFrame("""{"type":"room_activity","room_id":""}"""))
        assertNull(parseLiveFrame("""{"type":"room_activity","room_id":"${"x".repeat(65)}"}"""))
        assertEquals(0, (parseLiveFrame("""{"type":"room_activity","room_id":"r","ttl_s":-3}""") as LiveFrame.RoomActivity).ttlSeconds)
    }

    @Test fun reconnectBackoffDoublesToThirtySeconds() {
        assertEquals(listOf(1000L, 2000L, 4000L, 8000L, 16_000L, 30_000L, 30_000L), (0..6).map(::reconnectBaseDelay))
    }

    @Test fun jitterStaysWithinTwentyPercentAndTheCap() {
        val random = Random(1)
        repeat(200) {
            val attempt = it % 8
            val delay = reconnectDelay(attempt, random)
            val base = reconnectBaseDelay(attempt)
            assertTrue(delay >= (base * 0.8).toLong() && delay <= minOf(30_000L, (base * 1.2).toLong()))
        }
    }
}

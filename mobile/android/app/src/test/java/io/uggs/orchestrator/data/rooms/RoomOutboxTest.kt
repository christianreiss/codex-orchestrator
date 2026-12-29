package io.uggs.orchestrator.data.rooms

import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.data.RefreshReason
import io.uggs.orchestrator.data.outbox.ChatDraft
import io.uggs.orchestrator.data.outbox.ConversationKeys
import io.uggs.orchestrator.data.outbox.OUTBOX_FIRST_RETRY_MS
import io.uggs.orchestrator.data.outbox.OUTBOX_MAX_RETRY_MS
import io.uggs.orchestrator.data.outbox.OutboxEntry
import io.uggs.orchestrator.data.outbox.OutboxResult
import io.uggs.orchestrator.data.outbox.outboxRetryDelay
import io.uggs.orchestrator.core.model.bool
import io.uggs.orchestrator.domain.LocalSend
import io.uggs.orchestrator.domain.RoomRecipients
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CopyOnWriteArrayList

/** Room sends through the persisted outbox, and the offline room cache, against a scripted server. */
class RoomOutboxTest {
    private val roomId = "6f0e1c2b-0000-4000-8000-0000000000aa"
    private val key = ConversationKeys.room(roomId)
    private val h = RoomsHarness()
    private val sends = CopyOnWriteArrayList<String>()
    private val sendResponses = ConcurrentLinkedQueue<MockResponse>()
    /** Whether the outbox file already held the send when its request reached the server. */
    private val persistedAtSend = CopyOnWriteArrayList<Boolean>()

    @Before fun start() {
        h.handler = { _, path, body ->
            when (path.substringBefore('?')) {
                "/rooms" -> ok("""{"rooms":[{"id":"$roomId","status":"open","title":"Release"}],"has_more":false,"next_offset":null}""")
                "/rooms/read" -> ok("""{"room":{"id":"$roomId","status":"open","members":[]},"events":[{"id":"server-1","kind":"chat","content":"Earlier","actor":"agent:a","created_at":"2026-10-29T09:00:00Z"}],"next_before":null}""")
                "/rooms/send" -> {
                    sends.add(body.toString())
                    persistedAtSend.add(h.outboxOnDisk().orEmpty().contains(body.str("client_request_id")!!))
                    sendResponses.poll() ?: accepted(body)
                }
                else -> status(404)
            }
        }
    }
    @After fun stop() = h.close()

    private fun accepted(body: JsonObject) = ok(buildJsonObject {
        put("id", "stored-" + body.str("client_request_id")); put("kind", "chat"); put("actor", "admin:1")
        put("content", body.str("content")); put("created_at", "2026-10-29T10:00:00Z")
    }.toString())
    private fun sent(i: Int) = AppJson.parseToJsonElement(sends[i]) as JsonObject
    private fun pending() = h.outbox.snapshot.value.entries(key)
    private suspend fun openRoom(rooms: RoomsRepository) {
        rooms.open(roomId)
        until("room read") { rooms.timeline.value.let { it != null && it.events.isNotEmpty() && !it.loading && it.syncs > 0 } }
    }

    @Test fun aSendIsPersistedFirstAndRetriesTheSameRequestAfterATransientFailure() = runBlocking {
        val rooms = h.repository()
        openRoom(rooms)
        h.outbox.setDraft(key, "Ship it", "server-1")
        sendResponses.add(status(503, """{"message":"Response lost"}"""))
        val first = rooms.send(roomId, "Ship it", replyTo = "server-1")
        assertTrue(first is OutboxResult.Rejected)
        assertNull("draft and reply move into the bubble", h.outbox.draft(key))
        assertEquals(listOf(true), persistedAtSend)
        val entry = pending().single()
        assertEquals(1, entry.attempts)
        assertEquals(h.clock.elapsed() + OUTBOX_FIRST_RETRY_MS, entry.nextAttemptAt)
        assertTrue(h.outbox.localSend(entry) is LocalSend.Retrying)
        assertEquals("the bubble is drawn from the outbox", listOf(entry.id), rooms.localEvents(roomId).map { it.str("local_send_id") })
        assertEquals("server-1", sent(0).str("reply_to"))
        assertEquals(entry.id, sent(0).str("client_request_id"))

        // Not yet due: the pump waits for the backoff step.
        assertEquals(h.clock.elapsed() + OUTBOX_FIRST_RETRY_MS, h.outbox.pump())
        assertEquals(1, sends.size)
        h.clock.advance(OUTBOX_FIRST_RETRY_MS)
        assertNull(h.outbox.pump())
        until("retry accepted") { pending().isEmpty() && sends.size == 2 }
        assertEquals(sends[0], sends[1])
        assertEquals("the same idempotency key", 1, h.keys.filter { it.first == "/rooms/send" }.map { it.second }.toSet().size)
        until("stored event replaces the bubble") { rooms.timeline.value!!.events.any { it.str("id") == "stored-" + entry.id } }
        assertTrue(rooms.localEvents(roomId).isEmpty())
        h.outbox.flush()
        assertFalse("the confirmed send left the file", h.outboxOnDisk().orEmpty().contains(entry.id))
    }

    @Test fun repeatedTransientFailuresKeepBackingOff() = runBlocking {
        val rooms = h.repository()
        openRoom(rooms)
        repeat(2) { sendResponses.add(status(503, """{"message":"busy"}""")) }
        rooms.send(roomId, "Eventually")
        assertEquals(1, sends.size)
        h.clock.advance(OUTBOX_FIRST_RETRY_MS)
        h.outbox.pump()
        assertEquals(2, sends.size)
        assertEquals(2, pending().single().attempts)
        assertEquals(h.clock.elapsed() + outboxRetryDelay(2), pending().single().nextAttemptAt)
        assertEquals(h.clock.elapsed() + outboxRetryDelay(2), h.outbox.pump())
        h.clock.advance(outboxRetryDelay(2))
        h.outbox.pump()
        until("third attempt accepted") { sends.size == 3 && pending().isEmpty() }
        assertEquals(1, sends.toSet().size)
    }

    @Test fun aRestartResendsTheFrozenBodyWithTheSameRequestId() = runBlocking {
        val rooms = h.repository()
        openRoom(rooms)
        // The server stores the message, then the connection dies before the ACK
        // (OkHttp's own silent connection retry is off so the loss stays visible).
        h.http = OkHttpClient.Builder().retryOnConnectionFailure(false).build()
        sendResponses.add(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
        assertTrue(rooms.send(roomId, "Accepted, ACK lost") is OutboxResult.Rejected)
        val lost = pending().single()
        h.http = OkHttpClient()

        // A new process: the outbox file is all that survived.
        val restored = h.restartOutbox()
        val after = h.repository()
        val entry = restored.snapshot.value.entries(key).single()
        assertEquals(lost.id, entry.id); assertEquals(lost.body, entry.body)
        assertEquals("a restart retries at once", 0L, entry.nextAttemptAt)
        assertEquals(listOf(lost.id), after.localEvents(roomId).map { it.str("local_send_id") })
        restored.pump()
        until("resent") { sends.size == 2 && restored.snapshot.value.entries.isEmpty() }
        assertEquals(sends[0], sends[1])
        assertEquals("Accepted, ACK lost", sent(1).str("content"))
        assertEquals(h.keys.first { it.first == "/rooms/send" }.second, h.keys.last { it.first == "/rooms/send" }.second)
    }

    @Test fun deliverNowIsFrozenIntoTheQueuedBodyAndSurvivesARestart() = runBlocking {
        val rooms = h.repository(me(sendTiming = true))
        openRoom(rooms)
        h.http = OkHttpClient.Builder().retryOnConnectionFailure(false).build()
        sendResponses.add(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
        assertTrue(rooms.send(roomId, "Hold the deploy", recipients = RoomRecipients.AskAll, immediate = true) is OutboxResult.Rejected)
        h.http = OkHttpClient()
        assertEquals("immediate", sent(0).str("delivery_timing"))
        val restored = h.restartOutbox()
        h.repository(me(sendTiming = true))
        assertEquals("immediate", (AppJson.parseToJsonElement(restored.snapshot.value.entries(key).single().body) as JsonObject).str("delivery_timing"))
        restored.pump()
        until("resent") { sends.size == 2 && restored.snapshot.value.entries.isEmpty() }
        assertEquals(sends[0], sends[1])
    }

    @Test fun onlyTheOwnerSaysThatAMessageShallWait() = runBlocking {
        val operator = h.repository(me(sendTiming = true))
        openRoom(operator)
        operator.send(roomId, "Later is fine", recipients = RoomRecipients.AskAll, immediate = false)
        assertNull("after the turn is the server's own rule", sent(0)["delivery_timing"])
        val owner = h.repository(me(sendTiming = true, owner = true))
        openRoom(owner)
        owner.send(roomId, "Later is fine", recipients = RoomRecipients.AskAll, immediate = false)
        assertEquals("without it the server would interrupt", "after_turn", sent(1).str("delivery_timing"))
        owner.send(roomId, "Just so you know", recipients = RoomRecipients.Share, immediate = false)
        assertNull(sent(2)["delivery_timing"])
    }

    @Test fun deliverNowIsDroppedOnAServerWithoutTheProtocol() = runBlocking {
        val rooms = h.repository(me())
        openRoom(rooms)
        assertTrue(rooms.send(roomId, "Hold the deploy", recipients = RoomRecipients.AskAll, immediate = true) is OutboxResult.Accepted)
        assertTrue(sent(0).bool("ask_all") == true)
        assertNull(sent(0)["delivery_timing"])
    }

    @Test fun aDefinitiveRejectionWaitsForRetryOrDiscard() = runBlocking {
        val rooms = h.repository()
        openRoom(rooms)
        sendResponses.add(status(409, """{"message":"This conversation is closed or disabled"}"""))
        assertTrue(rooms.send(roomId, "Too late", replyTo = "server-1") is OutboxResult.Rejected)
        val failed = pending().single()
        assertTrue(failed.failed)
        assertTrue(h.outbox.localSend(failed) is LocalSend.Rejected)
        h.clock.advance(OUTBOX_MAX_RETRY_MS * 10)
        assertNull("failed sends are never retried on their own", h.outbox.pump())
        assertEquals(1, sends.size)
        assertEquals(failed.id, rooms.discard(failed.id)?.id)
        assertTrue(pending().isEmpty())
        assertEquals("discarded text returns to the empty composer", ChatDraft("Too late", "server-1"), h.outbox.draft(key))
        assertNull("an unknown send", rooms.discard("missing"))

        // An explicit retry re-arms a failed send with the same id.
        sendResponses.add(status(403, """{"message":"no"}"""))
        rooms.send(roomId, "Again")
        val again = pending().single()
        assertTrue(again.failed)
        assertTrue(rooms.retry(again.id) is OutboxResult.Accepted)
        assertTrue(pending().isEmpty())
        assertEquals(sent(1).str("client_request_id"), sent(2).str("client_request_id"))
        // A newer send waits behind an older one in backoff: room messages keep their order.
        sendResponses.add(status(503))
        rooms.send(roomId, "First")
        h.clock.advance(OUTBOX_FIRST_RETRY_MS)
        rooms.send(roomId, "Second")
        assertEquals(listOf("Too late", "Again", "Again", "First", "First", "Second"), sends.indices.map { sent(it).str("content") })
    }

    @Test fun roomsRenderFromTheCacheAndSignOutWipesEverything() = runBlocking {
        val rooms = h.repository()
        rooms.refresh(RefreshReason.Start)
        openRoom(rooms)
        assertNotNull(h.savedCacheText())
        h.outbox.setDraft(key, "Keep me", null)
        rooms.close()

        // Cold start offline: the directory and the room's recent events come from the cache.
        val coldOutbox = h.restartOutbox()
        val cold = h.repository(api = { null })
        cold.restoreCache()
        val directory = cold.directory.value.data!!
        assertTrue(directory.fromCache)
        assertEquals(listOf(roomId), directory.rooms.map { it.id })
        cold.open(roomId)
        assertEquals(listOf("server-1"), cold.timeline.value!!.events.map { it.str("id") })
        assertTrue(cold.timeline.value!!.fromCache)
        assertEquals("Keep me", coldOutbox.draft(key)?.text)

        cold.clear()
        assertNull("sign-out deletes the room cache", h.savedCacheText())
        assertNull(coldOutbox.draft(key))
        assertNull(cold.timeline.value)
        assertNull(cold.directory.value.data)
    }

    @Test fun losingRevealContentDropsCachedContentAndRoomSends() = runBlocking {
        val rooms = h.repository()
        rooms.refresh(RefreshReason.Start)
        openRoom(rooms)
        h.outbox.setDraft(key, "Private draft", null)
        h.outbox.enqueue(OutboxEntry("e", key, "/rooms/send", "{}", "now"), attempt = false)
        h.outbox.enqueue(OutboxEntry("d", "agent", "/agents/agent/messages", "{}", "now"), attempt = false)
        assertTrue(h.savedCacheText()!!.contains("Earlier"))
        val wipes = rooms.cacheWipes
        rooms.applyMe(me(Capability.MESSAGING_READ))
        rooms.refresh(RefreshReason.Live)
        assertFalse(h.savedCacheText()!!.contains("Earlier"))
        assertTrue("the directory stays", h.savedCacheText()!!.contains(roomId))
        assertTrue(rooms.cacheWipes > wipes)
        assertEquals(listOf("d"), h.outbox.snapshot.value.entries.map { it.id })
        assertNull(h.outbox.draft(key))
        assertNull(rooms.timeline.value)
        assertNull("nothing is sent without content access", rooms.send(roomId, "Hidden"))
        delay(50)
        assertTrue(sends.isEmpty())
    }
}

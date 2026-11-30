package io.uggs.orchestrator.data.outbox

import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.int
import io.uggs.orchestrator.core.model.obj
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.FailureKind
import io.uggs.orchestrator.core.network.failureKind
import io.uggs.orchestrator.core.store.Connection
import io.uggs.orchestrator.core.store.TestCiphers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.TimeUnit

/** Carried from 0.x ChatOutboxTest, plus the 0.10.2 file upgrade. */
class ChatOutboxTest {
    private val owner = Connection("https://fleet.example", "private-token", "phone", null).owner
    private val metadata = buildJsonObject { put("attachments", JsonArray(listOf(JsonPrimitive("4b0c3a8e-5d2f-4c1e-9a7b-1f2e3d4c5b6a")))); put("reply_to", 7) }

    private fun send(id: String, conversation: String = "agent", failed: Boolean = false, text: String = "x", type: String? = null) =
        OutboxEntry(id, conversation, "/agents/$conversation/messages", buildJsonObject { put("client_message_id", id); put("content", text) }.toString(), "2026-10-29T10:00:00Z", failed, type = type)

    private fun directSend(id: String, text: String = "Hello") = OutboxRepository.entry(
        id, "agent", "/agents/agent/messages", buildJsonObject { put("client_message_id", id); put("content", text); put("metadata", metadata) },
        JsonObject.serializer(), OutboxOps.SEND, "2026-10-29T10:00:00Z")

    @Test fun aPersistedSendRestoresWithTheSameIdAndBody() {
        val outbox = ChatOutbox(owner).apply { enqueue(directSend("u-1")) }
        val restored = ChatOutbox(owner, outbox.json())
        val entry = restored.entries.single()
        assertEquals(outbox.entries.single().body, entry.body)
        assertEquals("u-1", entry.id)
        assertEquals("u-1", AppJson.parseToJsonElement(entry.body).let { it as JsonObject }.str("client_message_id"))
        assertEquals(7, (AppJson.parseToJsonElement(entry.body) as JsonObject).obj("metadata")?.int("reply_to"))
        assertEquals(OutboxOps.SEND, entry.op)
        assertFalse(outbox.json()!!.contains("private-token"))
        // 1.0 types round-trip; untyped 0.10.2 entries read as sends by their conversation.
        val answer = send("u-2", type = OutboxOps.ANSWER)
        assertEquals(OutboxOps.ANSWER, ChatOutbox(owner, ChatOutbox(owner).apply { enqueue(answer) }.json()).entries.single().op)
        assertEquals(OutboxOps.SEND, send("u-3").op)
        assertEquals(OutboxOps.ROOM_SEND, send("u-4", conversation = "room:r").op)
        assertTrue(send("u-4", conversation = "room:r").room)
    }

    @Test fun processKilledAfterTheServerAcceptedResendsTheSameIdAndPayload() = runBlocking {
        val server = MockWebServer()
        try {
            // The server stores the message, then the connection dies before the ACK.
            server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
            server.enqueue(MockResponse().setResponseCode(202).setBody("""{"status":"ok","data":{"message_id":"m1","status":"queued"}}"""))
            server.start()
            val client = ApiClient(server.url("/").toString(), "test", OkHttpClient())
            val outbox = ChatOutbox(owner)
            var saved: String? = null
            outbox.onChange = { saved = outbox.json() }
            outbox.enqueue(directSend("u-1"))
            assertNotNull("persisted before the request", saved)
            val entry = outbox.entries.single()
            val first = client.postRaw(entry.path, entry.body, JsonObject.serializer(), entry.id)
            val rejection = OutboxResult.Rejected((first as ApiResult.Err).error)
            assertEquals(FailureKind.Transient, rejection.kind)
            outbox.update(entry.id) { it.afterFailure(rejection, 1_000) }

            // Restart: only the encrypted blob survives.
            val restarted = ChatOutbox(owner, saved)
            val again = restarted.entries.single()
            assertEquals(0L, again.nextAttemptAt)
            assertEquals(1, again.attempts)
            val second = client.postRaw(again.path, again.body, JsonObject.serializer(), again.id)
            assertEquals("m1", (second as ApiResult.Ok).value.str("message_id"))
            restarted.remove(again.id)
            assertNull(restarted.json())

            val requests = (1..2).map { server.takeRequest(2, TimeUnit.SECONDS)!! }
            assertEquals(requests[0].body.readUtf8(), requests[1].body.readUtf8())
            assertEquals(listOf("u-1", "u-1"), requests.map { it.getHeader("Idempotency-Key") })
            assertEquals("/companion/v1/agents/agent/messages", requests[1].path)
        } finally { server.close() }
    }

    @Test fun definitiveRejectionsStopWhileTransientOnesBackOff() = runBlocking {
        for (status in listOf(400, 410, 413, 422)) assertEquals("$status", FailureKind.Definitive, AppError.Rejected(status, null).failureKind())
        for (error in listOf(AppError.Forbidden(null), AppError.NotFound(null), AppError.Conflict(null))) assertEquals(FailureKind.Definitive, error.failureKind())
        for (error in listOf(AppError.Rejected(408, null), AppError.RateLimited(null), AppError.Server(500, null), AppError.Server(503, null),
            AppError.Offline, AppError.Timeout, AppError.Tls, AppError.Local(IllegalStateException("no ack")))) assertEquals("$error", FailureKind.Transient, error.failureKind())
        assertEquals(FailureKind.HoldForSession, AppError.Unauthorized("device_revoked").failureKind())
        assertEquals(listOf(30_000L, 60_000L, 120_000L, 240_000L, 300_000L, 300_000L), (1..6).map(::outboxRetryDelay))

        val base = send("a")
        val transient = base.afterFailure(OutboxResult.Rejected(AppError.Server(503, "busy")), 5_000) { it.errorCode.orEmpty() }
        assertFalse(transient.failed)
        assertEquals(1, transient.attempts)
        assertEquals(35_000L, transient.nextAttemptAt)
        val slowDown = transient.afterFailure(OutboxResult.Rejected(AppError.RateLimited(600)), 5_000)
        assertEquals("Retry-After wins over a shorter backoff", 605_000L, slowDown.nextAttemptAt)
        val definitive = transient.afterFailure(OutboxResult.Rejected(AppError.Conflict("idempotency_key_reused")), 9_000) { it.errorCode.orEmpty() }
        assertTrue(definitive.failed)
        assertEquals("idempotency_key_reused", definitive.error)
        assertEquals(0L, definitive.nextAttemptAt)
        val held = base.afterFailure(OutboxResult.Rejected(AppError.Unauthorized(null)), 9_000)
        assertFalse(held.failed)
        assertEquals(0, held.attempts)

        val server = MockWebServer()
        try {
            server.enqueue(MockResponse().setResponseCode(409).setBody("""{"status":"error","message":"closed","code":"agent_offline"}"""))
            server.enqueue(MockResponse().setResponseCode(429).setHeader("Retry-After", "90").setBody("""{"status":"error","message":"slow down"}"""))
            server.enqueue(MockResponse().setResponseCode(401).setBody("""{"status":"error","code":"device_revoked"}"""))
            server.start()
            val client = ApiClient(server.url("/").toString(), "test", OkHttpClient())
            suspend fun post() = (client.postRaw(base.path, base.body, JsonObject.serializer(), base.id) as ApiResult.Err).error
            val conflict = post()
            assertEquals(FailureKind.Definitive, conflict.failureKind())
            assertEquals("agent_offline", conflict.errorCode)
            val limited = post()
            assertEquals(FailureKind.Transient, limited.failureKind())
            assertEquals(90, (limited as AppError.RateLimited).retryAfterSeconds)
            assertEquals(FailureKind.HoldForSession, post().failureKind())
        } finally { server.close() }
    }

    @Test fun draftsRestorePerConversationAndEmptyDraftsDisappear() {
        val outbox = ChatOutbox(owner)
        outbox.setDraft("agent", "Half written", "12")
        outbox.setDraft("room:r1", "Room text", "6f0e1c2b-0000-4000-8000-000000000001")
        outbox.setDraft("agent-2", "Other", null)
        val restored = ChatOutbox(owner, outbox.json())
        assertEquals(ChatDraft("Half written", "12"), restored.draft("agent"))
        assertEquals(ChatDraft("Room text", "6f0e1c2b-0000-4000-8000-000000000001"), restored.draft("room:r1"))
        assertEquals(listOf("agent", "room:r1", "agent-2"), restored.drafts.keys.toList())
        restored.setDraft("agent", "", null)
        assertNull(restored.draft("agent"))
        assertNull(restored.draft(null))
        // Live state typed before the restore finished wins over the saved copy.
        val live = ChatOutbox(owner).apply { setDraft("agent", "Typed now", null); enqueue(send("live")) }
        live.restore(owner, ChatOutbox(owner).apply { setDraft("agent", "Old", null); enqueue(send("saved")) }.json())
        assertEquals("Typed now", live.draft("agent")!!.text)
        assertEquals(listOf("saved", "live"), live.entries.map { it.id })
    }

    @Test fun unreadableForeignAndOldDataRestoreAsEmpty() {
        val good = ChatOutbox(owner).apply { enqueue(send("a")); setDraft("agent", "draft", null) }.json()!!
        assertEquals(1, ChatOutbox(owner, good).entries.size)
        val foreign = org.json.JSONObject(good).put("owner", "other").toString()
        for (bad in listOf("not json", "{}", "[]", good.replace("\"version\":1", "\"version\":2"), foreign, null)) {
            assertTrue(bad.toString(), ChatOutbox(owner, bad).isEmpty)
        }
        assertTrue(ChatOutbox("", good).isEmpty)
        // A damaged entry is skipped, the rest survives.
        val damaged = org.json.JSONObject(good).apply { getJSONArray("entries").put(org.json.JSONObject().put("id", "x").put("body", "{broken")) }.toString()
        assertEquals(listOf("a"), ChatOutbox(owner, damaged).entries.map { it.id })
        assertTrue(ChatOutbox(owner, "x".repeat(ChatOutbox.MAX_BYTES + 1)).isEmpty)
        // Decryptable but malformed shapes never crash the restore.
        val odd = org.json.JSONObject(good).apply { getJSONArray("entries").put(5).put("text"); put("draft_order", org.json.JSONArray().put(3).put("agent")) }.toString()
        val tolerant = ChatOutbox(owner, odd)
        assertEquals(listOf("a"), tolerant.entries.map { it.id })
        assertEquals("draft", tolerant.draft("agent")!!.text)
        assertTrue(ChatOutbox(owner, org.json.JSONObject(good).put("drafts", "broken").put("entries", 7).toString()).isEmpty)
        // Paths must stay relative companion paths; bodies must stay JSON objects.
        val wrongPath = org.json.JSONObject(good).apply { getJSONArray("entries").getJSONObject(0).put("path", "https://evil.example/x") }.toString()
        assertTrue(ChatOutbox(owner, wrongPath).entries.isEmpty())
    }

    @Test fun sizeBudgetDropsOldDraftsThenFailedThenOldestSends() {
        val outbox = ChatOutbox(owner)
        repeat(ChatOutbox.MAX_ENTRIES) { outbox.enqueue(send("e$it", failed = it == 10)) }
        outbox.enqueue(send("newest"))
        assertEquals(ChatOutbox.MAX_ENTRIES, outbox.entries.size)
        assertNull("failed sends go first", outbox.entry("e10"))
        outbox.enqueue(send("newer"))
        assertNull("then the oldest", outbox.entry("e0"))

        val big = "x".repeat(300 * 1024)
        val bytes = ChatOutbox(owner)
        bytes.setDraft("old-draft", big, null)
        bytes.enqueue(send("failed", failed = true, text = big))
        bytes.enqueue(send("pending", text = big))
        bytes.setDraft("new-draft", big, null)
        assertNull(bytes.draft("old-draft"))
        assertNotNull(bytes.draft("new-draft"))
        assertEquals(listOf("failed", "pending"), bytes.entries.map { it.id })
        bytes.enqueue(send("another", text = big))
        assertTrue(bytes.drafts.isEmpty())
        assertEquals(listOf("failed", "pending", "another"), bytes.entries.map { it.id })
        bytes.enqueue(send("last", text = big))
        assertEquals(listOf("pending", "another", "last"), bytes.entries.map { it.id })
        assertTrue(bytes.json()!!.toByteArray().size <= ChatOutbox.MAX_BYTES)
        repeat(ChatOutbox.MAX_DRAFTS + 5) { bytes.setDraft("d$it", "t", null) }
        assertEquals(ChatOutbox.MAX_DRAFTS, bytes.drafts.size)
        assertNull(bytes.draft("d0"))
    }

    @Test fun signOutAndCapabilityLossWipeAndFenceRestores() {
        val outbox = ChatOutbox(owner).apply {
            enqueue(send("direct")); enqueue(send("room", conversation = "room:r1"))
            setDraft("agent", "direct draft", null); setDraft("room:r1", "room draft", null)
        }
        var saved: String? = "unchanged"
        outbox.onChange = { saved = outbox.json() }
        val wipes = outbox.wipes
        outbox.clearWhere(drafts = false) { !ConversationKeys.isRoom(it) }
        assertEquals(listOf("room"), outbox.entries.map { it.id })
        assertNotNull(outbox.draft("agent"))
        outbox.clearWhere { ConversationKeys.isRoom(it) }
        assertTrue(outbox.entries.isEmpty())
        assertNull(outbox.draft("room:r1"))
        outbox.clear()
        assertTrue(outbox.isEmpty)
        assertNull("an empty outbox deletes its file", saved)
        assertTrue(outbox.wipes > wipes)
        outbox.reset("other-owner")
        assertEquals("other-owner", outbox.owner)
        assertTrue(outbox.snapshot.value.isEmpty)
    }

    @Test fun theOutboxFileOf0102IsReadUnchanged() {
        // Written by the 0.10.2 `ChatOutbox` itself (org.json key order and `\/` escapes included).
        val fixture = TestCiphers.fixture("outbox-0.10.2.json")
        val oldOwner = Connection("https://fleet.example", "0f".repeat(32), "phone-1", null).owner
        val outbox = ChatOutbox(oldOwner, fixture)
        assertEquals(listOf("11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222",
            "33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444"), outbox.entries.map { it.id })
        val (message, answer, room, failed) = outbox.entries
        assertEquals("/agents/1b4e28ba-2fa1-11d2-883f-0016d3cca427/messages", message.path)
        val oldBodies = org.json.JSONObject(fixture).getJSONArray("entries").let { list -> (0 until list.length()).map { list.getJSONObject(it).getString("body") } }
        assertEquals("frozen bodies stay byte for byte", oldBodies, outbox.entries.map { it.body })
        assertEquals(OutboxOps.SEND, message.op)
        assertEquals(3, answer.attempts)
        assertEquals("not persisted: due at once after the upgrade", 0L, answer.nextAttemptAt)
        assertEquals("HTTP 503", answer.error)
        assertEquals("/agents/1b4e28ba-2fa1-11d2-883f-0016d3cca427/prompts/p-1/answer", answer.path)
        assertEquals(OutboxOps.ROOM_SEND, room.op)
        assertEquals("room:6f0e1c2b-0000-4000-8000-0000000000aa", room.conversation)
        assertTrue(failed.failed)
        assertEquals("Agent is offline", failed.error)
        assertEquals(listOf("2c5f39cb-3fb2-22e3-994f-1127e4ddb538", "room:6f0e1c2b-0000-4000-8000-0000000000aa", "1b4e28ba-2fa1-11d2-883f-0016d3cca427"), outbox.drafts.keys.toList())
        assertEquals(ChatDraft("Room draft", "ev-2"), outbox.draft("room:6f0e1c2b-0000-4000-8000-0000000000aa"))
        assertEquals(ChatDraft("Plain draft", null), outbox.draft("1b4e28ba-2fa1-11d2-883f-0016d3cca427"))
        assertTrue("the fixture belongs to its own pairing", ChatOutbox(owner, fixture).isEmpty)

        // What 1.0 writes back is still a 0.10.2 document: the old reader takes it unchanged.
        val rewritten = outbox.json()!!
        val old = io.uggs.orchestrator.support.Legacy0102.Outbox(oldOwner, rewritten)
        assertEquals(outbox.entries.map { it.id }, old.entries.map { it.id })
        assertEquals(outbox.entries.map { it.body }, old.entries.map { it.body })
        assertEquals(outbox.drafts.keys.toList(), old.drafts.keys.toList())
    }
}

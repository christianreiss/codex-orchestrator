package io.uggs.orchestrator.data.transcript

import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.DeliveryState
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.model.PendingPrompt
import io.uggs.orchestrator.core.model.Presence
import io.uggs.orchestrator.core.model.TranscriptEvent
import io.uggs.orchestrator.core.model.long
import io.uggs.orchestrator.core.model.obj
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.store.SessionFiles
import io.uggs.orchestrator.data.RefreshReason
import io.uggs.orchestrator.data.outbox.OutboxOps
import io.uggs.orchestrator.data.outbox.OutboxResult
import io.uggs.orchestrator.data.rooms.RoomsHarness
import io.uggs.orchestrator.data.rooms.blobWriter
import io.uggs.orchestrator.data.rooms.ok
import io.uggs.orchestrator.data.rooms.status
import io.uggs.orchestrator.data.rooms.testOwner
import io.uggs.orchestrator.data.rooms.until
import io.uggs.orchestrator.feature.conversation.refusedAnswers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.util.concurrent.ConcurrentLinkedQueue

/** Direct transcripts against a scripted server: paging, deliveries, writes through the outbox, hints, cache. */
class TranscriptRepositoryTest {
    private val h = RoomsHarness()
    private val writer = blobWriter(h.scope, File(h.dir, SessionFiles.TRANSCRIPTS), SessionFiles.TRANSCRIPTS_MAX_BYTES)
    private val agents = mutableMapOf<String, AgentSession>()
    private val writeResponses = ConcurrentLinkedQueue<okhttp3.mockwebserver.MockResponse>()
    private val all = Me(capabilities = listOf(Capability.PORTAL_READ, Capability.PORTAL_MANAGE, Capability.PORTAL_TRANSCRIPT))
    @After fun stop() = h.close()

    private fun event(cursor: Long, type: String = "assistant_message", extra: JsonObject? = null) = buildJsonObject {
        put("cursor", cursor); put("type", type); put("created_at", "2026-10-29T10:00:00Z")
        put("payload", JsonObject(buildJsonObject { put("text", "Text $cursor") } + extra.orEmpty()))
    }
    private fun page(events: List<JsonObject>, next: Long?, deliveries: String? = null) =
        """{"events":${JsonArray(events)},"next_cursor":${next ?: "null"}${deliveries?.let { ""","deliveries":$it""" } ?: ""}}"""
    private suspend fun repository(me: Me = all, dir: File? = null) =
        TranscriptRepository(h.scope, h::client, h.outbox, writer, h.clock, testOwner, agent = { agents[it] }, legacyFiles = { listOfNotNull(dir) }).apply { applyMe(me) }
    private fun savedCache() = runBlocking { writer.flush(); ChatHistoryCache(testOwner, writer.read()) }
    private fun eventPaths(session: String = "a") = h.paths().filter { it.startsWith("/agents/$session/events") }
    private fun bodyOf(path: String) = AppJson.parseToJsonElement(h.requests.last { it.second == path }.third) as JsonObject

    /** Serves `events?tail=1` / `events?after=N` from [events], [size] per page; writes answer from [writeResponses] or accept. */
    private fun serve(events: () -> List<JsonObject>, size: Int = EVENTS_PAGE_SIZE, deliveries: String? = null) {
        h.handler = { method, path, _ ->
            val query = path.substringAfter('?', "")
            when {
                path.contains("/events?") -> {
                    val list = events()
                    val after = if (query == "tail=1") null else query.removePrefix("after=").toLong()
                    val slice = if (after == null) list.takeLast(size) else list.filter { it.long("cursor")!! > after }.take(size)
                    ok(page(slice, slice.lastOrNull()?.long("cursor") ?: after, deliveries))
                }
                method == "PUT" && path.endsWith("/follow") -> ok("""{"followed":true}""")
                method == "POST" -> writeResponses.poll() ?: ok("""{"ok":true}""")
                else -> status(404)
            }
        }
    }

    @Test fun pagingStartsAtTheTailThenFollowsCursorsAndFullPages() = runBlocking {
        val events = (1L..260L).map { event(it) }.toMutableList()
        serve({ events }, size = EVENTS_PAGE_SIZE)
        agents["a"] = AgentSession(id = "a", presence = Presence.Idle)
        val repo = repository()
        repo.refresh("a", RefreshReason.Open)
        assertEquals(listOf("/agents/a/events?tail=1", "/agents/a/events?after=260"), eventPaths())
        val t = repo.transcript("a").value.data!!
        assertEquals((11L..260L).toList(), t.events.map { it.cursor })
        assertEquals(260L, t.cursor)
        events += (261L..520L).map { event(it) }
        h.requests.clear()
        repo.refresh("a", RefreshReason.Live)
        assertEquals("a full page asks for the next one", listOf("/agents/a/events?after=260", "/agents/a/events?after=510"), eventPaths())
        assertEquals(520L, repo.transcript("a").value.data!!.cursor)
        assertEquals("the known card is cached", 520L, savedCache().cursor("a"))
    }

    @Test fun theAdvertisedReplyIsFetchedAndLostHistoryReloadsFromTheTail() = runBlocking {
        val events = listOf(event(5)) + (6L..20L).map { event(it, "progress") }
        serve({ events }, size = 10)
        val client = h.client()
        // The tail holds only progress: the advertised reply (cursor 5) is fetched by itself.
        val loaded = loadDirectHistory(client, "a", expectedReply = 5, loaded = emptyList(), loadedCursor = 0, eventsLoaded = false)
        assertEquals(listOf("/agents/a/events?tail=1", "/agents/a/events?after=4"), eventPaths())
        assertTrue(loaded.events.any { it.cursor == 5L && it.type == "assistant_message" })
        assertEquals(20L, loaded.cursor)
        // Cached replies past the advertised one: the server lost history, the transcript reloads from its tail.
        h.requests.clear()
        val stale = listOf(TranscriptEvent(cursor = 90, type = "assistant_message"))
        val reloaded = loadDirectHistory(client, "a", expectedReply = 5, loaded = stale, loadedCursor = 90, eventsLoaded = true)
        assertEquals("/agents/a/events?tail=1", eventPaths().first())
        assertFalse(reloaded.events.any { it.cursor == 90L })
        // An unknown card runs neither check.
        h.requests.clear()
        loadDirectHistory(client, "a", expectedReply = null, loaded = stale, loadedCursor = 90, eventsLoaded = true)
        assertEquals(listOf("/agents/a/events?after=90"), eventPaths())
    }

    @Test fun topLevelDeliveriesAreIndexedByBothIdsAndKeptAcrossRefreshes() = runBlocking {
        val own = event(3, "user_message", buildJsonObject { put("message_id", "m1"); put("client_message_id", "c1") })
        var deliveries: String? = """[{"message_id":"m1","client_message_id":"c1","delivery":{"state":"delivered","updated_at":"2026-10-29T10:00:01Z"}}]"""
        h.handler = { _, path, _ -> if (path.contains("/events?")) ok(page(if (path.endsWith("tail=1")) listOf(event(1), own) else emptyList(), 3, deliveries)) else status(404) }
        val repo = repository()
        repo.refresh("a", RefreshReason.Open)
        val first = repo.transcript("a").value.data!!.deliveries
        assertEquals(DeliveryState.Delivered, first["m1"]!!.state)
        assertEquals(DeliveryState.Delivered, first["c1"]!!.state)
        deliveries = null
        repo.refresh("a", RefreshReason.Live)
        assertEquals("a page without deliveries keeps the known ones", DeliveryState.Delivered, repo.transcript("a").value.data!!.deliveries["m1"]!!.state)
        assertNull("an unknown card is not cached", savedCache().agents().firstOrNull())
    }

    @Test fun sendsGoThroughTheOutboxAndARepeatedTapRetriesTheSameMessage() = runBlocking {
        serve({ emptyList() })
        val repo = repository()
        repo.open("a")
        writeResponses.add(status(503))
        val first = repo.send("a", "Hello", attachments = listOf("f1", "f1"), replyTo = 7)
        assertTrue(first is OutboxResult.Rejected)
        val entry = h.outbox.snapshot.value.entries("a").single()
        assertEquals(OutboxOps.SEND, entry.op)
        val body = bodyOf("/agents/a/messages")
        assertEquals(entry.id, body.str("client_message_id"))
        assertEquals("Hello", body.str("content"))
        assertEquals(7L, body.obj("metadata")!!.long("reply_to"))
        assertEquals("""["f1"]""", body.obj("metadata")!!["attachments"].toString())
        val bubble = repo.localEvents("a").single()
        assertTrue(bubble.cursor < 0); assertEquals("Hello", bubble.text); assertEquals(entry.id, bubble.messageId)
        // The same tap again while it waits: the same message, not a second one.
        assertTrue(repo.send("a", "Hello", attachments = listOf("f1"), replyTo = 7) is OutboxResult.Accepted)
        val ids = h.requests.filter { it.second == "/agents/a/messages" }.map { (AppJson.parseToJsonElement(it.third) as JsonObject).str("client_message_id") }
        assertEquals(listOf(entry.id, entry.id), ids)
        assertTrue(h.outbox.snapshot.value.entries("a").isEmpty())
        until("an open conversation refreshes after the delivery") { eventPaths().isNotEmpty() }
        // A send whose ACK was lost but which the transcript already holds is drawn once.
        val confirmed = TranscriptEvent(cursor = 4, type = "user_message", payload = buildJsonObject { put("client_message_id", "x") })
        writeResponses.add(status(503))
        repo.send("a", "Other")
        assertEquals(1, repo.localEvents("a").size)
        val other = h.outbox.snapshot.value.entries("a").single()
        assertTrue(repo.localEvents("a", listOf(confirmed.copy(payload = buildJsonObject { put("client_message_id", other.id) }))).isEmpty())
        assertNull("nothing without manage access", repository(Me(capabilities = listOf(Capability.PORTAL_TRANSCRIPT))).send("a", "No"))
    }

    @Test fun answersAndWithdrawsAreFrozenOutboxWritesToo() = runBlocking {
        serve({ emptyList() })
        val repo = repository()
        val prompt = PendingPrompt(id = "p1", version = 3)
        assertTrue(repo.answer("a", prompt, "Yes", choiceValue = "yes") is OutboxResult.Accepted)
        val answer = bodyOf("/agents/a/prompts/p1/answer")
        assertEquals("Yes", answer.str("answer")); assertEquals(3L, answer.long("version"))
        assertEquals("yes", answer.obj("metadata")!!.str("choice_value"))
        assertNotNull(answer.str("client_message_id"))
        assertNull("a prompt without an id cannot be answered", repo.answer("a", PendingPrompt(), "Yes"))
        assertTrue(repo.withdraw("a", "m9") is OutboxResult.Accepted)
        assertEquals("{}", h.requests.last { it.second == "/agents/a/messages/m9/cancel" }.third)
        // A failed withdraw is retried by the same intent, with the same idempotency key.
        writeResponses.add(status(409))
        repo.withdraw("a", "m8")
        assertTrue(h.outbox.snapshot.value.entries("a").single().failed)
        repo.withdraw("a", "m8")
        val keys = h.keys.filter { it.first == "/agents/a/messages/m8/cancel" }.map { it.second }
        assertEquals(2, keys.size); assertEquals(1, keys.toSet().size)
        assertTrue(h.outbox.snapshot.value.entries("a").isEmpty())
    }

    @Test fun aRefusedTypedAnswerGoesBackToTheFieldWithItsQuoteAndAButtonDoesNot() = runBlocking {
        serve({ emptyList() })
        val repo = repository()
        val prompt = PendingPrompt(id = "p1")
        writeResponses.add(status(409))
        repo.answer("a", prompt, "After the lab run", replyTo = 7)
        val refused = h.outbox.snapshot.value.entries("a").single()
        assertTrue(refused.failed)
        assertEquals("a typed answer keeps its quote", 7L, bodyOf("/agents/a/prompts/p1/answer").obj("metadata")!!.long("reply_to"))
        assertEquals("the question is open again", setOf("p1"), refusedAnswers("a", setOf("p1", "p2"), h.outbox.snapshot.value))
        repo.discard(refused.id, restoreDraft = true)
        assertEquals("After the lab run", h.outbox.draft("a")!!.text)
        assertEquals("7", h.outbox.draft("a")!!.replyTo)
        h.outbox.setDraft("a", "", null)
        writeResponses.add(status(409))
        repo.answer("a", prompt, "Yes", choiceValue = "yes")
        repo.discard(h.outbox.snapshot.value.entries("a").single().id, restoreDraft = true)
        assertTrue("a button has no words to edit", h.outbox.draft("a")?.text.isNullOrEmpty())
    }

    @Test fun liveInvalidationsRefreshOnlyTheHintedOpenConversations() = runBlocking {
        serve({ listOf(event(1)) })
        val repo = repository()
        repo.open("a"); repo.open("b"); repo.open("b"); repo.close("b")
        repo.onInvalidation(setOf("b", "closed"))
        assertEquals(listOf("/agents/b/events?tail=1"), h.paths())
        h.requests.clear()
        repo.onInvalidation(null)
        assertEquals(setOf("/agents/a/events?tail=1", "/agents/b/events?after=1"), h.paths().toSet())
        repo.close("b")
        h.requests.clear()
        repo.onInvalidation(null)
        assertEquals("b is closed now", listOf("/agents/a/events?after=1"), h.paths())
    }

    @Test fun theCacheRestoresOfflineDeletesTheLegacyFileAndIsWipedWithTheTranscriptPermission() = runBlocking {
        val legacyDir = File(h.dir, "nobackup").apply { mkdirs() }
        val legacy = File(legacyDir, "active-chat-cache.bin").apply { writeText("0.x") }
        writer.persist(ChatHistoryCache(testOwner).apply { remember(AgentSession(id = "a", presence = Presence.Idle, sessionName = "Review"), listOf(TranscriptEvent(9, "assistant_message"))) }.json())
        writer.flush()
        val repo = repository(dir = legacyDir)
        repo.restoreCache()
        assertFalse("the 0.x cache is deleted", legacy.exists())
        val cached = repo.transcript("a").value.data!!
        assertTrue(cached.fromCache); assertEquals(listOf(9L), cached.events.map { it.cursor }); assertEquals(9L, cached.cursor)
        assertEquals("Review", repo.cachedAgents().single().sessionName)
        // The first load continues after the cached cursor.
        serve({ listOf(event(9), event(10)) })
        repo.refresh("a", RefreshReason.Open)
        assertEquals(listOf("/agents/a/events?after=9"), h.paths())
        assertFalse(repo.transcript("a").value.data!!.fromCache)
        // A 404 removes the conversation from the cache.
        agents["a"] = AgentSession(id = "a", presence = Presence.Idle)
        h.handler = { _, _, _ -> status(404) }
        repo.refresh("a", RefreshReason.Live)
        assertTrue(savedCache().events("a").isEmpty())
        // Losing reveal_transcript wipes transcripts and the file.
        writer.persist(ChatHistoryCache(testOwner).apply { remember(AgentSession(id = "b", presence = Presence.Idle), listOf(TranscriptEvent(1, "assistant_message"))) }.json())
        repo.applyMe(Me(capabilities = listOf(Capability.PORTAL_READ)))
        writer.flush()
        assertNull(writer.read())
        assertNull(repo.transcript("a").value.data)
        h.requests.clear()
        repo.refresh("a", RefreshReason.Live)
        assertTrue("no transcript request without the permission", h.requests.isEmpty())
    }

    @Test fun followIsAnIdempotentPut() = runBlocking {
        serve({ emptyList() })
        val repo = repository()
        assertEquals(ApiResult.Ok(true), repo.follow("a", true))
        val put = h.requests.single()
        assertEquals("PUT", put.first); assertEquals("/agents/a/follow", put.second); assertEquals("""{"followed":true}""", put.third)
        h.handler = { _, _, _ -> status(503) }
        assertTrue(repo.follow("a", false) is ApiResult.Err)
    }

    @Test fun losingTheTranscriptPermissionInANewProcessDeletesTheFile() = runBlocking {
        writer.persist(ChatHistoryCache(testOwner).apply { remember(AgentSession(id = "a", presence = Presence.Idle), listOf(TranscriptEvent(1, "assistant_message"))) }.json())
        writer.flush()
        val fresh = blobWriter(h.scope, File(h.dir, SessionFiles.TRANSCRIPTS), SessionFiles.TRANSCRIPTS_MAX_BYTES)
        TranscriptRepository(h.scope, h::client, h.outbox, fresh, h.clock, testOwner).applyMe(Me(capabilities = listOf(Capability.PORTAL_READ)))
        fresh.flush()
        assertNull(fresh.read())
    }
}

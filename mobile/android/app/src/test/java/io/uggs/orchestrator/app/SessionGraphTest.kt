package io.uggs.orchestrator.app

import io.uggs.orchestrator.core.live.LinkState
import io.uggs.orchestrator.core.store.Connection
import io.uggs.orchestrator.core.store.MemoryStore
import io.uggs.orchestrator.core.time.Clock
import io.uggs.orchestrator.data.SessionHealth
import io.uggs.orchestrator.support.MockApi
import io.uggs.orchestrator.data.outbox.OutboxOps
import io.uggs.orchestrator.data.outbox.OutboxRepository
import io.uggs.orchestrator.support.MockApi.Companion.error
import io.uggs.orchestrator.support.MockApi.Companion.ok
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import io.uggs.orchestrator.support.testCipher
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** The session graph end to end against a fake server: link up → resync → every permitted scope is read. */
class SessionGraphTest {
    @get:Rule val tmp = TemporaryFolder()
    private val api = MockApi()
    private var socket: WebSocket? = null
    private var graph: SessionGraph? = null

    @After fun close() { graph?.close(); api.close() }

    private val me = """{"device_id":"d1","companion_api":2,"capabilities":["admin.read","auth.read_metadata","agent_portal.read","agent_portal.reveal_transcript","hosts.activate_insecure"]}"""

    private fun build(): SessionGraph {
        api.on("GET /ws", MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) { socket = webSocket; webSocket.send("""{"type":"hello","resync":true}""") }
        }))
        api.on("GET /me", ok(me))
        api.on("POST /agents", ok("""{"agents":[{"id":"s1","presence":"working","presence_source":"connection","liveness":"live","relay_ready":true}]}"""))
        api.on("GET /approvals", ok("""{"requests":[]}"""))
        api.on("GET /hosts", ok("""{"hosts":[]}"""))
        api.on("GET /accounts", ok("""{"engines":[]}"""))
        val connection = Connection(api.url, "token", "d1")
        return SessionGraph(connection, SessionDeps(api.http, tmp.root, testCipher(), MutableStateFlow(true), Clock.System, MemoryStore())).also { graph = it }
    }

    private suspend fun until(block: () -> Boolean) = withTimeout(5_000) { while (!block()) delay(20) }

    @Test fun theLinkResyncsEveryScopeMeFirst() = runBlocking {
        val graph = build()
        graph.foreground()
        withTimeout(5_000) { graph.live.state.first { it is LinkState.Live } }
        until { graph.agents.agents.isNotEmpty() && graph.accounts.accounts.value.data != null && graph.hosts.hosts.value.data != null }
        val paths = api.requests.map { "${it.method} ${it.path!!.removePrefix("/companion/v1")}" }.filter { it != "GET /ws" }
        assertEquals("GET /me", paths.first())
        assertTrue(paths.containsAll(listOf("POST /agents", "GET /approvals", "GET /hosts", "GET /accounts")))
        assertEquals(SessionHealth.Ok, graph.me.health.value)
        assertEquals("s1", graph.agents.agents.single().id)
    }

    @Test fun aChangedFrameRereadsOnlyItsScope() = runBlocking {
        val graph = build()
        graph.foreground()
        until { api.calls("GET /accounts").isNotEmpty() && api.calls("POST /agents").isNotEmpty() && api.calls("GET /hosts").isNotEmpty() }
        delay(100)
        val before = api.requests.size
        socket!!.send("""{"type":"changed","scopes":["agents"],"sessions":["s1"]}""")
        until { api.calls("POST /agents").size == 2 }
        delay(200)
        val after = api.requests.drop(before).map { "${it.method} ${it.path!!.removePrefix("/companion/v1")}" }
        assertEquals(listOf("POST /agents"), after)
    }

    @Test fun aSendAnswered401IsHeldUntilMeConfirmsTheSessionThenSent() = runBlocking {
        val graph = build()
        api.on("POST /agents/s1/messages", error(401, "unauthorized"), ok("""{"message_id":"m1"}"""))
        graph.foreground()
        until { graph.agents.agents.isNotEmpty() }
        val mesBefore = api.calls("GET /me").size
        val entry = OutboxRepository.entry("c-1", "s1", "/agents/s1/messages", buildJsonObject { put("client_message_id", "c-1"); put("content", "hi") },
            JsonObject.serializer(), OutboxOps.SEND, "2026-11-29T10:00:00Z")
        graph.outbox.enqueue(entry)
        until { api.calls("POST /agents/s1/messages").size == 2 }
        until { graph.outbox.snapshot.value.entries.isEmpty() }
        assertTrue(api.calls("GET /me").size > mesBefore)
        assertFalse(graph.outbox.heldForSession.value)
        assertEquals(listOf("c-1", "c-1"), api.calls("POST /agents/s1/messages").map { it.getHeader("Idempotency-Key") })
    }

    @Test fun aServerThatWasTooOldIsAskedAgainOnForeground() = runBlocking {
        val graph = build()
        api.on("GET /me", ok("""{"device_id":"d1"}"""), ok(me))
        graph.foreground()
        withTimeout(5_000) { graph.live.state.first { it == LinkState.ServerTooOld } }
        assertEquals(SessionHealth.ServerTooOld, graph.me.health.value)
        graph.background()
        graph.foreground()
        withTimeout(5_000) { graph.live.state.first { it is LinkState.Live } }
        assertEquals(SessionHealth.Ok, graph.me.health.value)
    }

    @Test fun roomFramesReachTheRoomsRepositoryAfterMe() = runBlocking {
        val graph = build()
        api.on("GET /me", ok("""{"device_id":"d1","companion_api":2,"capabilities":["agent_messaging.read","agent_messaging.reveal_content"]}"""))
        api.on("GET /rooms", ok("""{"rooms":[{"id":"r1","status":"open","members":[]}],"has_more":false}"""))
        graph.foreground()
        until { graph.rooms.directory.value.data?.rooms?.isNotEmpty() == true }
        val paths = api.requests.map { "${it.method} ${it.path!!.removePrefix("/companion/v1").substringBefore('?')}" }.filter { it != "GET /ws" }
        assertTrue("rooms are read only after /me", paths.indexOf("GET /me") < paths.indexOf("GET /rooms"))
        val reads = api.calls("GET /rooms").size
        socket!!.send("""{"type":"changed","scopes":["rooms"],"rooms":["r1"]}""")
        until { api.calls("GET /rooms").size > reads }
        socket!!.send("""{"type":"room_activity","room_id":"r1","actors":[{"address_id":"a1","name":"Builder","state":"working"}],"ttl_s":30}""")
        until { graph.rooms.activeActors("r1").isNotEmpty() }
        assertEquals("a1", graph.rooms.activeActors("r1").single().addressId)
    }

    @Test fun oneTriggerSendsEveryQueuedFollowerOfAConversation() = runBlocking {
        val graph = build()
        api.on("POST /rooms/send", ok("""{"event":{"id":"e"}}"""))
        graph.outbox.restore(graph.connection.owner)
        for (id in listOf("c-1", "c-2", "c-3")) graph.outbox.enqueue(OutboxRepository.entry(id, "room:r1", "/rooms/send",
            buildJsonObject { put("client_request_id", id); put("room_id", "r1"); put("content", id) }, JsonObject.serializer(), OutboxOps.ROOM_SEND, "2026-11-29T10:00:00Z"), attempt = false)
        graph.pumpOutbox()
        assertEquals(listOf("c-1", "c-2", "c-3"), api.calls("POST /rooms/send").map { it.getHeader("Idempotency-Key") })
        assertTrue(graph.outbox.snapshot.value.entries.isEmpty())
    }

    @Test fun wipeDiscardsEveryPerPairingFile() = runBlocking {
        val graph = build()
        graph.outbox.restore(graph.connection.owner)
        graph.outbox.setDraft("s1", "draft", null)
        graph.outbox.flush()
        assertTrue(java.io.File(tmp.root, io.uggs.orchestrator.core.store.SessionFiles.OUTBOX).exists())
        graph.wipe()
        val left = tmp.root.listFiles().orEmpty().filter { it.isFile }.map { it.name }
        assertTrue("left behind: $left", left.isEmpty())
        assertTrue(graph.outbox.snapshot.value.isEmpty)
    }

    @Test fun backgroundStopsTheLink() = runBlocking {
        val graph = build()
        graph.foreground()
        withTimeout(5_000) { graph.live.state.first { it is LinkState.Live } }
        graph.background()
        assertEquals(LinkState.Idle, graph.live.state.value)
    }
}

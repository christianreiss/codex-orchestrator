package io.uggs.orchestrator.app

import io.uggs.orchestrator.core.live.LinkState
import io.uggs.orchestrator.core.store.Connection
import io.uggs.orchestrator.core.store.MemoryStore
import io.uggs.orchestrator.core.time.Clock
import io.uggs.orchestrator.data.SessionHealth
import io.uggs.orchestrator.support.MockApi
import io.uggs.orchestrator.support.MockApi.Companion.ok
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
        api.on("POST /agents", ok("""{"agents":[{"id":"s1","presence":"working","presence_source":"connection","liveness":"live"}]}"""))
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

    @Test fun backgroundStopsTheLink() = runBlocking {
        val graph = build()
        graph.foreground()
        withTimeout(5_000) { graph.live.state.first { it is LinkState.Live } }
        graph.background()
        assertEquals(LinkState.Idle, graph.live.state.value)
    }
}

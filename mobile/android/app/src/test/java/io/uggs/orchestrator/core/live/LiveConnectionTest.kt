package io.uggs.orchestrator.core.live

import io.uggs.orchestrator.support.MockApi
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.take
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import kotlin.random.Random

class LiveConnectionTest {
    private val api = MockApi()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val sockets = CopyOnWriteArrayList<WebSocket>()
    private val network = MutableStateFlow(true)
    private val hold = MutableStateFlow<LinkState?>(null)
    private val verifications = AtomicInteger()
    private var verdict = AuthVerdict.Valid

    @After fun close() { scope.cancel(); api.close() }

    /** Each upgrade sends [onOpen] frames from the server side. */
    private fun serve(vararg onOpen: String) {
        api.on("GET /ws", MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) { sockets += webSocket; onOpen.forEach(webSocket::send) }
        }))
    }

    private fun live(timing: LiveTiming = LiveTiming()) = LiveConnection(
        open = { api.client().webSocket(it) }, scope = scope, network = network,
        verify = { verifications.incrementAndGet(); verdict }, hold = hold, timing = timing, random = Random(3),
    )

    private suspend fun LiveConnection.await(predicate: (LinkState) -> Boolean) { withTimeout(5_000) { state.first(predicate) } }

    @Test fun helloMakesTheLinkLiveAndChangedFramesBecomeScopedInvalidations() = runBlocking {
        serve("""{"type":"hello","resync":true,"epoch":"e","sequence":"1"}""",
            """{"type":"changed","scopes":["agents","rooms","me"],"sessions":["s1"],"rooms":["r1"],"epoch":"e","sequence":"2"}""")
        val live = live()
        val events = async { withTimeout(5_000) { live.events.take(4).toList() } }
        delay(50)
        live.start()
        live.await { it is LinkState.Live }
        val got = events.await()
        assertEquals(LiveEvent.Connected(resync = true, downForMs = null), got[0])
        val invalidations = got.drop(1).map { (it as LiveEvent.Invalidated).invalidation }
        assertEquals(listOf("agents", "rooms", "me"), invalidations.map { it.scope })
        assertEquals(setOf("s1"), invalidations[0].sessions); assertNull(invalidations[0].rooms)
        assertEquals(setOf("r1"), invalidations[1].rooms); assertNull(invalidations[1].sessions)
        assertNull(invalidations[2].sessions); assertNull(invalidations[2].rooms)
        assertEquals("Bearer token", api.requests.single().getHeader("Authorization"))
    }

    @Test fun aConfirmedRevokeEndsTheLink() = runBlocking {
        serve("""{"type":"hello","resync":true}""")
        verdict = AuthVerdict.Revoked
        val live = live()
        live.start()
        live.await { it is LinkState.Live }
        sockets.single().close(4001, "revoked")
        live.await { it == LinkState.Revoked }
        assertEquals(1, verifications.get())
        delay(1_500)
        assertEquals(1, api.requests.size)
    }

    @Test fun anUnconfirmedRevokeReconnects() = runBlocking {
        serve("""{"type":"hello","resync":true}""")
        verdict = AuthVerdict.Valid
        val live = live()
        live.start()
        live.await { it is LinkState.Live }
        sockets.single().close(4001, "revoked")
        live.await { it is LinkState.Reconnecting }
        live.await { it is LinkState.Live }
        assertEquals(1, verifications.get())
        assertEquals(2, api.requests.size)
    }

    @Test fun aSilentSocketIsReplacedAndTheGapIsReported() = runBlocking {
        serve("""{"type":"hello","resync":false}""")
        val live = live(LiveTiming(silenceMs = 300, helloTimeoutMs = 2_000))
        val events = async { withTimeout(8_000) { live.events.take(2).toList() } }
        delay(50)
        live.start()
        val (first, second) = events.await().map { it as LiveEvent.Connected }
        assertNull(first.downForMs)
        assertNotNull(second.downForMs)
        assertTrue(second.downForMs!! >= 0)
        assertTrue(api.requests.size >= 2)
    }

    @Test fun pingsKeepTheSocketButJunkDoesNot() = runBlocking {
        serve("""{"type":"hello","resync":true}""")
        val live = live(LiveTiming(silenceMs = 400, helloTimeoutMs = 2_000))
        live.start()
        live.await { it is LinkState.Live }
        repeat(5) { sockets.single().send("""{"type":"ping"}"""); delay(150) }
        assertEquals(1, api.requests.size)
        val junk = launch { while (isActive) { runCatching { sockets.last().send("junk") }; delay(100) } }
        live.await { it is LinkState.Reconnecting }
        junk.cancel()
    }

    @Test fun offlineWaitsForTheNetwork() = runBlocking {
        serve("""{"type":"hello","resync":true}""")
        network.value = false
        val live = live()
        live.start()
        live.await { it == LinkState.Offline }
        delay(200)
        assertTrue(api.requests.isEmpty())
        network.value = true
        live.await { it is LinkState.Live }
    }

    @Test fun losingTheNetworkClosesTheLiveSocket() = runBlocking {
        serve("""{"type":"hello","resync":true}""")
        val live = live()
        live.start()
        live.await { it is LinkState.Live }
        network.value = false
        live.await { it == LinkState.Offline }
    }

    @Test fun aDisabledApiIsShownAndRetried() = runBlocking {
        api.on("GET /ws", MockApi.error(503, "api_disabled"))
        val live = live()
        live.start()
        live.await { it == LinkState.ServiceDisabled }
    }

    @Test fun aHoldKeepsTheLinkClosedUntilItClears() = runBlocking {
        serve("""{"type":"hello","resync":true}""")
        hold.value = LinkState.ServerTooOld
        val live = live()
        live.start()
        live.await { it == LinkState.ServerTooOld }
        delay(200)
        assertTrue(api.requests.isEmpty())
        hold.value = null
        live.await { it is LinkState.Live }
    }

    @Test fun stopReturnsToIdleAndReconnectNowSkipsTheBackoff() = runBlocking {
        serve("""{"type":"hello","resync":true}""")
        val live = live()
        live.start()
        live.await { it is LinkState.Live }
        sockets.single().close(1013, "try again")
        live.await { it is LinkState.Reconnecting }
        live.reconnectNow()
        withTimeout(800) { live.state.first { it is LinkState.Live } }
        live.stop()
        assertEquals(LinkState.Idle, live.state.value)
    }
}

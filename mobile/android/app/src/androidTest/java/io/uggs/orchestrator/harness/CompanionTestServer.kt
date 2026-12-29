package io.uggs.orchestrator.harness

import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.app.AppGraph
import io.uggs.orchestrator.app.OrchestratorApp
import io.uggs.orchestrator.core.network.HttpClientFactory
import io.uggs.orchestrator.core.store.Connection
import io.uggs.orchestrator.push.PushHandler
import kotlinx.serialization.json.JsonObject
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert
import org.junit.rules.ExternalResource
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * The companion API on a local HTTPS MockWebServer (harness). A JUnit rule: it starts the server,
 * points [AppGraph.networkFactory] at a client that trusts its certificate and rebuilds the app graph, so
 * every test starts from a clean process graph with no pairing ([unpaired]) or a seeded one ([seedPairing]).
 *
 * Responses use the server envelope `{"status":"ok","data":…}`. Unrouted paths answer `{}` (every DTO
 * field is optional). Feature tests add routes with [on] and fixture files with [Fixtures].
 */
class CompanionTestServer(
    /** A fixed port (the upgrade check pairs a 0.10.2 install with a known URL); 0 picks a free one. */
    private val port: Int = 0,
    /** Keep a pairing already stored on the device instead of starting unpaired (upgrade check). */
    private val keepPairing: Boolean = false,
) : ExternalResource() {
    val token = "a".repeat(64)
    val deviceId = "test-device"
    private val server = MockWebServer()
    private val routes = ConcurrentHashMap<String, (RecordedRequest) -> MockResponse>()
    private val live = AtomicReference<WebSocket?>()
    private var originalFactory: HttpClientFactory = AppGraph.networkFactory

    /** Every request the app made, in order (method, path without `/companion/v1`, body). */
    val requests = CopyOnWriteArrayList<Recorded>()
    data class Recorded(val method: String, val path: String, val query: String?, val body: String)

    /** `/me` answer (fixture JSON). */
    @Volatile var me: String = Fixtures.read("shell/me-operator.json")
    /** While true, `/me` blocks (cold-start tests). */
    val holdMe = AtomicBoolean(false)
    /**
     * While false, the server is unreachable: every connection is dropped before an answer (a 503 would read
     * as "companion service turned off", which is a different banner).
     */
    val available = AtomicBoolean(true)

    /** The server origin (`https://localhost:<port>`), resolved once off the main thread. */
    lateinit var url: String
        private set
    val app: OrchestratorApp get() = OrchestratorApp.from(InstrumentationRegistry.getInstrumentation().targetContext)
    val graph: AppGraph get() = app.graph

    override fun before() {
        val cert = HeldCertificate.Builder().commonName("localhost").addSubjectAlternativeName("localhost").build()
        server.useHttps(HandshakeCertificates.Builder().heldCertificate(cert).build().sslSocketFactory(), false)
        val trust = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
        originalFactory = AppGraph.networkFactory
        AppGraph.networkFactory = HttpClientFactory { HttpClientFactory.Default.create().newBuilder().sslSocketFactory(trust.sslSocketFactory(), trust.trustManager).build() }
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = handle(request)
        }
        server.start(port)
        url = server.url("/").toString().trimEnd('/')
        if (keepPairing) InstrumentationRegistry.getInstrumentation().runOnMainSync { app.replaceGraph() } else unpaired()
    }

    override fun after() {
        live.getAndSet(null)?.close(1001, "Test finished")
        holdMe.set(false)
        liveBlocked.set(false)
        runCatching { graph.connectionStore.clear() }
        AppGraph.networkFactory = originalFactory
        InstrumentationRegistry.getInstrumentation().runOnMainSync { app.replaceGraph() }
        server.shutdown()
    }

    /** A fresh graph with no pairing (pairing tests). */
    fun unpaired() {
        InstrumentationRegistry.getInstrumentation().runOnMainSync {
            app.graph.connectionStore.clear()
            app.replaceGraph()
        }
    }

    /** Stores a pairing with this server and restores it, as an installed, paired app would start. */
    fun seedPairing(firebase: JsonObject? = null) {
        InstrumentationRegistry.getInstrumentation().runOnMainSync {
            app.graph.connectionStore.clear()
            val graph = app.replaceGraph()
            graph.connectionStore.save(Connection(url, token, deviceId, firebase))
            graph.restore()
        }
    }

    /** A one-time pairing code for this server, as the console shows it. */
    fun pairingCode(pairingToken: String = "b".repeat(64)) = """{"version":1,"server":"$url","token":"$pairingToken"}"""

    /** Answers [method] [path] (without `/companion/v1`) with the envelope around [body]'s result. */
    fun on(method: String, path: String, body: (RecordedRequest) -> String) {
        routes["$method $path"] = { request -> ok(body(request)) }
    }

    /** Answers [method] [path] with a raw response (errors, delays). */
    fun respond(method: String, path: String, response: (RecordedRequest) -> MockResponse) {
        routes["$method $path"] = response
    }

    /** A live `changed` frame (S1 hints optional). */
    fun changed(scope: String, sessions: List<String>? = null, chats: List<String>? = null) {
        fun ids(name: String, ids: List<String>?) = ids?.joinToString(",", prefix = ""","$name":[""", postfix = "]") { "\"$it\"" }.orEmpty()
        val hint = ids("sessions", sessions) + ids("chats", chats)
        Assert.assertTrue("live socket is open", live.get()?.send("""{"type":"changed","scopes":["$scope"]$hint}""") == true)
    }

    fun liveOpen(): Boolean = live.get() != null

    /** While set, the live socket cannot (re)connect; every other route keeps answering. */
    val liveBlocked = AtomicBoolean(false)

    /** Closes the live socket from the server side (with [liveBlocked] set, the app cannot reconnect). */
    fun dropLive() { live.getAndSet(null)?.close(1001, "Test offline") }

    /** Delivers an FCM data payload the way FirebaseService does. */
    fun push(data: Map<String, String>) = PushHandler.handle(InstrumentationRegistry.getInstrumentation().targetContext, data)

    fun requests(method: String, path: String): List<Recorded> = requests.filter { it.method == method && it.path == path }

    private fun handle(request: RecordedRequest): MockResponse {
        val path = request.requestUrl?.encodedPath.orEmpty().removePrefix("/companion/v1")
        val body = request.body.readUtf8()
        requests += Recorded(request.method.orEmpty(), path, request.requestUrl?.query, body)
        if (!available.get()) return MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AT_START)
        val route = routes["${request.method} $path"]
        if (path == "/pair" && request.method == "POST" && route == null) return ok(Fixtures.read("shell/pair.json"))
        if (route != null && path == "/pair") return route(request)
        if (request.getHeader("Authorization") != "Bearer $token") return error(401, "unauthorized")
        if (path == "/ws" && liveBlocked.get()) return error(503, "unavailable")
        if (path == "/ws") return MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) { live.set(webSocket); webSocket.send("""{"type":"hello","resync":true}""") }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(code, null) }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) { live.compareAndSet(webSocket, null) }
        })
        if (route != null) return route(request)
        if (path == "/me" && request.method == "GET") {
            while (holdMe.get()) Thread.sleep(20)
            return ok(me)
        }
        return ok("{}")
    }

    companion object {
        fun ok(data: String): MockResponse = MockResponse().setHeader("Content-Type", "application/json").setBody("""{"status":"ok","data":$data}""")
        fun error(status: Int, code: String, message: String = code): MockResponse = MockResponse().setResponseCode(status)
            .setHeader("Content-Type", "application/json").setBody("""{"status":"error","code":"$code","message":"$message"}""")
    }
}

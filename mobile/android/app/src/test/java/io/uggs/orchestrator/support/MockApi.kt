package io.uggs.orchestrator.support

import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.store.AesGcmCipher
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import javax.crypto.spec.SecretKeySpec

/**
 * A MockWebServer that answers by route: `on("GET /me", ...)` queues answers per method and path (the
 * path below `/companion/v1`, query included). The last queued answer repeats; unknown routes are 404.
 */
class MockApi : AutoCloseable {
    val server = MockWebServer()
    private val routes = linkedMapOf<String, ArrayDeque<MockResponse>>()
    val requests = CopyOnWriteArrayList<RecordedRequest>()

    init {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests += request
                val path = request.path.orEmpty().removePrefix("/companion/v1")
                val key = "${request.method} $path"
                synchronized(routes) {
                    val queue = routes[key] ?: routes["${request.method} ${path.substringBefore('?')}"] ?: return MockResponse().setResponseCode(404).setBody("""{"status":"error","code":"not_found"}""")
                    return if (queue.size > 1) queue.removeFirst() else queue.first()
                }
            }
        }
        server.start()
    }

    val url: String get() = server.url("/").toString().trimEnd('/')
    val http: OkHttpClient = OkHttpClient.Builder().readTimeout(5, TimeUnit.SECONDS).build()
    fun client(token: String = "token") = ApiClient(url, token, http)

    fun on(route: String, vararg responses: MockResponse): MockApi {
        synchronized(routes) { routes[route] = ArrayDeque(responses.toList()) }
        return this
    }

    fun on(route: String, status: Int, body: String): MockApi = on(route, json(status, body))

    /** Requests to [route] ("POST /agents") received so far. */
    fun calls(route: String): List<RecordedRequest> = requests.filter { "${it.method} ${it.path.orEmpty().removePrefix("/companion/v1")}" == route ||
        "${it.method} ${it.path.orEmpty().removePrefix("/companion/v1").substringBefore('?')}" == route }

    override fun close() { server.shutdown() }

    companion object {
        fun json(status: Int, body: String): MockResponse = MockResponse().setResponseCode(status).setHeader("Content-Type", "application/json").setBody(body)
        fun ok(data: String): MockResponse = json(200, """{"status":"ok","data":$data}""")
        fun error(status: Int, code: String): MockResponse = json(status, """{"status":"error","message":"$code","code":"$code"}""")
    }
}

/** A JVM AES-GCM cipher with a fixed key (the Keystore is not available in unit tests). */
fun testCipher(seed: Byte = 7): AesGcmCipher = AesGcmCipher { SecretKeySpec(ByteArray(32) { seed }, "AES") }

package io.uggs.orchestrator.data.rooms

import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.store.AesGcmCipher
import io.uggs.orchestrator.core.store.BlobWriter
import io.uggs.orchestrator.core.store.Connection
import io.uggs.orchestrator.core.store.EncryptedFileStore
import io.uggs.orchestrator.core.store.SessionFiles
import io.uggs.orchestrator.core.time.FakeClock
import io.uggs.orchestrator.data.outbox.ChatOutbox
import io.uggs.orchestrator.data.outbox.OutboxRepository
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.Assert.assertTrue
import java.io.Closeable
import java.io.File
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import javax.crypto.KeyGenerator

/** One AES key per test JVM: the files the tests write are real `EncryptedFileStore` files. */
private val testKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
internal val TestCipher = AesGcmCipher { testKey }

internal val testConnection = Connection("https://fleet.example", "private-token", "phone")
internal val testOwner: String get() = testConnection.owner

/** A conflated encrypted blob writer whose drain runs in [scope]. */
internal fun blobWriter(scope: CoroutineScope, file: File, maxBytes: Int): BlobWriter =
    BlobWriter(EncryptedFileStore(file, TestCipher, maxBytes)).also { writer -> scope.launch { writer.drain() } }

internal fun me(vararg capabilities: String = arrayOf(Capability.MESSAGING_READ, Capability.MESSAGING_CONTENT, Capability.MESSAGING_MANAGE),
                delta: Boolean = false, notifications: Boolean = false, live: Boolean = false, actor: String? = null, sendTiming: Boolean = false, owner: Boolean = false) =
    Me(capabilities = capabilities.toList(), roomDeltaProtocol = if (delta) 1 else 0, roomNotificationsProtocol = if (notifications) 1 else 0,
        roomsLiveProtocol = if (live) 1 else 0, actor = actor, roomSendTimingProtocol = if (sendTiming) 1 else null, owner = owner)

internal suspend fun until(message: String, condition: () -> Boolean) {
    withTimeout(5_000) { while (!condition()) delay(10) }
    assertTrue(message, condition())
}

internal fun ok(body: String) = MockResponse().setBody(body)
internal fun status(code: Int, body: String = "{}") = MockResponse().setResponseCode(code).setBody(body)

/** A scripted companion server plus the stores a [RoomsRepository] needs, all real. */
internal class RoomsHarness : Closeable {
    val server = MockWebServer()
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    val clock = FakeClock()
    val dir: File = Files.createTempDirectory("rooms-test").toFile()
    /** Method, path (with query, without `/companion/v1`) and body of every request. */
    val requests = CopyOnWriteArrayList<Triple<String, String, String>>()
    /** Path and `Idempotency-Key` of every request. */
    val keys = CopyOnWriteArrayList<Pair<String, String?>>()
    @Volatile var handler: (method: String, path: String, body: JsonObject) -> MockResponse = { _, _, _ -> MockResponse().setBody("{}") }
    @Volatile var http: OkHttpClient = OkHttpClient()

    init {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val body = request.body.readUtf8()
                val path = request.path!!.removePrefix("/companion/v1")
                requests.add(Triple(request.method!!, path, body))
                keys.add(path to request.getHeader("Idempotency-Key"))
                val json = runCatching { AppJson.parseToJsonElement(body.ifBlank { "{}" }) as JsonObject }.getOrDefault(JsonObject(emptyMap()))
                return handler(request.method!!, path, json)
            }
        }
        server.start()
    }

    fun client() = ApiClient(server.url("/").toString().trimEnd('/'), "test", http)
    val roomWriter = blobWriter(scope, File(dir, SessionFiles.ROOMS), SessionFiles.ROOMS_MAX_BYTES)
    var outboxWriter = blobWriter(scope, File(dir, SessionFiles.OUTBOX), SessionFiles.OUTBOX_MAX_BYTES)
    var outbox = OutboxRepository(ChatOutbox(testOwner), outboxWriter, ::client, clock)

    /** [me] null: a repository that has not seen `/me` yet. */
    fun repository(me: Me? = me(), api: () -> ApiClient? = ::client, cacheWriter: BlobWriter = roomWriter): RoomsRepository =
        RoomsRepository(scope, api, outbox, cacheWriter, clock, testOwner).apply { me?.let(::applyMe) }

    /** A writer of a new process over the same room cache file (it has written nothing yet). */
    fun freshRoomWriter(): BlobWriter = blobWriter(scope, File(dir, SessionFiles.ROOMS), SessionFiles.ROOMS_MAX_BYTES)

    /** A new process: a fresh outbox over the same file. */
    /** A process restart: what the old outbox wrote reaches the file first (a real stop drains its writer too). */
    fun restartOutbox(): OutboxRepository {
        runBlocking { outbox.flush() }
        outboxWriter = blobWriter(scope, File(dir, SessionFiles.OUTBOX), SessionFiles.OUTBOX_MAX_BYTES)
        outbox = OutboxRepository(ChatOutbox(testOwner), outboxWriter, ::client, clock)
        runBlocking { outbox.restore(testOwner) }
        return outbox
    }

    /** The room cache as it is on disk now. */
    fun savedCache(): RoomHistoryCache = runBlocking { roomWriter.flush(); RoomHistoryCache(testOwner, roomWriter.read()) }
    /** The outbox file as a new process would read it. */
    fun outboxOnDisk(): String? = EncryptedFileStore(File(dir, SessionFiles.OUTBOX), TestCipher, SessionFiles.OUTBOX_MAX_BYTES).read()
    fun savedCacheText(): String? = runBlocking { roomWriter.flush(); roomWriter.read() }

    /** Writes [cache] to the room cache file, as an earlier process left it. */
    fun seedCache(cache: RoomHistoryCache) = runBlocking { roomWriter.persist(cache.json()); roomWriter.flush() }

    fun reads(): List<JsonObject> = requests.filter { it.second == "/rooms/read" }.map { AppJson.parseToJsonElement(it.third) as JsonObject }
    fun paths(): List<String> = requests.map { it.second }

    override fun close() { scope.cancel(); server.close(); dir.deleteRecursively() }
}

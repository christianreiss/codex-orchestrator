package io.uggs.orchestrator.data.outbox

import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.store.BlobWriter
import io.uggs.orchestrator.core.store.EncryptedFileStore
import io.uggs.orchestrator.core.store.SessionFiles
import io.uggs.orchestrator.core.store.TestCiphers
import io.uggs.orchestrator.core.time.FakeClock
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockWebServer
import java.io.File
import java.util.concurrent.TimeUnit

/** An [OutboxRepository] over a real sealed file and a MockWebServer; close it after the test. */
internal class OutboxHarness(val owner: String = "owner-1", start: Boolean = true) : AutoCloseable {
    val server = MockWebServer().apply { if (start) start() }
    val dir = TestCiphers.tempDir("outbox")
    val key = TestCiphers.newKey()
    val file = File(dir, SessionFiles.OUTBOX)
    val store = EncryptedFileStore(file, TestCiphers.cipher(key), SessionFiles.OUTBOX_MAX_BYTES)
    val writer = BlobWriter(store)
    val clock = FakeClock()
    var session: ApiClient? = ApiClient(server.url("/").toString(), "device-token", OkHttpClient.Builder().readTimeout(5, TimeUnit.SECONDS).build())
    var scheduled = 0
    val outbox = ChatOutbox()
    val repository = OutboxRepository(outbox, writer, { session }, clock) { scheduled++ }
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO).apply { launch { writer.drain() } }

    fun send(id: String, conversation: String = "agent", text: String = "hi") = OutboxRepository.entry(
        id, conversation, "/agents/$conversation/messages", buildJsonObject { put("client_message_id", id); put("content", text) },
        kotlinx.serialization.json.JsonObject.serializer(), OutboxOps.SEND, "2026-11-29T10:00:00Z")

    fun request() = requireNotNull(server.takeRequest(2, TimeUnit.SECONDS)) { "no request arrived" }

    override fun close() {
        writer.close(); scope.cancel(); server.close(); dir.deleteRecursively()
    }
}

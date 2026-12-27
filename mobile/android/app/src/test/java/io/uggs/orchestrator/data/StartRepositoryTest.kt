package io.uggs.orchestrator.data

import io.uggs.orchestrator.core.model.Host
import io.uggs.orchestrator.core.model.parseObject
import io.uggs.orchestrator.core.store.ConnectionStore
import io.uggs.orchestrator.core.store.EncryptedFileStore
import io.uggs.orchestrator.core.store.MemoryStore
import io.uggs.orchestrator.core.time.FakeClock
import io.uggs.orchestrator.support.MockApi
import io.uggs.orchestrator.support.MockApi.Companion.error
import io.uggs.orchestrator.support.MockApi.Companion.ok
import io.uggs.orchestrator.support.testCipher
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class StartRepositoryTest {
    @get:Rule val tmp = TemporaryFolder()
    private val api = MockApi()
    @After fun close() = api.close()

    private val host = Host(id = 3, fqdn = "build-02.example.org", engines = listOf("claude"))
    private fun file() = EncryptedFileStore(tmp.root.resolve(StartRepository.FILE), testCipher(), StartRepository.MAX_BYTES)
    private fun repo(owner: String = "owner") = StartRepository(api.client(), file(), owner, FakeClock())

    @Test fun aSuccessfulStartIsForgottenAndSendsItsIdTwice() = runBlocking {
        api.on("POST /daemon-sessions", json202("""{"operation_id":"op","session_id":"s1"}"""))
        val repo = repo()
        val result = repo.start(host, "claude", "Fix it", "Contact", "", plan = false)
        assertEquals("s1", (result as StartResult.Started).response.sessionId)
        assertTrue(repo.pendingStarts.value.isEmpty())
        val request = api.requests.single()
        val body = parseObject(request.body.readUtf8())!!
        assertEquals(request.getHeader("Idempotency-Key"), body["client_message_id"]!!.toString().trim('"'))
        assertFalse(body.containsKey("cwd"))
        assertFalse(body.containsKey("permission_mode"))
    }

    @Test fun aDefinitive4xxClearsThePendingStart() = runBlocking {
        api.on("POST /daemon-sessions", error(409, "daemon_busy"))
        val repo = repo()
        val result = repo.start(host, "claude", "t", "T", "", plan = false)
        assertEquals("daemon_busy", (result as StartResult.Rejected).error.errorCode)
        assertTrue(repo.pendingStarts.value.isEmpty())
    }

    @Test fun aServerErrorOrRateLimitLeavesAnUnknownOutcome() = runBlocking {
        api.on("POST /daemon-sessions", error(502, "bad_gateway"), error(429, "rate_limited"))
        val repo = repo()
        assertTrue(repo.start(host, "claude", "t", "T", "", plan = true) is StartResult.Unknown)
        val pending = repo.pendingStarts.value.single()
        assertFalse(pending.sending)
        assertEquals("plan", pending.request.permissionMode)
        assertEquals("build-02", repo.unknownStarts.single().hostName)
        assertTrue(repo.checkAgain(pending.clientMessageId) is StartResult.Unknown)
    }

    @Test fun checkAgainResendsTheSameIdAndBody() = runBlocking {
        api.on("POST /daemon-sessions", error(503, "unavailable"), json202("""{"operation_id":"op","session_id":"s1"}"""))
        val repo = repo()
        repo.start(host, "claude", "t", "T", "/srv", plan = false)
        val id = repo.pendingStarts.value.single().clientMessageId
        assertTrue(repo.checkAgain(id) is StartResult.Started)
        val (first, second) = api.requests
        assertEquals(first.getHeader("Idempotency-Key"), second.getHeader("Idempotency-Key"))
        assertEquals(first.body.readUtf8(), second.body.readUtf8())
        assertTrue(repo.pendingStarts.value.isEmpty())
        assertNull(repo.checkAgain(id))
    }

    @Test fun pendingStartsSurviveARestartAsUnknownAndOnlyForTheirOwner() = runBlocking {
        api.on("POST /daemon-sessions", error(500, "internal"))
        repo().start(host, "claude", "t", "T", "", plan = false)
        assertEquals(1, repo().pendingStarts.value.size)
        assertFalse(repo().pendingStarts.value.single().sending)
        assertTrue(repo("another-pairing").pendingStarts.value.isEmpty())
    }

    @Test fun theDraftGoesWithTheStartThatCarriesIt() = runBlocking {
        api.on("POST /daemon-sessions", error(409, "daemon_busy"), json202("""{"operation_id":"op","session_id":"s1"}"""), error(502, "bad_gateway"))
        val repo = repo()
        repo.draft = "Fix it "
        repo.start(host, "claude", "Fix it", "T", "", plan = false)
        assertEquals("a refused start keeps the words", "Fix it ", repo.draft)
        repo.start(host, "claude", "Fix it", "T", "", plan = false)
        assertEquals("", repo.draft)
        repo.draft = "The next one"
        repo.start(host, "claude", "Fix it", "T", "", plan = false)
        assertEquals("what was typed meanwhile stays", "The next one", repo.draft)
    }

    @Test fun discardForgetsIt() = runBlocking {
        api.on("POST /daemon-sessions", error(500, "internal"))
        val repo = repo()
        repo.start(host, "claude", "t", "T", "", plan = false)
        repo.discard(repo.pendingStarts.value.single().clientMessageId)
        assertTrue(repo.pendingStarts.value.isEmpty())
        assertFalse(tmp.root.resolve(StartRepository.FILE).exists())
    }

    @Test fun theLegacyPendingStartMovesOverOnce() = runBlocking {
        val prefs = MemoryStore()
        val store = ConnectionStore(prefs, testCipher())
        // The 0.x store sealed `{device_id, body}` with the same cipher under `pending_start`.
        val legacy = """{"device_id":"d1","body":{"host_id":3,"engine":"codex","task":"t","title":"T","client_message_id":"old-1"}}"""
        prefs.edit { putString(ConnectionStore.PENDING_START_KEY, java.util.Base64.getEncoder().encodeToString(testCipher().seal(legacy.toByteArray()))) }
        val repo = repo()
        repo.migrateLegacy(store.loadLegacyPendingStart("d1"), store::clearLegacyPendingStart)
        assertEquals("old-1", repo.pendingStarts.value.single().clientMessageId)
        assertNull(prefs.getString(ConnectionStore.PENDING_START_KEY))
        repo.migrateLegacy(store.loadLegacyPendingStart("d1"), store::clearLegacyPendingStart)
        assertEquals(1, repo.pendingStarts.value.size)
    }

    @Test fun stopAndPlanApprovalCarryTheirIds() = runBlocking {
        api.on("POST /daemon-sessions/s1/stop", ok("""{"session_id":"s1","status":"stopping"}"""))
        api.on("POST /daemon-sessions/s1/permission-mode", ok("""{"session_id":"s1","permission_mode":"default","changed":true}"""))
        val repo = repo()
        repo.stop("s1", "stop-1")
        repo.approvePlan("s1", "plan-1", "p9")
        assertEquals("stop-1", api.requests[0].getHeader("Idempotency-Key"))
        assertEquals("plan-1", api.requests[1].getHeader("Idempotency-Key"))
        assertEquals("""{"mode":"default","client_message_id":"plan-1","prompt_id":"p9"}""", api.requests[1].body.readUtf8())
    }

    private fun json202(data: String) = MockApi.json(202, """{"status":"ok","data":$data}""")
}

package io.uggs.orchestrator.data

import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.support.MockApi
import io.uggs.orchestrator.support.MockApi.Companion.error
import io.uggs.orchestrator.support.MockApi.Companion.ok
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AgentsRepositoryTest {
    private val api = MockApi()
    @After fun close() = api.close()

    private val full = listOf("agent_portal.read", "agent_portal.reveal_transcript")

    private class FakeReads(var cursors: Map<String, Long> = mapOf("s1" to 4), var consistentAfter: Int = 0) : ReadCursorSync {
        var revision = 0L
        var observed = 0
        var pendingOnlySeen = mutableListOf<Boolean>()
        override fun revision() = revision
        override fun readCursors(pendingOnly: Boolean): Map<String, Long> { pendingOnlySeen += pendingOnly; return cursors }
        override fun observe(agents: List<AgentSession>, expectedRevision: Long, processed: Map<String, Long>?): Boolean = ++observed > consistentAfter
        override fun hasPendingReads() = false
    }

    private fun repo(me: Me?, reads: ReadCursorSync = ReadCursorSync.None) = AgentsRepository(api.client(), { me }, reads, { 5L })

    @Test fun postsTheReadCursorsAndDecodesTheConnectionShape() = runBlocking {
        api.on("POST /agents", ok("""{"agents":[{"id":"s1","presence":"listening","presence_source":"connection","liveness":"live","relay_ready":true,
            "activity":{"state":"idle","expires_at":null},"needs_operator":null,"future_field":{"x":1}}],"generated_at":"2026-11-29T10:00:00Z"}"""))
        val reads = FakeReads()
        val repo = repo(Me(capabilities = full, companionApi = 2, readSyncProtocol = 1), reads)
        repo.refresh(RefreshReason.Start)
        val agent = repo.agent("s1")!!
        assertEquals("connection", agent.presenceSource)
        assertEquals("""{"read_cursors":{"s1":4},"sync_reads":true}""", api.calls("POST /agents").single().body.readUtf8())
        assertEquals(listOf(true), reads.pendingOnlySeen)
        assertEquals(5L, repo.snapshot.value.loadedAt)
    }

    @Test fun withoutReadSyncTheFullMarkersAreSentAndNoSyncFlag() = runBlocking {
        api.on("POST /agents", ok("""{"agents":[]}"""))
        val reads = FakeReads()
        repo(Me(capabilities = full, companionApi = 2), reads).refresh(RefreshReason.Start)
        assertEquals("""{"read_cursors":{"s1":4}}""", api.calls("POST /agents").single().body.readUtf8())
        assertEquals(listOf(false), reads.pendingOnlySeen)
    }

    @Test fun withoutPortalReadNothingIsRequested() = runBlocking {
        val repo = repo(Me(capabilities = listOf("admin.read"), companionApi = 2))
        repo.refresh(RefreshReason.Start)
        assertTrue(repo.agents.isEmpty())
        assertTrue(api.requests.isEmpty())
    }

    @Test fun aDisabledPortalEmptiesTheListAndSaysSo() = runBlocking {
        api.on("POST /agents", error(503, "agent_portal_disabled"))
        val repo = repo(Me(capabilities = full, companionApi = 2))
        repo.refresh(RefreshReason.Start)
        assertTrue(repo.portalDisabled.value)
        assertTrue(repo.agents.isEmpty())
        assertEquals(null, repo.snapshot.value.error)
    }

    @Test fun aLostPermissionEmptiesTheListInsteadOfKeepingPrivateData() = runBlocking {
        api.on("POST /agents", ok("""{"agents":[{"id":"s1"}]}"""), error(403, "forbidden"))
        val repo = repo(Me(capabilities = full, companionApi = 2))
        repo.refresh(RefreshReason.Start)
        repo.refresh(RefreshReason.Live)
        assertTrue(repo.agents.isEmpty())
    }

    @Test fun aServerErrorKeepsTheLastListVisible() = runBlocking {
        api.on("POST /agents", ok("""{"agents":[{"id":"s1"}]}"""), error(500, "internal"))
        val repo = repo(Me(capabilities = full, companionApi = 2))
        repo.refresh(RefreshReason.Start)
        repo.refresh(RefreshReason.Live)
        assertEquals("s1", repo.agents.single().id)
        assertNotNull(repo.snapshot.value.error)
    }

    @Test fun movingReadsRereadTheSnapshotBounded() = runBlocking {
        api.on("POST /agents", ok("""{"agents":[]}"""))
        val reads = FakeReads(consistentAfter = 1)
        repo(Me(capabilities = full, companionApi = 2), reads).refresh(RefreshReason.Start)
        assertEquals(2, api.calls("POST /agents").size)
        val endless = FakeReads(consistentAfter = 99)
        api.requests.clear()
        repo(Me(capabilities = full, companionApi = 2), endless).refresh(RefreshReason.Start)
        assertEquals(AgentsRepository.MAX_READ_ROUNDS, api.calls("POST /agents").size)
    }

    @Test fun withoutTranscriptPermissionTheLedgerIsNotTouched() = runBlocking {
        api.on("POST /agents", ok("""{"agents":[]}"""))
        val reads = FakeReads()
        repo(Me(capabilities = listOf("agent_portal.read"), companionApi = 2), reads).refresh(RefreshReason.Start)
        assertEquals(0, reads.observed)
    }

    @Test fun followUsesPutWithTheFollowedFlag() = runBlocking {
        api.on("PUT /agents/s%201/follow", ok("""{"followed":true}"""))
        val result = repo(Me(capabilities = full, companionApi = 2)).follow("s 1", true)
        assertTrue((result as ApiResult.Ok).value.followed)
        assertEquals("""{"followed":true}""", api.requests.single().body.readUtf8())
    }

    @Test fun resolveNoticeReusesTheClientEventIdAsIdempotencyKey() = runBlocking {
        api.on("POST /agents/s1/notices/resolve", ok("{}"))
        repo(Me(capabilities = full, companionApi = 2)).resolveNotice("s1", "n1", "evt-1")
        val request = api.requests.single()
        assertEquals("evt-1", request.getHeader("Idempotency-Key"))
        assertEquals("""{"notice_id":"n1","client_event_id":"evt-1"}""", request.body.readUtf8())
    }

    @Test fun noMeYetIsAFailureNotAnEmptyList() = runBlocking {
        val repo = repo(null)
        repo.refresh(RefreshReason.Start)
        assertNotNull(repo.snapshot.value.error)
        assertFalse(repo.portalDisabled.value)
    }
}

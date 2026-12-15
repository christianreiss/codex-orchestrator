package io.uggs.orchestrator.data

import io.uggs.orchestrator.core.model.HostStatusCode
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.errorOrNull
import io.uggs.orchestrator.support.MockApi
import io.uggs.orchestrator.support.MockApi.Companion.error
import io.uggs.orchestrator.support.MockApi.Companion.ok
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Approvals, hosts, accounts and search: capability gates, shapes and local updates. */
class ReadRepositoriesTest {
    private val api = MockApi()
    @After fun close() = api.close()

    private val admin = Me(capabilities = listOf("admin.read", "auth.read_metadata", "hosts.activate_insecure", "agent_messaging.reveal_content"),
        companionApi = 2, searchProtocol = 1)

    private val approvals = """{"requests":[{"id":7,"host_id":3,"fqdn":"build-02.example.org","live":true,"expires_at":"2026-11-29T12:00:00Z","engine":"claude"},
        {"id":8,"host_id":4,"live":true}],"active_windows":[{"host_id":3,"enabled_until":"2026-11-29T12:00:00Z"}],
        "fleet_window":{"open":false,"until":null},"default_duration_minutes":480,"generated_at":"2026-11-29T10:00:00Z"}"""

    @Test fun approvalsDecodeTheS8FieldsAndADecisionRemovesTheRequestAtOnce() = runBlocking {
        api.on("GET /approvals", ok(approvals))
        api.on("POST /approvals/7/approve", ok("""{"request_id":7,"decision":"approve"}"""))
        val repo = ApprovalsRepository(api.client(), { admin }, { 1L })
        repo.refresh(RefreshReason.Start)
        assertEquals("claude", repo.snapshot.value.data!!.requests.first().engine)
        api.on("GET /approvals", ok(approvals.replace("""{"id":7,""", """{"id":9,""")))
        repo.approve(7, 60, "key-1")
        val approve = api.calls("POST /approvals/7/approve").single()
        assertEquals("key-1", approve.getHeader("Idempotency-Key"))
        assertEquals("""{"duration_minutes":60}""", approve.body.readUtf8())
        assertTrue(repo.snapshot.value.data!!.requests.none { it.id == 7L })
    }

    @Test fun anAlreadyDecidedRequestIsDroppedToo() = runBlocking {
        api.on("GET /approvals", ok(approvals))
        api.on("POST /approvals/8/deny", error(409, "conflict"))
        val repo = ApprovalsRepository(api.client(), { admin }, { 1L })
        repo.refresh(RefreshReason.Start)
        api.on("GET /approvals", error(500, "x"))
        repo.deny(8, "k")
        assertTrue(repo.snapshot.value.data!!.requests.none { it.id == 8L })
    }

    /** The server does not replay a decision: the operator's retry after a lost answer meets 409. */
    @Test fun aRetriedAllowWhoseFirstAnswerWasLostIsReportedAsDecided() = runBlocking {
        api.on("GET /approvals", ok(approvals))
        api.on("POST /approvals/7/approve", MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
        val repo = ApprovalsRepository(api.client(), { admin }, { 1L })
        repo.refresh(RefreshReason.Start)
        api.on("GET /approvals", error(503, "offline"))
        assertTrue("the answer was lost", repo.approve(7, 60, "key-1") is ApiResult.Err)
        // The approval went through: request 7 is gone and host 3's window is open.
        api.on("POST /approvals/7/approve", error(409, "conflict"))
        api.on("GET /approvals", ok(approvals.replace("""{"id":7,""", """{"id":9,""")))
        val retried = repo.approve(7, 60, "key-1")
        assertTrue(retried.toString(), retried is ApiResult.Ok)
        assertEquals("2026-11-29T12:00:00Z", (retried as ApiResult.Ok).value.enabledUntil)
        assertEquals(setOf("key-1"), api.calls("POST /approvals/7/approve").map { it.getHeader("Idempotency-Key") }.toSet())
    }

    @Test fun aConflictStaysAlreadyHandledWithoutProofOfTheOwnAllow() = runBlocking {
        val noWindow = approvals.replace("""{"id":7,""", """{"id":9,""").replace("""{"host_id":3,"enabled_until":"2026-11-29T12:00:00Z"}""", "")
        api.on("GET /approvals", ok(approvals))
        api.on("POST /approvals/7/approve", error(409, "conflict"))
        api.on("POST /approvals/8/deny", error(409, "conflict"))
        val repo = ApprovalsRepository(api.client(), { admin }, { 1L })
        repo.refresh(RefreshReason.Start)
        // A first tap that meets 409 was decided elsewhere, even with the window open; so is a second tap after it.
        assertTrue(repo.approve(7, 60, "first").errorOrNull() is AppError.Conflict)
        assertTrue(repo.approve(7, 60, "first").errorOrNull() is AppError.Conflict)
        // A retry after a lost answer, but without an open window (someone denied) or a fresh list, proves nothing.
        api.on("POST /approvals/7/approve", MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
        assertTrue(repo.approve(7, 60, "lost") is ApiResult.Err)
        api.on("POST /approvals/7/approve", error(409, "conflict"))
        api.on("GET /approvals", ok(noWindow))
        assertTrue(repo.approve(7, 60, "lost").errorOrNull() is AppError.Conflict)
        api.on("GET /approvals", ok(approvals))
        repo.refresh(RefreshReason.Pull)
        api.on("POST /approvals/7/approve", MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
        assertTrue(repo.approve(7, 60, "lost-offline") is ApiResult.Err)
        api.on("POST /approvals/7/approve", error(409, "conflict"))
        api.on("GET /approvals", error(503, "offline"))
        assertTrue(repo.approve(7, 60, "lost-offline").errorOrNull() is AppError.Conflict)
        // A Deny leaves nothing on the server to prove it.
        repo.deny(8, "deny")
        assertTrue(repo.deny(8, "deny").errorOrNull() is AppError.Conflict)
    }

    @Test fun approvalsNeedTheirCapability() = runBlocking {
        val repo = ApprovalsRepository(api.client(), { Me(capabilities = listOf("admin.read"), companionApi = 2) }, { 1L })
        repo.refresh(RefreshReason.Start)
        assertTrue(repo.snapshot.value.data!!.requests.isEmpty())
        assertTrue(api.requests.isEmpty())
    }

    @Test fun closingAWindowPostsAnEmptyBody() = runBlocking {
        api.on("GET /approvals", ok(approvals))
        api.on("POST /hosts/3/insecure/disable", ok("""{"host_id":3,"enabled_until":null}"""))
        val repo = ApprovalsRepository(api.client(), { admin }, { 1L })
        repo.refresh(RefreshReason.Start)
        repo.disableWindow(3)
        assertEquals("{}", api.calls("POST /hosts/3/insecure/disable").single().body.readUtf8())
    }

    @Test fun hostsUseTheFleetViewOnlyWhenAdvertised() = runBlocking {
        api.on("GET /hosts", ok("""{"hosts":[{"host_id":3,"fqdn":"a.example.org","free_slots":1,"startable":true,"engines":["codex"]}]}"""))
        api.on("GET /hosts?view=fleet", ok("""{"generated_at":"x","fleet_window":{"open":false,"until":null},"hosts":[{"id":3,"fqdn":"a.example.org",
            "short_name":"a","status":"busy","reasons":["busy"],"engines":["codex"],"daemon":null,"access":null,"pending_requests":null,"last_seen_at":null}]}"""))
        val legacy = HostsRepository(api.client(), { admin }, { 1L })
        legacy.refresh(RefreshReason.Start)
        assertFalse(legacy.hosts.value.data!!.fleet)
        assertEquals(3L, legacy.hosts.value.data!!.snapshot.hosts.single().hostId)
        val fleet = HostsRepository(api.client(), { admin.copy(hostsFleetProtocol = 1) }, { 1L })
        fleet.refresh(RefreshReason.Start)
        val host = fleet.hosts.value.data!!.snapshot.hosts.single()
        assertEquals(HostStatusCode.Busy, host.status)
        assertNull(host.pendingRequests)
        assertNull(host.daemon)
        assertEquals(listOf("GET /hosts", "GET /hosts?view=fleet"), api.requests.map { "${it.method} ${it.path!!.removePrefix("/companion/v1")}" })
    }

    @Test fun accountsMarkA404ServerAsUnsupportedAndListSignIns() = runBlocking {
        api.on("GET /accounts", error(404, "not_found"))
        val repo = AccountsRepository(api.client(), { admin }, { 1L })
        repo.refresh(RefreshReason.Start)
        assertFalse(repo.accounts.value.data!!.supported)
        api.on("GET /accounts", ok("""{"engines":[{"engine":"claude","accounts":[{"id":4,"label":"alpha","login":{"code":"rejected","sign_in":true}},
            {"id":5,"label":"beta","login":{"code":"ok"}}]}]}"""))
        repo.refresh(RefreshReason.Live)
        val data = repo.accounts.value.data!!
        assertTrue(data.supported)
        assertEquals(listOf(io.uggs.orchestrator.domain.AccountAttention("claude", 4, "alpha")), AccountsRepository.signIns(data.snapshot))
    }

    @Test fun accountsNeedBothCapabilities() = runBlocking {
        val repo = AccountsRepository(api.client(), { Me(capabilities = listOf("admin.read"), companionApi = 2) }, { 1L })
        repo.refresh(RefreshReason.Start)
        assertTrue(api.requests.isEmpty())
        assertTrue(repo.accounts.value.data!!.snapshot.engines.isEmpty())
    }

    @Test fun searchSkipsShortQueriesAndNormalisesWhitespace() = runBlocking {
        api.on("GET /search", ok("""{"results":[{"scope":"room","conversation_key":"room:r1","event_id":"e1","snippet":"hi"}],"next_cursor":"c2","truncated":false}"""))
        val repo = SearchRepository(api.client()) { admin }
        repo.search("a")
        assertTrue(api.requests.isEmpty())
        repo.search("  hello   world ")
        assertEquals("/companion/v1/search?q=hello+world&scope=all&limit=20", api.requests.single().path)
        assertTrue(repo.results.value.hits.single().isRoom)
        assertTrue(repo.results.value.canLoadMore)
    }

    @Test fun searchPagesAppendWithoutDuplicates() = runBlocking {
        api.on("GET /search?q=hello&scope=all&limit=20", ok("""{"results":[{"conversation_key":"a","event_id":"1"}],"next_cursor":"c2"}"""))
        api.on("GET /search?q=hello&scope=all&limit=20&cursor=c2", ok("""{"results":[{"conversation_key":"a","event_id":"1"},{"conversation_key":"a","event_id":"2"}],"next_cursor":null}"""))
        val repo = SearchRepository(api.client()) { admin }
        repo.search("hello")
        repo.loadMore()
        assertEquals(listOf("1", "2"), repo.results.value.hits.map { it.eventId })
        assertFalse(repo.results.value.canLoadMore)
    }

    @Test fun aNewerSearchWinsOverALateAnswer() = runBlocking {
        api.on("GET /search?q=slow&scope=all&limit=20", ok("""{"results":[{"event_id":"old"}]}""").setBodyDelay(300, java.util.concurrent.TimeUnit.MILLISECONDS))
        api.on("GET /search?q=fast&scope=all&limit=20", ok("""{"results":[{"event_id":"new"}]}"""))
        val repo = SearchRepository(api.client()) { admin }
        val slow = async { repo.search("slow") }
        kotlinx.coroutines.delay(50)
        repo.search("fast")
        slow.await()
        assertEquals("fast", repo.results.value.query)
        assertEquals(listOf("new"), repo.results.value.hits.map { it.eventId })
    }

    @Test fun searchIsUnavailableWithoutProtocolOrCapability() = runBlocking {
        assertFalse(SearchRepository(api.client()) { admin.copy(searchProtocol = 0) }.available)
        assertFalse(SearchRepository(api.client()) { admin.copy(capabilities = listOf("admin.read")) }.available)
        assertTrue(SearchRepository(api.client()) { admin }.available)
        val repo = SearchRepository(api.client()) { admin.copy(searchProtocol = 0) }
        repo.search("hello")
        assertTrue(api.requests.isEmpty())
        assertTrue(repo.results.value.hits.isEmpty())
        assertTrue(repo.results.value.error == null && repo.results.value.query == "hello")
    }
}

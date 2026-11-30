package io.uggs.orchestrator.feature.search

import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.data.RefreshReason
import io.uggs.orchestrator.data.SearchRepository
import io.uggs.orchestrator.support.MockApi
import io.uggs.orchestrator.support.MockApi.Companion.error
import io.uggs.orchestrator.support.MockApi.Companion.json
import io.uggs.orchestrator.support.MockApi.Companion.ok
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** AN1 additions to [SearchRepository]: Recent's own room read and the 429 back-off. */
class SearchRepositoryRecentTest {
    private val api = MockApi()
    @After fun close() = api.close()

    private val operator = Me(capabilities = listOf("agent_portal.read", "agent_messaging.read", "agent_messaging.reveal_content"), companionApi = 2, searchProtocol = 1)
    private var now = 1_000_000L

    @Test fun recentReadsEveryRoomViewWithoutTouchingTheInboxDirectory() = runBlocking {
        api.on("GET /rooms", ok("""{"enabled":true,"rooms":[{"id":"r1","title":"Live"},{"id":"","title":"broken"},{"id":"r2","status":"closed"}]}"""))
        val repo = SearchRepository(api.client(), { operator }, { now })
        repo.refreshRecent(RefreshReason.Open)
        assertEquals("/companion/v1/rooms?view=all", api.requests.single().path)
        assertEquals(listOf("r1", "r2"), repo.recentRooms.value.data!!.map { it.id })
        assertEquals(now, repo.recentRooms.value.loadedAt)
    }

    @Test fun recentIsEmptyWithoutTheRightADisabledServiceOrNoRooms() = runBlocking {
        val noRight = SearchRepository(api.client(), { operator.copy(capabilities = listOf("agent_portal.read")) }, { now })
        noRight.refreshRecent(RefreshReason.Open)
        assertTrue(api.requests.isEmpty())
        assertEquals(emptyList<Any>(), noRight.recentRooms.value.data)

        api.on("GET /rooms", ok("""{"enabled":false,"rooms":[{"id":"r1"}]}"""))
        val disabled = SearchRepository(api.client(), { operator }, { now })
        disabled.refreshRecent(RefreshReason.Open)
        assertEquals(emptyList<Any>(), disabled.recentRooms.value.data)

        api.on("GET /rooms", error(404, "not_found"))
        val missing = SearchRepository(api.client(), { operator }, { now })
        missing.refreshRecent(RefreshReason.Open)
        assertEquals(emptyList<Any>(), missing.recentRooms.value.data)

        api.on("GET /rooms", error(500, "boom"))
        val failing = SearchRepository(api.client(), { operator }, { now })
        failing.refreshRecent(RefreshReason.Open)
        assertNull(failing.recentRooms.value.data)
        assertTrue(failing.recentRooms.value.error is AppError.Server)
    }

    @Test fun aRateLimitedSearchWaitsForRetryAfter() = runBlocking {
        api.on("GET /search", json(429, """{"status":"error","code":"rate_limited","message":"slow down"}""").setHeader("Retry-After", "12"))
        val repo = SearchRepository(api.client(), { operator }, { now })
        repo.search("hello")
        assertTrue(repo.results.value.error is AppError.RateLimited)
        assertEquals(now + 12_000, repo.results.value.retryAt)
        assertEquals(now + 12_000, repo.blockedUntil())
        now += 12_001
        assertNull(repo.blockedUntil())
    }
}

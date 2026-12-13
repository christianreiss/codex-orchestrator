package io.uggs.orchestrator.feature.search

import io.uggs.orchestrator.core.model.AgentsSnapshot
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.model.RoomView
import io.uggs.orchestrator.core.model.SearchHit
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.data.LoadStatus
import io.uggs.orchestrator.data.Resource
import io.uggs.orchestrator.data.SearchState
import io.uggs.orchestrator.data.rooms.RoomDirectory
import io.uggs.orchestrator.domain.Fixtures.agent
import io.uggs.orchestrator.domain.Fixtures.at
import io.uggs.orchestrator.domain.Fixtures.now
import io.uggs.orchestrator.domain.Fixtures.room
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SearchPresentationTest {
    private val all = """["agent_portal.read","agent_portal.manage","agent_portal.reveal_transcript","agent_messaging.read","agent_messaging.reveal_content"]"""
    private fun me(caps: String = all) = AppJson.decodeFromString(Me.serializer(), """{"companion_api":2,"search_protocol":1,"capabilities":$caps}""")

    private val live = agent("""{"id":"live","engine":"claude","presence":"listening","presence_source":"connection","liveness":"live",
        "launch_name":"Carolina","task_title":"Payment release","host":"edge-search","fqdn":"edge-search.example.org","cwd":"/srv/payment-mobile",
        "preview":{"summary":"Payment release reconciled.","created_at":"${at(now - 60_000)}"},"last_event_at":"${at(now - 60_000)}"}""")
    private val offline = agent("""{"id":"off","engine":"grok","presence":"offline","liveness":"offline","fqdn":"api-other.example.org",
        "cwd":"/srv/firewall-policy","preview":{"summary":"Certificate chain verified."},"last_event_at":"${at(now - 3_600_000)}"}""")
    private val ended = agent("""{"id":"end","engine":"codex","presence":"ended","liveness":"ended","last_event_at":"${at(now - 7_200_000)}"}""")
    private val sleeping = agent("""{"id":"zz","engine":"kimi","daemon_session":true,"liveness":"sleeping","last_event_at":"${at(now - 120_000)}"}""")
    private val liveRoom = room("""{"id":"r1","title":"Release crew","status":"open","members":[{"id":"m","engine":"claude","reachable":true}],"last_activity_at":"${at(now - 30_000)}"}""")
    private val quietRoom = room("""{"id":"r2","title":"Finished review","kind":"conference","status":"closed","members":[{"id":"m","engine":"claude","reachable":false}],"last_activity_at":"${at(now - 600_000)}"}""")

    private fun sources(me: Me? = me(), results: SearchState = SearchState()) = SearchSources(
        me = me,
        agents = Resource(AgentsSnapshot(listOf(live, offline, ended, sleeping)), now),
        liveRooms = Resource(RoomDirectory(RoomView.Live, listOf(liveRoom)), now),
        recentRooms = Resource(listOf(liveRoom, quietRoom), now),
        results = results,
        now = now,
    )

    @Test fun recentListsOfflineEndedSleepingChatsAndQuietRoomsNewestFirst() {
        val ui = buildSearchUi(sources(), "", available = true)
        assertEquals(listOf("zz", "room:r2", "off", "end"), ui.recent.map { it.key })
        assertTrue(ui.showsRecent)
        assertTrue(ui.matches.isEmpty())
        assertFalse(ui.recentLoading)
    }

    @Test fun recentLeavesRoomsOutWithoutTheRoomRight() {
        val ui = buildSearchUi(sources(me("""["agent_portal.read"]""")), "", available = false)
        assertEquals(listOf("zz", "off", "end"), ui.recent.map { it.key })
        val matches = buildSearchUi(sources(me("""["agent_portal.read"]""")), "release", available = false).matches
        assertEquals(listOf("live"), matches.map { it.key })
    }

    @Test fun localSearchMatchesProjectFullHostAndSummaryCaseInsensitively() {
        fun keys(q: String) = buildSearchUi(sources(), normalizeQuery(q), available = true).matches.map { it.key }
        assertEquals(listOf("live"), keys("  PAYMENT-MOBILE  "))
        assertEquals(listOf("off"), keys("API-OTHER.EXAMPLE.ORG"))
        assertEquals(listOf("live"), keys("release RECONCILED"))
        assertEquals(listOf("live", "room:r1"), keys("release").sorted())
        assertEquals(listOf("room:r2"), keys("finished conference"))
        assertTrue(keys("no such conversation").isEmpty())
    }

    @Test fun activeMatchesComeBeforeHistory() {
        val ui = buildSearchUi(sources(), "release", available = true)
        val keys = ui.matches.map { it.key }
        assertEquals(setOf("live", "room:r1"), keys.toSet())
        val history = buildSearchUi(sources(), "srv", available = true).matches.map { it.key }
        assertEquals(listOf("live", "off"), history)
    }

    @Test fun messagesStateFollowsTheRepositoryForTheCurrentQueryOnly() {
        assertEquals(MessagesState.Unavailable, messagesState("release", SearchState(), available = false, now = now))
        assertEquals(MessagesState.TooShort, messagesState("r", SearchState(), available = true, now = now))
        assertEquals(MessagesState.Searching, messagesState("release", SearchState("relea", listOf(SearchHit(eventId = "1"))), true, now))
        assertEquals(MessagesState.Searching, messagesState("release", SearchState("release", loading = true), true, now))
        val limited = SearchState("release", error = AppError.RateLimited(30), retryAt = now + 30_000)
        assertEquals(MessagesState.RateLimited(now + 30_000), messagesState("release", limited, true, now))
        assertEquals("a newer query waits out the limit", MessagesState.RateLimited(now + 30_000), messagesState("release x", limited, true, now))
        assertTrue("a limit that has passed without a new answer offers a retry", messagesState("release", limited, true, now + 31_000) is MessagesState.Failed)
        assertEquals(MessagesState.Failed(AppError.Offline), messagesState("release", SearchState("release", error = AppError.Offline), true, now))
        val hits = SearchState("release", listOf(SearchHit(eventId = "1")))
        assertEquals(MessagesState.Hits(hits), messagesState("release", hits, true, now))
    }

    @Test fun hitsOpenRoomsByRoomKeyAndDirectChatsBySessionId() {
        assertEquals("room:r1", hitKey("room", "room:r1", "r1"))
        assertEquals("room:r1", hitKey("room", null, "r1"))
        assertEquals("sess-1", hitKey("direct", "agent:conv-9", "sess-1"))
        assertEquals("conv-9", hitKey("direct", "agent:conv-9", null))
        assertEquals(null, hitKey("direct", null, null))
        val ui = buildSearchUi(sources(results = SearchState("release", listOf(SearchHit(scope = "direct", conversationKey = "agent:x", conversationId = "off")))), "release", true)
        assertEquals(setOf("off"), ui.targets.keys)
    }

    @Test fun recentShowsLoadingUntilBothReadsAnsweredAndErrorsAfter() {
        val waiting = sources().copy(recentRooms = Resource())
        assertTrue(buildSearchUi(waiting, "", true).recentLoading)
        val failed = sources().copy(recentRooms = Resource(status = LoadStatus.Failed(AppError.Offline)))
        val ui = buildSearchUi(failed, "", true)
        assertFalse(ui.recentLoading)
        assertEquals(AppError.Offline, ui.recentError)
        assertEquals("agents still show", listOf("zz", "off", "end"), ui.recent.map { it.key })
    }

    @Test fun queriesAreNormalisedLikeTheServer() {
        assertEquals("a b", normalizeQuery("  a \n  b "))
        assertEquals(200, normalizeQuery("x".repeat(300)).length)
        assertEquals("payment-mobile", folderName("/srv/payment-mobile/"))
        assertEquals(null, folderName("  "))
    }
}

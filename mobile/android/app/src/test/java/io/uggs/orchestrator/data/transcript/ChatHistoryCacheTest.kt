package io.uggs.orchestrator.data.transcript

import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.Attention
import io.uggs.orchestrator.core.model.LivenessCode
import io.uggs.orchestrator.core.model.PendingPrompt
import io.uggs.orchestrator.core.model.Presence
import io.uggs.orchestrator.core.model.TranscriptEvent
import io.uggs.orchestrator.core.store.Connection
import io.uggs.orchestrator.core.store.SessionFiles
import io.uggs.orchestrator.domain.Liveness
import io.uggs.orchestrator.domain.liveness
import io.uggs.orchestrator.domain.timeline.messageText
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.*
import org.junit.Test
import java.nio.file.Files

/** The v2 transcript cache (0.x ChatHistoryCacheTest) and the one-time deletion of the 0.x file. */
class ChatHistoryCacheTest {
    private val connection = Connection("https://fleet.example", "private-token", "phone")
    private val owner = connection.owner
    private fun agent(id: String = "chat") = AgentSession(id = id, presence = Presence.Working, relayReady = true, sessionName = "Review")
    private fun event(cursor: Long, text: String = "Reply $cursor", type: String = "assistant_message", payload: JsonObject? = null) =
        TranscriptEvent(cursor = cursor, type = type, payload = payload ?: buildJsonObject { put("text", text) })

    @Test fun savesClassifiedNoticesWithoutRestoringLiveAttentionOrLifecycleChatter() {
        val payload = buildJsonObject { put("severity", "important"); put("notice_id", "notice-id"); put("summary", "Check this") }
        val cache = ChatHistoryCache(owner)
        cache.remember(agent().copy(attention = Attention(severity = "important", summary = "Check this", noticeId = "notice-id")),
            listOf(event(1), event(2, type = "attention", payload = payload), event(3, type = "attention"), event(4, type = "receiver_ready")))
        val restored = ChatHistoryCache(owner, cache.json())
        assertEquals(listOf(1L, 2L), restored.events("chat").map { it.cursor })
        assertEquals("Check this", messageText(restored.events("chat").last()))
        assertNull("live attention is never restored", restored.agents().single().attention)
        assertEquals(4L, restored.cursor("chat"))
    }

    @Test fun keepsTheAcknowledgementOfAnImportantMessage() {
        // `after=` paging never returns the receipt again, so a restored chat must still have it.
        val cache = ChatHistoryCache(owner)
        cache.remember(agent(), listOf(event(1, payload = buildJsonObject { put("text", "Read this"); put("important", true) }),
            event(2, type = "important_acknowledged", payload = buildJsonObject { put("event_cursor", 1) }),
            event(3, type = "attention_resolved", payload = buildJsonObject { put("notice_id", "n1") }),
            event(4, type = "attention_resolved", payload = buildJsonObject { put("summary", "Lifecycle chatter") })))
        val restored = ChatHistoryCache(owner, cache.json())
        assertEquals(listOf(1L, 2L, 3L), restored.events("chat").map { it.cursor })
        assertEquals("important_acknowledged", restored.events("chat")[1].type)
    }

    @Test fun restoresConfirmedHistoryWithoutLivePermissionsOrUnreadState() {
        val cache = ChatHistoryCache(owner)
        cache.remember(agent().copy(pendingPrompt = PendingPrompt(id = "question"), replyCursor = 9, unreadReplyCount = 4),
            listOf(event(-1, "Pending send"), event(9)))
        val restored = ChatHistoryCache(owner, cache.json())
        assertEquals(listOf(9L), restored.events("chat").map { it.cursor })
        val row = restored.agents().single()
        assertEquals("Review", row.sessionName)
        assertEquals(LivenessCode.Offline, row.liveness)
        assertNull(row.presence); assertFalse(row.relayReady)
        assertNotEquals("a cached card is never live", Liveness.Live, liveness(row))
        assertNull(row.pendingPrompt); assertNull(row.unreadReplyCount); assertNull(row.replyCursor)
        assertFalse(cache.json().contains(connection.token))
    }

    @Test fun serverReplaysReplaceCachedRowsAndNewEventsAreOrderedOnce() {
        val merged = mergeChatEvents(listOf(event(9, "Cached"), event(7)), listOf(event(9, "Server"), event(11), event(11), event(-2, "local")))
        assertEquals(listOf(7L, 9L, 11L), merged.map { it.cursor })
        assertEquals("Server", merged[1].text)
    }

    @Test fun refusesOtherServersDevicesAndPairingsAndRecoversFromCorruptFiles() {
        val cache = ChatHistoryCache(owner).apply { remember(agent(), listOf(event(1))) }
        for (other in listOf(connection.copy(server = "https://other.example"), connection.copy(deviceId = "other"), connection.copy(token = "new-token"))) {
            assertTrue(ChatHistoryCache(other.owner, cache.json()).agents().isEmpty())
        }
        assertTrue(ChatHistoryCache(owner, "broken").agents().isEmpty())
        assertTrue(ChatHistoryCache(owner, "{\"version\":999}").agents().isEmpty())
        assertTrue("a 0.x (version 1) document is not read", ChatHistoryCache(owner, cache.json().replace("\"version\":2", "\"version\":1")).isEmpty)
        assertTrue(ChatHistoryCache("", cache.json()).isEmpty)
        cache.clear()
        assertTrue(ChatHistoryCache(owner, cache.json()).events("chat").isEmpty())
    }

    @Test fun authoritativeSnapshotEvictsMissingEndedAndReadOnlyChatsButKeepsUnfinishedOfflineOnes() {
        val cache = ChatHistoryCache(owner)
        for (id in listOf("ended", "closed", "readonly", "missing", "offline")) cache.remember(agent(id), listOf(event(1)))
        cache.reconcile(listOf(agent("ended").copy(presence = Presence.Ended), agent("closed").copy(daemonSession = true, remoteStatus = "closed"),
            agent("readonly").copy(readOnly = true), agent("offline").copy(presence = Presence.Offline, sessionName = "Renamed")))
        assertEquals(listOf("offline"), cache.agents().map { it.id })
        assertEquals(1, cache.events("offline").size)
        assertEquals("the card follows the snapshot", "Renamed", cache.agents().single().sessionName)
        cache.remember(agent("ended").copy(presence = Presence.Ended), listOf(event(2)))
        assertTrue("an ended chat is never cached", cache.events("ended").isEmpty())
    }

    @Test fun boundsConversationCountEventsAndDiskSize() {
        val cache = ChatHistoryCache(owner)
        val events = (1L..600L).map { event(it) }
        for (i in 1..25) cache.remember(agent("chat-$i"), events)
        assertEquals(ChatHistoryCache.MAX_CHATS, cache.agents().size)
        assertTrue(cache.events("chat-1").isEmpty())
        assertEquals(500, cache.events("chat-25").size)
        val large = ChatHistoryCache(owner)
        large.remember(agent(), (1L..200L).map { event(it, "x".repeat(32768)) })
        assertTrue(large.json().toByteArray(Charsets.UTF_8).size <= ChatHistoryCache.MAX_BYTES)
        assertEquals(200L, large.events("chat").last().cursor)
    }

    @Test fun progressDoesNotEvictChatTextAndItsCursorStillPreventsRepeatedDownloads() {
        val cache = ChatHistoryCache(owner)
        cache.remember(agent(), listOf(event(1)) + (2L..1000L).map { event(it, type = "progress") })
        val restored = ChatHistoryCache(owner, cache.json())
        assertEquals(listOf(1L), restored.events("chat").map { it.cursor })
        assertEquals(1000L, restored.cursor("chat"))
        restored.remember(agent(), mergeChatEvents(restored.events("chat"), listOf(event(1001))), 1001)
        assertEquals(listOf(1L, 1001L), restored.events("chat").map { it.cursor })
        restored.remember(agent(), emptyList())
        assertTrue(restored.events("chat").isEmpty())
    }

    @Test fun theLegacyCacheIsDeletedOnceAndTheNewFileHasItsOwnName() {
        val dir = Files.createTempDirectory("legacy").toFile()
        try {
            val legacy = dir.resolve("active-chat-cache.bin").apply { writeText("0.x") }
            val backup = dir.resolve("active-chat-cache.bin.bak").apply { writeText("0.x") }
            val outbox = dir.resolve(SessionFiles.OUTBOX).apply { writeText("keep") }
            assertEquals(setOf(legacy, backup), deleteLegacyTranscriptCaches(dir).toSet())
            assertFalse(legacy.exists()); assertFalse(backup.exists())
            assertTrue("the outbox survives", outbox.exists())
            assertTrue("idempotent", deleteLegacyTranscriptCaches(dir).isEmpty())
            assertEquals("transcripts-v2.bin", SessionFiles.TRANSCRIPTS)
        } finally { dir.deleteRecursively() }
    }
}

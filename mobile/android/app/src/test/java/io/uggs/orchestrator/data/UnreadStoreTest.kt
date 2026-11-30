package io.uggs.orchestrator.data

import org.junit.Assert.*
import io.uggs.orchestrator.core.store.Connection
import org.junit.Test

class UnreadStoreTest {
    @Test fun coveringSharedReadCannotBeUndoneByAnOldCount() {
        val state = ReplyUnreadLedger()
        state.sharedReads(mapOf("s" to 100L))
        state.observe(mapOf("s" to 100L), counts = mapOf("s" to 1))
        assertTrue(state.unreadIds().isEmpty())
        state.push("s", null, "unknown-cursor")
        state.observe(mapOf("s" to 100L), pruneMissing = false, counts = mapOf("s" to 1))
        assertEquals(1, state.unreadReplyCount("s"))
    }
    @Test fun moreThanFiveHundredReceiptsDrainInBatchesAndPersistAcrossRestart() {
        var state = ReplyUnreadLedger()
        val ids = (1..1201).associate { "s$it" to it.toLong() }
        state.observe(ids)
        ids.forEach { (id, cursor) -> state.read(id, cursor) }
        val first = state.readCursors(pendingOnly = true)
        assertEquals(500, first.size)
        state.sharedReads(first)
        state = ReplyUnreadLedger(state.json())
        assertEquals(500, state.readCursors(pendingOnly = true).size)
        state.sharedReads(state.readCursors(pendingOnly = true))
        assertEquals(201, state.readCursors(pendingOnly = true).size)
        state.sharedReads(state.readCursors(pendingOnly = true))
        assertFalse(state.hasPendingReads())
        state.read("s1", 2000)
        assertEquals(mapOf("s1" to 2000L), state.readCursors(pendingOnly = true))
        state.settle(mapOf("s1" to 1L))
        assertTrue(state.hasPendingReads())
        state.settle(mapOf("s1" to 2000L))
        assertFalse(state.hasPendingReads())
    }
    @Test fun twoDevicesMergeReadsWithoutLosingNewerRepliesOrAcceptingDelayedPushes() {
        val phone = ReplyUnreadLedger()
        val tablet = ReplyUnreadLedger()
        phone.observe(mapOf("chat" to 10L), counts = mapOf("chat" to 1))
        tablet.observe(mapOf("chat" to 10L), counts = mapOf("chat" to 1))
        phone.read("chat", 10)
        tablet.sharedReads(phone.readCursors())
        assertTrue(tablet.unreadIds().isEmpty())
        assertFalse(tablet.push("chat", 10, "late-old-reply"))
        tablet.push("chat", 20, "new-reply")
        tablet.sharedReads(mapOf("chat" to 10L))
        assertEquals(setOf("chat"), tablet.unreadIds())
        tablet.sharedReads(mapOf("chat" to 20L))
        assertTrue(tablet.unreadIds().isEmpty())
        val restored = ReplyUnreadLedger(tablet.json())
        restored.sharedReads(mapOf("chat" to 10L))
        assertEquals(mapOf("chat" to 20L), restored.readCursors())
        assertTrue(restored.unreadIds().isEmpty())
    }
    @Test fun closureClearsOldReplyBadgesAndRejectsDelayedPushesWithoutInventingAReadReceipt() {
        val state = ReplyUnreadLedger()
        state.observe(mapOf("a" to 10L), counts = mapOf("a" to 1))
        state.read("a", 10)
        state.push("a", 20, "new-reply")
        state.push("a", null, "legacy-push")
        state.observe(mapOf("a" to 20L), counts = mapOf("a" to 1), closedIds = setOf("a"))
        val restored = ReplyUnreadLedger(state.json())
        assertTrue(restored.unreadIds().isEmpty())
        assertEquals(0, restored.unreadReplyCount("a"))
        assertEquals(mapOf("a" to 10L), restored.readCursors())
        assertFalse(restored.push("a", 20, "delayed-reply"))
        assertFalse(restored.push("a", null, "delayed-legacy"))
        restored.observe(mapOf("a" to 20L), pruneMissing = false, counts = mapOf("a" to 1))
        assertTrue(restored.unreadIds().isEmpty())
    }
    @Test fun staleClosureCannotEraseANewerPush() {
        val state = ReplyUnreadLedger()
        state.observe(mapOf("a" to 10L), counts = mapOf("a" to 1))
        state.push("a", 20, "new-reply")
        state.observe(mapOf("a" to 10L), pruneMissing = false, counts = mapOf("a" to 1), closedIds = setOf("a"))
        assertEquals(2, state.unreadReplyCount("a"))
        state.observe(mapOf("a" to 20L), counts = mapOf("a" to 2), closedIds = setOf("a"))
        assertTrue(state.unreadIds().isEmpty())
    }
    @Test fun authoritativeCountsAreRepliesNotGlobalCursorDistance() {
        val state = ReplyUnreadLedger()
        state.observe(mapOf("a" to 900L, "b" to 1200L), counts = mapOf("a" to 2, "b" to 1))
        assertEquals(2, state.unreadReplyCount("a"))
        assertEquals(1, state.unreadReplyCount("b"))
        state.observe(mapOf("a" to 900L, "b" to 1200L), counts = mapOf("a" to 2, "b" to 1))
        state.push("a", 900, "snapshot-replay")
        state.push("a", 899, "older-reply")
        assertEquals(2, state.unreadReplyCount("a"))
        state.read("a", 900)
        assertEquals(0, state.unreadReplyCount("a"))
        assertEquals(mapOf("a" to 900L), state.readCursors())
        state.observe(mapOf("a" to 1400L, "b" to 1200L), counts = mapOf("a" to 1, "b" to 1))
        assertEquals(1, state.unreadReplyCount("a"))
    }
    @Test fun newPushIncrementsOnceAndStaleCountCannotEraseIt() {
        val state = ReplyUnreadLedger()
        state.observe(mapOf("a" to 10L), counts = mapOf("a" to 1))
        state.read("a", 10)
        state.push("a", 110, "first")
        state.push("a", 110, "replay")
        assertEquals(1, state.unreadReplyCount("a"))
        state.observe(mapOf("a" to 10L), pruneMissing = false, counts = mapOf("a" to 0))
        assertEquals(1, state.unreadReplyCount("a"))
        state.push("a", 200, "second")
        assertEquals(2, state.unreadReplyCount("a"))
        state.read("a", 110)
        assertEquals(setOf("a"), state.unreadIds())
        state.observe(mapOf("a" to 200L), counts = mapOf("a" to 1))
        assertEquals(1, state.unreadReplyCount("a"))
    }
    @Test fun legacyCountsMigrateAndAuthoritativeRetentionZeroClearsOnlyCount() {
        val legacy = io.uggs.orchestrator.core.model.parseObject("""{"sessions":{"a":{"read":5,"latest":20}}}""")!!
        val state = ReplyUnreadLedger(legacy)
        assertEquals(1, state.unreadReplyCount("a"))
        state.observe(mapOf("a" to 20L), counts = mapOf("a" to 3))
        val restored = ReplyUnreadLedger(state.json())
        assertEquals(3, restored.unreadReplyCount("a"))
        restored.observe(mapOf("a" to 0L), counts = mapOf("a" to 0))
        assertTrue(restored.unreadIds().isEmpty())
        restored.observe(mapOf("a" to 20L), pruneMissing = false, counts = mapOf("a" to 3))
        assertTrue(restored.unreadIds().isEmpty())
        assertEquals(mapOf("a" to 5L), restored.readCursors())
    }
    @Test fun stableSnapshotResolvesLegacyPushButStaleSnapshotCannotClearIt() {
        val state = ReplyUnreadLedger()
        state.observe(mapOf("a" to 10L)); state.read("a", 10)
        state.push("a", null, "legacy-late")
        state.observe(mapOf("a" to 10L), pruneMissing = false)
        state.read("a", 10)
        assertEquals(setOf("a"), state.unreadIds())
        state.observe(mapOf("a" to 10L), pruneMissing = true)
        assertTrue(state.unreadIds().isEmpty())
    }
    @Test fun staleSnapshotCannotErasePushThatArrivedDuringTheRequest() {
        val state = ReplyUnreadLedger()
        state.observe(mapOf("a" to 10L))
        state.push("b", 11, "new-session")
        state.observe(mapOf("a" to 10L), pruneMissing = false)
        assertEquals(setOf("a", "b"), state.unreadIds())
        state.observe(mapOf("a" to 10L), pruneMissing = true)
        assertEquals(setOf("a"), state.unreadIds())
    }
    @Test fun snapshotIsNotReadingAndReplayNeverAddsAnotherConversation() {
        val state = ReplyUnreadLedger()
        state.observe(mapOf("a" to 10L, "b" to 0L))
        assertEquals(setOf("a"), state.unreadIds())
        state.observe(mapOf("a" to 10L, "b" to 0L))
        state.push("a", 10, "push-10")
        assertEquals(setOf("a"), state.unreadIds())
        state.read("a", 10)
        assertTrue(state.unreadIds().isEmpty())
        assertFalse(state.push("a", 10, "delayed-push-10"))
        state.observe(mapOf("a" to 9L, "b" to 0L))
        assertTrue(state.unreadIds().isEmpty())
    }
    @Test fun readingAnOlderVisibleReplyDoesNotClearANewerReply() {
        val state = ReplyUnreadLedger()
        state.observe(mapOf("a" to 11L))
        state.read("a", 10)
        assertEquals(setOf("a"), state.unreadIds())
        state.read("a", 11)
        assertTrue(state.unreadIds().isEmpty())
        state.observe(mapOf("a" to 12L))
        assertEquals(setOf("a"), state.unreadIds())
    }
    @Test fun markersSurvivePersistenceAndAreRemovedOnlyAfterRetentionDisappearance() {
        val state = ReplyUnreadLedger()
        state.observe(mapOf("ended" to 20L, "read" to 10L))
        state.read("read", 10)
        val restored = ReplyUnreadLedger(state.json())
        assertEquals(setOf("ended"), restored.unreadIds())
        restored.observe(mapOf("ended" to 20L))
        assertEquals(setOf("ended"), restored.unreadIds())
        restored.observe(emptyMap())
        assertTrue(restored.unreadIds().isEmpty())
    }
    @Test fun legacyPushIsProvisionalAndReadingNeverAcknowledgesZeroCursor() {
        val state = ReplyUnreadLedger()
        state.push("a", null, "legacy")
        state.push("a", null, "legacy")
        state.observe(mapOf("a" to null))
        assertEquals(setOf("a"), state.unreadIds())
        state.read("a", 0)
        assertEquals(setOf("a"), state.unreadIds())
        state.read("a", 1)
        assertEquals(setOf("a"), state.unreadIds())
        state.observe(mapOf("a" to 1L))
        assertTrue(state.unreadIds().isEmpty())
    }
    private fun scope(server: String, device: String) = Connection(server, "token-$server", device).unreadScope

    @Test fun pairingIdentitySeparatesServersAndDevicesWithoutCredentials() {
        assertEquals(scope("https://one.example/", "device"), scope("https://one.example", "device"))
        assertNotEquals(scope("https://one.example", "device"), scope("https://two.example", "device"))
        assertNotEquals(scope("https://one.example", "device"), scope("https://one.example", "another"))
        assertEquals("credentials are not part of the scope", Connection("https://one.example", "a", "device").unreadScope,
            Connection("https://one.example", "b", "device").unreadScope)
        assertEquals("same derivation as 0.x", io.uggs.orchestrator.support.Legacy0102.unreadScope("https://one.example", "device"), scope("https://one.example", "device"))
    }

    // ---- The persisted store (0.x UnreadStore) ----

    private val one = Connection("https://one.example", "token-1", "phone")
    private fun agents(json: String) = io.uggs.orchestrator.core.model.AppJson.decodeFromString(
        kotlinx.serialization.builtins.ListSerializer(io.uggs.orchestrator.core.model.AgentSession.serializer()), json)

    @Test fun theStoreReadsThe0102PreferencesAndWipesAnotherPairing() {
        val prefs = io.uggs.orchestrator.core.store.MemoryStore()
        // As 0.10.2 left it: scope, revision and the ledger document under `state`.
        prefs.edit {
            putString(UnreadLedger.SCOPE_KEY, one.unreadScope); putLong(UnreadLedger.REVISION_KEY, 41)
            putString(UnreadLedger.STATE_KEY, """{"sessions":{"a":{"read":5,"latest":20,"count":2,"pending":[],"closed":false,"settled":5}}}""")
        }
        val ledger = UnreadLedger(prefs) { one.unreadScope }
        assertEquals(mapOf("a" to 2), ledger.snapshot.value.counts)
        ledger.activate(one)
        assertEquals("the same pairing keeps its state", 2, ledger.unreadReplyCount("a"))
        assertEquals(41, ledger.revision())
        ledger.markRead("a", 20)
        assertEquals(42, ledger.revision())
        assertTrue(ledger.snapshot.value.ids.isEmpty())
        ledger.activate(Connection("https://two.example", "token-2", "phone"))
        assertEquals(0L, ledger.readCursor("a"))
        assertEquals("a pairing change still advances the revision", 43, ledger.revision())
        ledger.clear()
        assertEquals(44, ledger.revision())
        assertNull(prefs.getString(UnreadLedger.SCOPE_KEY))
    }

    @Test fun aSnapshotRequestedBeforeAWriteIsNotStable() {
        val ledger = UnreadLedger(io.uggs.orchestrator.core.store.MemoryStore()) { one.unreadScope }.apply { activate(one) }
        val rows = agents("""[{"id":"a","reply_cursor":10,"unread_reply_count":1},{"id":"gone","presence":"ended","reply_cursor":30,"unread_reply_count":4},
            {"id":"b","reply_cursor":5,"read_cursor":5}]""")
        assertTrue(ledger.observeReplies(rows, ledger.revision()))
        assertEquals("ended sessions drop their badge; shared reads count", setOf("a"), ledger.unreadIds())
        val requestedAt = ledger.revision()
        ledger.observePush("c", 11, "push-c") // arrives while the next snapshot is in flight
        assertFalse(ledger.observeReplies(rows, requestedAt))
        assertEquals("the stale snapshot did not prune the push", setOf("a", "c"), ledger.unreadIds())
        assertTrue(ledger.observeReplies(rows, ledger.revision(), processed = mapOf("b" to 5L)))
        assertEquals(setOf("a"), ledger.unreadIds())
        assertEquals(mapOf("a" to 1), ledger.snapshot.value.counts)
        ledger.markRead("a", 10)
        assertEquals(mapOf("a" to 10L), ledger.readCursors(pendingOnly = true))
        assertTrue(ledger.observeReplies(rows, ledger.revision(), processed = mapOf("a" to 10L)))
        assertFalse(ledger.hasPendingReads())
    }

    @Test fun aSharedReadForAnotherPairingIsIgnored() {
        var current: String? = one.unreadScope
        val ledger = UnreadLedger(io.uggs.orchestrator.core.store.MemoryStore()) { current }.apply { activate(one) }
        ledger.observePush("a", 10, "n1")
        assertFalse(ledger.observeSharedRead(Connection("https://two.example", "t", "phone"), "a", 10))
        assertEquals(setOf("a"), ledger.unreadIds())
        current = null // signed out while the push was on its way
        assertFalse(ledger.observeSharedRead(one, "a", 10))
        current = one.unreadScope
        assertTrue(ledger.observeSharedRead(one, "a", 10))
        assertTrue(ledger.unreadIds().isEmpty())
        assertEquals(10L, ledger.latestCursor("a"))
    }
}

package io.uggs.orchestrator.push

import io.uggs.orchestrator.core.store.MemoryStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PushJournalTest {
    private var now = 1_800_000_000_000L
    private val store = MemoryStore()
    private val journal = PushJournal(store) { now }

    @Test fun remembersPushesAndCursorsPerScopeWithinBounds() {
        journal.remember("a", "p1", "chat", 7)
        assertTrue(journal.seen("a", "p1"))
        assertEquals(7L, journal.deliveredCursor("a", "chat"))
        assertFalse("another pairing starts empty", journal.seen("b", "p1"))
        journal.remember("b", "x")
        assertFalse("the other pairing's document was replaced", journal.seen("a", "p1"))
        repeat(PushJournal.MAX_SEEN + 5) { journal.remember("b", "id-$it") }
        assertFalse(journal.seen("b", "id-0"))
        assertTrue(journal.seen("b", "id-${PushJournal.MAX_SEEN + 4}"))
    }

    @Test fun tombstonesExpireAndPolicyAndOpsPersist() {
        journal.resolve("a", "approval:1")
        assertTrue(journal.isResolved("a", "approval:1"))
        now += PushJournal.RESOLVED_TTL_MS + 1
        assertFalse("an expired tombstone no longer counts, even before the next write", journal.isResolved("a", "approval:1"))
        journal.resolve("a", "prompt:2")
        assertEquals(setOf("prompt:2"), journal.resolved("a"))
        assertTrue(journal.setRepliesEnabled("a", false))
        assertFalse(journal.setRepliesEnabled("a", false))
        journal.trackOp("a", "op-1", "Liliana")
        assertEquals(mapOf("op-1" to "Liliana"), PushJournal(store) { now }.trackedOps("a"))
        assertFalse(PushJournal(store) { now }.repliesEnabled("a"))
        journal.forgetOps("a", listOf("op-1"))
        assertTrue(journal.trackedOps("a").isEmpty())
    }

    @Test fun neverStoresMessageText() {
        journal.remember("a", "p1", "chat", 7); journal.trackOp("a", "op", "Agent")
        assertFalse(store.getString(PushJournal.KEY)!!.contains("summary"))
    }
}

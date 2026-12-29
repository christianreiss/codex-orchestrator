package io.uggs.orchestrator.chat.voice

import io.uggs.orchestrator.chat.data.ChatAction
import io.uggs.orchestrator.chat.data.DocumentRef
import io.uggs.orchestrator.chat.data.Message
import io.uggs.orchestrator.chat.data.Part
import org.junit.Assert.assertEquals
import org.junit.Test

/** What of a conversation belongs to the talk: open cards, and what it wrote itself. */
class TalkCardsTest {
    private fun card(id: String, state: String) = Part.Action(ChatAction(id, state = state))
    private fun document(id: String, version: Int) = Part.Document(DocumentRef(id, "Titel", version = version))
    private val before = listOf(Message("m1", parts = listOf(card("a1", "done"), card("a2", "pending"), document("d1", 1), document("d2", 1))))

    @Test fun whatWasDecidedBeforeStaysInTheConversation() {
        val known = knownBefore(before)
        assertEquals(listOf("a2"), talkCards(before, known).map { it.id })
        // Decided during the talk it stays until it was read.
        val now = before.map { it.copy(parts = listOf(card("a1", "done"), card("a2", "done"))) } + Message("m2", parts = listOf(card("a3", "running")))
        assertEquals(listOf("a2", "a3"), talkCards(now, known).map { it.id })
        assertEquals(listOf("a3"), talkCards(now, known + "a2").map { it.id })
    }

    @Test fun onlyTheNewestVersionOfWhatTheTalkWroteIsShown() {
        val known = knownBefore(before)
        assertEquals(emptyList<DocumentRef>(), talkDocuments(before, known))
        val now = before + Message("m2", parts = listOf(document("d1", 2), document("d3", 1), document("d1", 3)))
        assertEquals(listOf("d1" to 3, "d3" to 1), talkDocuments(now, known).map { it.id to it.version })
    }
}

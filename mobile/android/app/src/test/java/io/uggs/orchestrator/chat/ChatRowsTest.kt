package io.uggs.orchestrator.chat

import io.uggs.orchestrator.chat.data.AgentRef
import io.uggs.orchestrator.chat.data.ChatAction
import io.uggs.orchestrator.chat.data.ChatEngine
import io.uggs.orchestrator.chat.data.ChatModel
import io.uggs.orchestrator.chat.data.ChatStatus
import io.uggs.orchestrator.chat.data.FileRef
import io.uggs.orchestrator.chat.data.Message
import io.uggs.orchestrator.chat.data.Part
import io.uggs.orchestrator.chat.data.Selection
import io.uggs.orchestrator.chat.data.WebHit
import io.uggs.orchestrator.chat.data.mergeActions
import io.uggs.orchestrator.chat.data.resolveSelection
import io.uggs.orchestrator.chat.data.with
import io.uggs.orchestrator.chat.ui.ChatRow
import io.uggs.orchestrator.chat.ui.MarkdownMemory
import io.uggs.orchestrator.chat.ui.branchOf
import io.uggs.orchestrator.chat.ui.chatRows
import io.uggs.orchestrator.chat.ui.conversationFiles
import io.uggs.orchestrator.chat.ui.folded
import io.uggs.orchestrator.chat.ui.timeText
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.LocalDate
import java.time.ZoneId
import java.util.Locale

class ChatRowsTest {
    private fun answer(vararg parts: Part, status: String = "complete") = Message("a", role = "assistant", parts = parts.toList(), status = status)
    private fun kinds(vararg messages: Message) = chatRows(messages.toList(), MarkdownMemory()).map { it::class.simpleName }

    @Test fun aLongAnswerIsManyRowsAndEndsWithItsFoot() {
        val rows = chatRows(listOf(Message("q", role = "user", parts = listOf(Part.Text("Und?"))), answer(Part.Text("# Titel\n\nEins\n\n- a\n- b"))), MarkdownMemory())
        assertEquals(listOf("Question", "Words", "Words", "Words", "Foot"), rows.map { it::class.simpleName })
        assertEquals("every row can be told apart", rows.size, rows.map { it.key }.toSet().size)
        assertTrue((rows.last() as ChatRow.Foot).last)
    }

    @Test fun whatBelongsTogetherIsOneRow() {
        val file = { id: String -> Part.File(FileRef(id)) }
        assertEquals(listOf("Programs", "Words", "Programs", "Files", "Foot"), kinds(answer(Part.Code("1"), Part.Code("2"), Part.Text("x"), Part.Code("3"), file("f"), file("g"), Part.Unknown)))
    }

    @Test fun aRunningAnswerSaysThatItWorksUntilSomethingIsThere() {
        assertEquals(listOf("Working"), kinds(answer(status = "running")))
        assertEquals("empty thoughts are nothing yet", listOf("Working"), kinds(answer(Part.Thinking(" "), status = "running")))
        assertEquals(listOf("Thinking"), kinds(answer(Part.Thinking("Hm"), status = "running")))
        assertEquals("no foot while it is written", listOf("Words"), kinds(answer(Part.Text("H"), status = "running")))
    }

    @Test fun sourcesAreNamedOnce() {
        val hit = WebHit("https://a.example", "A")
        val foot = chatRows(listOf(answer(Part.Search("1", "x", listOf(hit, WebHit("https://b.example"))), Part.Search("2", "y", listOf(hit)), Part.Text("z"))), MarkdownMemory()).last() as ChatRow.Foot
        assertEquals(listOf("https://a.example", "https://b.example"), foot.sources.map { it.url })
    }

    @Test fun aLongMessageOfAnAgentIsFoldedAtAWord() {
        assertNull(folded("kurz"))
        assertNull("a few letters more are not worth a button", folded("x".repeat(1350)))
        val cut = folded("Wort ".repeat(400))!!
        assertTrue(cut.length <= 1202 && cut.endsWith("Wort …"))
        assertEquals(listOf("FromAgent"), kinds(Message("m", role = "agent", from = AgentRef(name = "Sabina"), parts = listOf(Part.Text("Fertig")))))
    }

    @Test fun filesOfTheConversationNewestFirstAndOnce() {
        val messages = listOf(Message("q", role = "user", files = listOf(FileRef("1"), FileRef("2"))), answer(Part.File(FileRef("3")), Part.File(FileRef("1"))))
        assertEquals(listOf("1", "3", "2"), conversationFiles(messages).map { it.id })
    }

    @Test fun alternativesKnowTheirNeighbours() {
        val branch = branchOf(Message("b", siblings = listOf("a", "b", "c")))!!
        assertEquals(listOf(2, 3, "a", "c"), listOf(branch.position, branch.total, branch.previous, branch.next))
        assertNull(branchOf(Message("b", siblings = listOf("b"))))
    }

    @Test fun aCardOnlyMovesForward() {
        val card = { state: String -> Part.Action(ChatAction("k", state = state)) }
        assertEquals(listOf(card("done")), mergeActions(listOf(card("pending")), listOf(card("done"))))
        assertEquals(listOf(card("done")), mergeActions(listOf(card("done")), listOf(card("pending"))))
    }

    @Test fun theFirstChoiceTheServerStillOffersAnswers() {
        val opus = ChatModel("opus", "Opus", listOf("low", "high"), "high"); val small = ChatModel("haiku", "Haiku")
        val claude = ChatEngine("claude", available = true, models = listOf(opus, small)); val codex = ChatEngine("codex", available = false, models = listOf(ChatModel("gpt")))
        val status = ChatStatus(enabled = true, engines = listOf(codex, claude), default = Selection("claude", "haiku"))
        assertEquals(Selection("claude", "opus", "low"), resolveSelection(status, null, Selection("claude", "gone"), Selection("codex", "gpt"), Selection("claude", "opus", "low")))
        assertEquals("an effort that went away falls back to the model's own", Selection("claude", "opus", "high"), resolveSelection(status, Selection("claude", "opus", "max")))
        assertEquals(Selection("claude", "haiku"), resolveSelection(status))
        assertEquals(Selection("claude", "opus", "high"), resolveSelection(status.copy(default = null)))
        assertNull(resolveSelection(status.copy(engines = listOf(codex), default = null)))
        assertEquals(Selection("claude", "haiku", null), Selection("claude", "opus", "low").with(claude, small))
    }

    @Test fun timesAreShortTodayAndDatedBefore() {
        val zone = ZoneId.of("Europe/Berlin"); val today = LocalDate.of(2026, 12, 29)
        assertEquals("20:25", timeText("2026-12-29T19:25:00Z", zone, today, Locale.GERMANY))
        assertEquals("28.12.2026, 20:25", timeText("2026-12-28T19:25:00.000Z", zone, today, Locale.GERMANY))
        assertEquals("", timeText("gestern", zone, today, Locale.GERMANY))
    }
}

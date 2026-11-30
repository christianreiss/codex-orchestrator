package io.uggs.orchestrator.push

import io.uggs.orchestrator.domain.PromptOption
import io.uggs.orchestrator.domain.PushActionKind
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The pure content decisions behind the notification texts and buttons (slop review fixes, AN5). */
class NotificationContentTest {
    private fun options(n: Int) = (1..n).map { PromptOption("o$it", "Option $it") }

    @Test fun questionsShowEveryChoiceOrNoneButAnswerInChat() {
        assertEquals(QuestionButtons(options(2), reply = true, openChat = false, moreInChat = false), questionButtons(options(2), allowsText = true))
        assertEquals(QuestionButtons(options(3), reply = false, openChat = false, moreInChat = false), questionButtons(options(3), allowsText = false))
        // Three choices fill the row: the typed answer is not dropped silently, a line points to the chat.
        assertEquals(QuestionButtons(options(3), reply = false, openChat = false, moreInChat = true), questionButtons(options(3), allowsText = true))
        // Four choices never show as a partial set.
        assertEquals(QuestionButtons(emptyList(), reply = true, openChat = true, moreInChat = true), questionButtons(options(4), allowsText = true))
        assertEquals(QuestionButtons(emptyList(), reply = false, openChat = true, moreInChat = true), questionButtons(options(6), allowsText = false))
        assertEquals(QuestionButtons(emptyList(), reply = true, openChat = false, moreInChat = false), questionButtons(emptyList(), allowsText = true))
        // The parser drops choices that do not fit; the overflow flag still leads to the chat.
        assertEquals(QuestionButtons(emptyList(), reply = false, openChat = true, moreInChat = true), questionButtons(emptyList(), allowsText = false, overflow = true))
    }

    @Test fun needsYouSummaryCountsByKind() {
        fun shown(kind: String) = Shown("t-$kind", 0, kind, "s", group = NotificationChannels.NEEDS_YOU)
        val counts = needsYouCounts(listOf(shown(ShownKind.APPROVAL), shown(ShownKind.QUESTION), shown(ShownKind.QUESTION), shown(ShownKind.ATTENTION), shown(ShownKind.NOT_SENT)))
        assertEquals(NeedsYouCounts(approvals = 1, questions = 2, alerts = 1, other = 1), counts)
    }

    @Test fun derivedRoomSummariesAreNotRepeatedButExplicitOnesAreKept() {
        assertNull(roomExcerpt("New message from Victoria in Release 1.0", "Release 1.0"))
        assertNull(roomExcerpt("Victoria mentioned you in Release 1.0", "Release 1.0"))
        assertNull(roomExcerpt("  ", "Release 1.0"))
        assertNull(roomExcerpt(null, "Release 1.0"))
        assertEquals("Build is green", roomExcerpt("Build is green", "Release 1.0"))
        assertEquals("New message from Victoria in Release 1.0", roomExcerpt("New message from Victoria in Release 1.0", null))
    }

    @Test fun notSentReasonsAreMappedFromStoredErrors() {
        assertEquals(NotSentReason.Gone, notSentReason("NotFound"))
        assertEquals(NotSentReason.Gone, notSentReason("session_not_found"))
        assertEquals(NotSentReason.NotAllowed, notSentReason("Forbidden"))
        assertEquals(NotSentReason.NotAllowed, notSentReason("scope_denied"))
        assertEquals(NotSentReason.Settled, notSentReason("Conflict"))
        assertEquals(NotSentReason.Settled, notSentReason("prompt_already_answered"))
        assertEquals(NotSentReason.Settled, notSentReason("request_not_pending"))
        assertEquals(NotSentReason.Refused, notSentReason("Rejected"))
        assertEquals(NotSentReason.Refused, notSentReason(null))
    }

    @Test fun belowAndroid12OnlyMarkReadRunsOnALockedDevice() {
        for (action in listOf(PushActionKind.Reply.name, PushActionKind.Answer.name, NotificationActions.DENY, null)) {
            assertFalse(action.toString(), actionAllowedNow(30, deviceLocked = true, action = action))
            assertTrue(actionAllowedNow(30, deviceLocked = false, action = action))
            assertTrue("API 31+ enforces unlock itself", actionAllowedNow(31, deviceLocked = true, action = action))
        }
        assertTrue(actionAllowedNow(26, deviceLocked = true, action = PushActionKind.MarkRead.name))
    }
}

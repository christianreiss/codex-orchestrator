package io.uggs.orchestrator.domain.timeline

import io.uggs.orchestrator.core.model.TranscriptEvent
import io.uggs.orchestrator.core.model.arr
import java.time.LocalDate

/*
 * Presentation rules of a conversation that are not layout (carried from 0.x ChatPresentation.kt).
 * Delivery labels moved to `domain.mergeDelivery` (S6 vocabulary); the clock and date formats are the
 * feature's, which renders [DayLabel] and [ListTime] with the device locale.
 */

/** The day separator: "Today", "Yesterday", or a date ([sameYear]: without the year). */
sealed interface DayLabel {
    data object Today : DayLabel
    data object Yesterday : DayLabel
    data class Date(val date: LocalDate, val sameYear: Boolean) : DayLabel
}

fun dayLabel(date: LocalDate, today: LocalDate = LocalDate.now()): DayLabel = when (date) {
    today -> DayLabel.Today
    today.minusDays(1) -> DayLabel.Yesterday
    else -> DayLabel.Date(date, date.year == today.year)
}

/** Who a quoted message is from. */
sealed interface ReplyAuthor {
    data object You : ReplyAuthor
    data class Agent(val name: String) : ReplyAuthor
    /** The quoted message is no longer in the loaded history ("Earlier message"). */
    data object Earlier : ReplyAuthor
}

/** What a quote shows. */
sealed interface ReplyContent {
    data class Text(val text: String) : ReplyContent
    /** An attachment-only message ("Attachment" / "N attachments"). */
    data class Attachments(val count: Int) : ReplyContent
    /** A message without text or attachments ("Message"). */
    data object Message : ReplyContent
    /** "Message is no longer in this history". */
    data object Unavailable : ReplyContent
}

data class ReplyPreview(val author: ReplyAuthor, val content: ReplyContent)

/** Quote only retained message content; an expired reference must not quote a different event. */
fun replyPreview(events: List<TranscriptEvent>, cursor: Long, agentName: String): ReplyPreview {
    val event = conversationEvents(events).firstOrNull { it.cursor == cursor }
        ?: return ReplyPreview(ReplyAuthor.Earlier, ReplyContent.Unavailable)
    val text = messageText(event).trim()
    val attachments = event.payload.arr("attachments")?.size ?: 0
    return ReplyPreview(
        if (event.type == "user_message") ReplyAuthor.You else ReplyAuthor.Agent(agentName),
        when {
            text.isNotEmpty() -> ReplyContent.Text(text)
            attachments > 0 -> ReplyContent.Attachments(attachments)
            else -> ReplyContent.Message
        },
    )
}

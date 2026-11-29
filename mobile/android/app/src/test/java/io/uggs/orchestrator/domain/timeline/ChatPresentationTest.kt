package io.uggs.orchestrator.domain.timeline

import io.uggs.orchestrator.core.model.Notice
import io.uggs.orchestrator.core.model.TranscriptEvent
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.*
import org.junit.Test
import java.time.LocalDate
import java.time.ZoneId

/** Carried from 0.x ChatPresentationTest; quotes and day labels are codes now. */
class ChatPresentationTest {
    private val zone = ZoneId.of("Europe/Berlin")
    private fun message(cursor: Long, type: String, time: String?) = portal(cursor, type, time)
    private fun bubbles(events: List<TranscriptEvent>, notices: List<Notice> = emptyList()) =
        buildTimeline(portalTimelineEntries(events, notices), zone).filterIsInstance<TimelineItem.Bubble>()
    private fun messagesGrouped(first: TranscriptEvent, second: TranscriptEvent) =
        bubbles(listOf(first, second)).let { it.size == 2 && !it[1].startsGroup }
    private fun TranscriptEvent.withPayload(payload: JsonObject) = copy(payload = payload)

    @Test fun importantNoticesAppearBetweenMessagesWithoutLifecycleNoiseOrDuplicatePreviews() {
        val notice = Notice(id = "notice-id", severity = "important", summary = "Review the result", since = "2026-10-07T10:01:00Z")
        val event = portalEvent(2, "attention", notice.since, buildJsonObject { put("notice_id", "notice-id"); put("severity", "important"); put("summary", "Review the result") })
        val events = listOf(message(1, "assistant_message", "2026-10-07T10:00:00Z"), event,
            message(3, "receiver_ready", "2026-10-07T10:01:30Z"),
            message(4, "assistant_message", "2026-10-07T10:02:00Z"))
        val messages = bubbles(events, listOf(notice))
        assertEquals(listOf("message:1", "message:2", "message:4"), messages.map { it.key })
        assertEquals("Review the result", messages[1].message.text)
        assertEquals("important", messages[1].message.severity)
        assertTrue(messages[0].endsGroup)
        assertEquals(ReplyPreview(ReplyAuthor.Agent("Agent"), ReplyContent.Text("Review the result")), replyPreview(events, 2, "Agent"))

        val outsideTail = bubbles(listOf(events.first(), events.last()), listOf(notice, notice))
        assertEquals(listOf("message:1", "notice:notice-id", "message:4"), outsideTail.map { it.key })
        assertEquals(MessageKey.Notice("notice-id"), outsideTail[1].message.key)
    }

    @Test fun importantRepliesAndQuestionsKeepTheirContentAndClassification() {
        val normal = message(1, "assistant_message", "2026-10-07T10:00:00Z")
        val important = message(2, "assistant_message", "2026-10-07T10:01:00Z").withPayload(buildJsonObject {
            put("text", "Message 2"); put("severity", "critical"); put("notice_id", "critical-id"); put("summary", "Short reason")
        })
        val question = portalEvent(3, "waiting_input", "2026-10-07T10:02:00Z", buildJsonObject { put("severity", "blocker"); put("notice_id", "blocker-id"); put("summary", "Choose a target") })
        assertEquals(3, conversationEvents(listOf(normal, important, question)).size)
        assertEquals("Message 2", messageText(important))
        assertEquals("Choose a target", messageText(question))
        assertFalse(messagesGrouped(normal, important))
        val unclassified = question.withPayload(JsonObject(question.payload - "severity"))
        assertEquals(listOf(normal, important), conversationEvents(listOf(normal, important, unclassified)))
    }

    @Test fun groupingRequiresSameSenderWithinFiveMinutesOnTheSameLocalDay() {
        val first = message(1, "assistant_message", "2026-10-07T10:00:00Z")
        assertTrue(messagesGrouped(first, message(2, "assistant_message", "2026-10-07T10:05:00Z")))
        assertFalse(messagesGrouped(first, message(2, "assistant_message", "2026-10-07T10:05:01Z")))
        assertFalse(messagesGrouped(first, message(2, "user_message", "2026-10-07T10:01:00Z")))
        assertFalse(messagesGrouped(first, message(2, "assistant_message", "2026-10-07T09:59:59Z")))
        assertFalse(messagesGrouped(message(1, "user_message", "2026-10-07T21:59:59Z"), message(2, "user_message", "2026-10-07T22:00:00Z")))
    }

    @Test fun legacyOrMalformedTimestampsNeverInventAClockOrAGroup() {
        val first = message(1, "assistant_message", null)
        val second = message(2, "assistant_message", "not-a-date")
        assertNull(eventTime(first)); assertNull(eventTime(second))
        assertFalse(messagesGrouped(first, second))
        assertTrue(buildTimeline(portalTimelineEntries(listOf(first, second)), zone).all { it is TimelineItem.Bubble })
    }

    @Test fun transcriptKeepsCursorOrderAndAddsLocalDaysWithSystemNoiseCollapsed() {
        val events = listOf(
            message(1, "assistant_message", "2026-10-07T21:59:00Z"),
            message(2, "receiver_ready", "2026-10-07T21:59:10Z"),
            message(3, "assistant_message", "2026-10-07T21:59:30Z"),
            message(4, "user_message", "2026-10-07T22:00:00Z"),
        )
        val rows = buildTimeline(portalTimelineEntries(events), zone)
        assertEquals(listOf(LocalDate.parse("2026-10-07"), LocalDate.parse("2026-10-08")), rows.filterIsInstance<TimelineItem.Day>().map { it.date })
        val messages = rows.filterIsInstance<TimelineItem.Bubble>()
        assertEquals(listOf("message:1", "message:3", "message:4"), messages.map { it.key })
        // The status row between two replies is visible, so it ends the first group.
        assertEquals(listOf(LineText.Literal("Message 2")), rows.filterIsInstance<TimelineItem.StatusRun>().flatMap { run -> run.lines.map { it.text } })
        assertTrue(messages.all { it.startsGroup && it.endsGroup })
    }

    @Test fun attachmentOnlyMessagesRemainVisibleWithoutTurningTransportEventsIntoMessages() {
        val attachment = portalEvent(9, "assistant_message", null, buildJsonObject { put("text", ""); put("attachments", strings("file-id")) })
        assertEquals(1, bubbles(listOf(attachment)).size)
        assertTrue(portalTimelineEntries(listOf(attachment.copy(type = "message_accepted"))).isEmpty())
    }

    @Test fun replyPreviewUsesTheExactRetainedMessageAndHandlesMediaOrExpiredHistory() {
        val own = message(4, "user_message", null)
        val media = portalEvent(5, "assistant_message", null, buildJsonObject { put("attachments", strings("photo")) })
        val album = portalEvent(7, "assistant_message", null, buildJsonObject { put("attachments", strings("a", "b")) })
        val events = listOf(own, media, message(6, "message_read", null), album)
        assertEquals(ReplyPreview(ReplyAuthor.You, ReplyContent.Text("Message 4")), replyPreview(events, 4, "Claudia"))
        assertEquals(ReplyPreview(ReplyAuthor.Agent("Claudia"), ReplyContent.Attachments(1)), replyPreview(events, 5, "Claudia"))
        assertEquals(ReplyPreview(ReplyAuthor.Agent("Claudia"), ReplyContent.Attachments(2)), replyPreview(events, 7, "Claudia"))
        assertEquals(ReplyPreview(ReplyAuthor.Earlier, ReplyContent.Unavailable), replyPreview(events, 3, "Claudia"))
        assertEquals(ReplyPreview(ReplyAuthor.Earlier, ReplyContent.Unavailable), replyPreview(events, 6, "Claudia"))
    }

    @Test fun changingClockDoesNotCreateDuplicateListKeys() {
        val rows = buildTimeline(portalTimelineEntries(listOf(
            message(1, "assistant_message", "2026-10-07T21:59:00Z"),
            message(2, "assistant_message", "2026-10-07T22:01:00Z"),
            message(3, "assistant_message", "2026-10-07T21:59:59Z"),
        )), zone)
        assertEquals(rows.size, rows.map { it.key }.toSet().size)
        assertEquals(DayLabel.Today, dayLabel(LocalDate.parse("2026-10-07"), LocalDate.parse("2026-10-07")))
        assertEquals(DayLabel.Yesterday, dayLabel(LocalDate.parse("2026-10-06"), LocalDate.parse("2026-10-07")))
        assertEquals(DayLabel.Date(LocalDate.parse("2026-09-01"), sameYear = true), dayLabel(LocalDate.parse("2026-09-01"), LocalDate.parse("2026-10-07")))
        assertEquals(DayLabel.Date(LocalDate.parse("2025-09-01"), sameYear = false), dayLabel(LocalDate.parse("2025-09-01"), LocalDate.parse("2026-10-07")))
    }
}

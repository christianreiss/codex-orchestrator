package io.uggs.orchestrator.domain.timeline

import io.uggs.orchestrator.core.model.Notice
import io.uggs.orchestrator.core.model.PendingPrompt
import io.uggs.orchestrator.core.model.TranscriptEvent
import io.uggs.orchestrator.core.model.arr
import io.uggs.orchestrator.core.model.int
import io.uggs.orchestrator.core.model.present
import io.uggs.orchestrator.core.model.strings
import io.uggs.orchestrator.core.model.text
import io.uggs.orchestrator.domain.isOwnRoomActor
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

/*
 * The shared timeline of direct Portal chats and rooms (carried from 0.x ChatTimeline.kt). Pure, so the
 * grouping, day separators and status collapsing are JVM-tested; the UI only draws these items. Words
 * are codes ([LineText]); the feature turns them into strings.
 */

/** Lifecycle markers of a Portal session. */
enum class LifecycleCode { Started, Resumed, Completed, Failed, CloseRequested, AttentionResolved }

/** The text of a compact line, as data: server text is [Literal]; app wording is a code. */
sealed interface LineText {
    /** Text the server supplied (a summary, a progress line, a room kind). */
    data class Literal(val text: String) : LineText
    /** "Session started", …; [detail] is the summary of a resolved attention ("Attention resolved: …"). */
    data class Lifecycle(val code: LifecycleCode, val detail: String? = null) : LineText
    /** A membership event without text ("Participants changed"). */
    data object ParticipantsChanged : LineText
    /** An event without any describable text ("Update"). */
    data object Update : LineText
}

/** A compact non-bubble line: status chatter or a lifecycle marker. */
data class StatusLine(val text: LineText, val time: Instant?, val tone: Tone = Tone.Neutral, val monospace: Boolean = false) {
    enum class Tone { Neutral, Success, Failure }
}

/** A question the agent asked earlier (history only; the current one is the decision bar). */
data class EarlierQuestion(val promptId: String?, val question: String, val options: List<String>)

/** Ungrouped input of [buildTimeline], in display order. */
sealed interface TimelineEntry {
    val key: String
    val time: Instant?

    /** [group] identifies the speaker; consecutive entries with the same group may share one bubble group. */
    data class Message(val message: ChatMessage, val own: Boolean, val group: String, override val key: String) : TimelineEntry {
        override val time get() = message.createdAt
    }
    data class Status(val line: StatusLine, override val key: String) : TimelineEntry { override val time get() = line.time }
    data class Lifecycle(val line: StatusLine, override val key: String) : TimelineEntry { override val time get() = line.time }
    data class Decision(val question: EarlierQuestion, override val time: Instant?, override val key: String) : TimelineEntry
}

sealed interface TimelineItem {
    val key: String
    data class Day(val date: LocalDate, override val key: String) : TimelineItem
    /** The clock time after a longer pause on the same day; in between, a direct chat shows no times. */
    data class Pause(val time: Instant, override val key: String) : TimelineItem
    /** Author name and avatar show at [startsGroup]; the time shows at [endsGroup]. */
    data class Bubble(val message: ChatMessage, val own: Boolean, val startsGroup: Boolean, val endsGroup: Boolean, override val key: String) : TimelineItem
    /** Consecutive status events, collapsed into one expandable row. */
    data class StatusRun(val lines: List<StatusLine>, override val key: String) : TimelineItem
    data class Lifecycle(val line: StatusLine, override val key: String) : TimelineItem
    data class Decision(val question: EarlierQuestion, override val key: String) : TimelineItem
}

/** Bubbles from the same speaker merge while they stay this close (and on the same day). */
const val GROUP_GAP_SECONDS = 300L

/** A pause this long on the same day gets its own time label. */
const val PAUSE_SECONDS = 900L

/** [pauses]: a direct chat labels longer pauses with the time; in a room every group carries its own. */
fun buildTimeline(entries: List<TimelineEntry>, zone: ZoneId = ZoneId.systemDefault(), pauses: Boolean = false): List<TimelineItem> = buildList {
    var priorDay: LocalDate? = null
    var priorTime: Instant? = null
    var index = 0
    fun day(entry: TimelineEntry) = entry.time?.atZone(zone)?.toLocalDate()
    fun joins(first: TimelineEntry?, second: TimelineEntry?): Boolean {
        if (first !is TimelineEntry.Message || second !is TimelineEntry.Message || first.group != second.group) return false
        val start = first.time ?: return false
        val end = second.time ?: return false
        return Duration.between(start, end).seconds in 0..GROUP_GAP_SECONDS && day(first) == day(second)
    }
    while (index < entries.size) {
        val entry = entries[index]
        val date = day(entry)
        val time = entry.time
        if (date != null && date != priorDay) { add(TimelineItem.Day(date, "day:$date:${entry.key}")); priorDay = date }
        else if (pauses && time != null && priorTime?.let { Duration.between(it, time).seconds >= PAUSE_SECONDS } == true) add(TimelineItem.Pause(time, "pause:${entry.key}"))
        if (time != null) priorTime = time
        when (entry) {
            is TimelineEntry.Status -> {
                // Always collapse, even a single line and even at the tail: progress chatter must never
                // bury a reply. Liveness is the working indicator's job.
                var end = index
                while (end + 1 < entries.size && entries[end + 1] is TimelineEntry.Status && day(entries[end + 1]).let { it == null || it == date || date == null }) end++
                add(TimelineItem.StatusRun(entries.subList(index, end + 1).map { (it as TimelineEntry.Status).line }, "status:${entry.key}"))
                entries[end].time?.let { priorTime = it }
                index = end + 1
                continue
            }
            is TimelineEntry.Lifecycle -> add(TimelineItem.Lifecycle(entry.line, entry.key))
            is TimelineEntry.Decision -> add(TimelineItem.Decision(entry.question, entry.key))
            is TimelineEntry.Message -> add(TimelineItem.Bubble(entry.message, entry.own,
                !joins(entries.getOrNull(index - 1), entry), !joins(entry, entries.getOrNull(index + 1)), entry.key))
        }
        index++
    }
}

fun MessageKey.itemKey(): String = when (this) {
    is MessageKey.PortalEvent -> "message:$cursor"
    is MessageKey.RoomEvent -> "event:$id"
    is MessageKey.Notice -> "notice:$id"
}

private val PORTAL_RECEIPTS = setOf("message_accepted", "message_read", "message_processing", "message_canceled", "important_acknowledged")
private val PORTAL_LIFECYCLE = mapOf(
    "started" to LifecycleCode.Started, "resumed" to LifecycleCode.Resumed, "completed" to LifecycleCode.Completed,
    "failed" to LifecycleCode.Failed, "close_requested" to LifecycleCode.CloseRequested, "attention_resolved" to LifecycleCode.AttentionResolved,
)

private fun rawWords(type: String): LineText = type.replace('_', ' ').takeIf { it.isNotBlank() }?.let { LineText.Literal(it) } ?: LineText.Update

fun portalLifecycleText(event: TranscriptEvent): LineText {
    val summary = event.payload.text("summary") ?: event.payload.text("text")
    return when (val code = PORTAL_LIFECYCLE[event.type]) {
        LifecycleCode.AttentionResolved -> LineText.Lifecycle(code, summary)
        null -> summary?.let { LineText.Literal(it) } ?: rawWords(event.type)
        else -> summary?.let { LineText.Literal(it) } ?: LineText.Lifecycle(code)
    }
}

fun portalStatusText(event: TranscriptEvent): LineText {
    val payload = event.payload
    return (payload.text("text") ?: payload.text("summary") ?: payload.text("question"))?.let { LineText.Literal(it) } ?: rawWords(event.type)
}

/**
 * The direct-chat timeline: bubbles by the [conversationEvents] rules, plus status runs, lifecycle markers
 * and earlier questions. Receipts are never rows; the current [prompt] is drawn as the decision bar instead.
 * [notices] are unresolved notices the server tail may have dropped; they are kept at their own time.
 */
fun portalTimelineEntries(events: List<TranscriptEvent>, notices: List<Notice> = emptyList(), prompt: PendingPrompt? = null): List<TimelineEntry> {
    val entries = mutableListOf<TimelineEntry>()
    val settled = settledImportant(events)
    events.forEach { event ->
        val type = event.type
        val payload = event.payload
        val cursor = event.cursor
        when {
            type in PORTAL_RECEIPTS || (type == "attention_resolved" && payload.present("notice_id")) -> Unit
            // A failed delivery is a receipt for its instruction, not a lifecycle event.
            type == "failed" && payload.text("message_id") != null -> Unit
            type == "user_message" || type == "assistant_message" || ((type == "attention" || type == "waiting_input") && noticeSeverity(payload) != null) ->
                ChatMessage.fromPortalEvent(event, settled = settled)?.let { entries.add(TimelineEntry.Message(it, type == "user_message", type + ":" + noticeSeverity(payload), it.key.itemKey())) }
            type == "attention" -> Unit
            type == "waiting_input" -> {
                val current = prompt != null && payload.text("prompt_id") == prompt.id &&
                    (!payload.present("prompt_version") || prompt.version == null || payload.int("prompt_version") == prompt.version)
                val question = payload.text("question") ?: payload.text("text")
                if (!current && question != null)
                    entries.add(TimelineEntry.Decision(EarlierQuestion(payload.text("prompt_id"), question, payload.arr("options")?.strings().orEmpty()), eventTime(event), "decision:$cursor"))
            }
            type in PORTAL_LIFECYCLE -> entries.add(TimelineEntry.Lifecycle(StatusLine(portalLifecycleText(event), eventTime(event), when (type) {
                "completed" -> StatusLine.Tone.Success; "failed" -> StatusLine.Tone.Failure; else -> StatusLine.Tone.Neutral
            }), "lifecycle:$cursor"))
            else -> entries.add(TimelineEntry.Status(StatusLine(portalStatusText(event), eventTime(event), monospace = type == "terminal_block"), "s:$cursor"))
        }
    }
    // Keep an older unresolved notice the server tail omitted, at its own time, without inventing a
    // transcript cursor or duplicating a retained one.
    val retained = entries.mapNotNull { (it as? TimelineEntry.Message)?.message?.noticeId }.toMutableSet()
    notices.forEach { notice ->
        val id = notice.id?.takeIf { it.isNotBlank() } ?: return@forEach
        if (noticeSeverity(notice.severity) == null || !retained.add(id)) return@forEach
        val event = TranscriptEvent(cursor = 0, type = "attention", createdAt = notice.since, payload = JsonObject(mapOf(
            "notice_id" to JsonPrimitive(id), "severity" to JsonPrimitive(notice.severity), "summary" to JsonPrimitive(notice.summary.orEmpty()))))
        val message = ChatMessage.fromPortalEvent(event)?.copy(key = MessageKey.Notice(id)) ?: return@forEach
        val time = message.createdAt
        val index = if (time == null) -1 else entries.indexOfFirst { it.time?.isAfter(time) == true }
        val entry = TimelineEntry.Message(message, false, "attention:" + message.severity, message.key.itemKey())
        entries.add(if (index < 0) entries.size else index, entry)
    }
    return entries
}

/**
 * Every room event maps to exactly one item, so "seen" can watch the newest event's row. Own bubbles
 * follow [isOwnRoomActor]: with the `/me` [selfActor] only this operator's messages.
 */
fun roomTimelineEntries(events: List<JsonObject>, selfActor: String? = null): List<TimelineEntry> = events.map { event ->
    val message = ChatMessage.fromRoomEvent(event)
    val key = message.key.itemKey()
    when {
        message.kind == ChatItemKind.Membership ->
            TimelineEntry.Lifecycle(StatusLine(message.text.takeIf { it.isNotBlank() }?.let { LineText.Literal(it) } ?: LineText.ParticipantsChanged, message.createdAt), key)
        message.text.isNotBlank() || message.attachments.isNotEmpty() ->
            TimelineEntry.Message(message, isOwnRoomActor(message.author.id, selfActor),
                message.author.role.name + ":" + (message.author.id ?: message.author.name.orEmpty()), key)
        else -> TimelineEntry.Lifecycle(StatusLine(rawWords(message.rawKind), message.createdAt), key)
    }
}

/** Where a "New messages" jump lands: the first item after the anchor, and how many bubbles from others arrived since. */
data class UnseenSummary(val firstIndex: Int, val count: Int)

fun unseenSince(items: List<TimelineItem>, anchorKey: String?): UnseenSummary? {
    val anchor = items.indexOfFirst { it.key == anchorKey }
    if (anchorKey == null || anchor < 0) return null
    val after = items.drop(anchor + 1)
    val count = after.count { it is TimelineItem.Bubble && !it.own }
    val first = after.indexOfFirst { it is TimelineItem.Bubble && !it.own }
    return if (count == 0 || first < 0) null else UnseenSummary(anchor + 1 + first, count)
}

/** A compact remaining time ("1h 30m", "2h", "45m" in the UI). */
data class Remaining(val hours: Long, val minutes: Long)

fun remaining(totalMinutes: Long): Remaining = Remaining(totalMinutes / 60, totalMinutes % 60)

/** Minutes left until a conference deadline, rounded up; 0 once it passed; null without a deadline. */
fun minutesUntil(deadline: String?, now: Instant): Long? {
    val end = runCatching { Instant.parse(deadline) }.getOrNull() ?: return null
    val seconds = Duration.between(now, end).seconds
    return if (seconds <= 0) 0 else (seconds + 59) / 60
}

/** A list timestamp, messenger style: clock time today, weekday within the week, a short date beyond. */
sealed interface ListTime {
    data class Clock(val instant: Instant) : ListTime
    data class Weekday(val date: LocalDate) : ListTime
    /** [sameYear]: the year is left out. */
    data class Date(val date: LocalDate, val sameYear: Boolean) : ListTime
}

fun listTime(instant: Instant, now: Instant, zone: ZoneId = ZoneId.systemDefault()): ListTime {
    val date = instant.atZone(zone).toLocalDate()
    val today = now.atZone(zone).toLocalDate()
    return when {
        date == today -> ListTime.Clock(instant)
        !date.isBefore(today.minusDays(6)) && date.isBefore(today) -> ListTime.Weekday(date)
        else -> ListTime.Date(date, date.year == today.year)
    }
}


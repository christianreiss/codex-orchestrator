package io.uggs.orchestrator.feature.conversation

import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.InsertDriveFile
import androidx.compose.material.icons.rounded.AttachFile
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.KeyboardArrowUp
import androidx.compose.material.icons.rounded.PhotoCamera
import androidx.compose.material.icons.rounded.PhotoLibrary
import androidx.compose.material.icons.rounded.StopCircle
import androidx.compose.material.icons.rounded.Warning
import androidx.compose.runtime.Composable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import io.uggs.orchestrator.R
import io.uggs.orchestrator.domain.DeliveryKind
import io.uggs.orchestrator.domain.MemberPresence
import io.uggs.orchestrator.domain.timeline.DayLabel
import io.uggs.orchestrator.domain.timeline.LifecycleCode
import io.uggs.orchestrator.domain.timeline.LineText
import io.uggs.orchestrator.domain.timeline.ReplyAuthor
import io.uggs.orchestrator.domain.timeline.ReplyContent
import io.uggs.orchestrator.domain.timeline.dayLabel
import io.uggs.orchestrator.ui.components.formatClock
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

/** Glyphs this feature needs that the shared [io.uggs.orchestrator.ui.components.AppIcons] lacks (request to AN0b). */
internal object ChatIcons {
    val Attach: ImageVector = Icons.Rounded.AttachFile
    val Photos: ImageVector = Icons.Rounded.PhotoLibrary
    val Camera: ImageVector = Icons.Rounded.PhotoCamera
    val File: ImageVector = Icons.AutoMirrored.Rounded.InsertDriveFile
    val Stop: ImageVector = Icons.Rounded.StopCircle
    val Warning: ImageVector = Icons.Rounded.Warning
    val ExpandMore: ImageVector = Icons.Rounded.KeyboardArrowDown
    val ExpandLess: ImageVector = Icons.Rounded.KeyboardArrowUp
}

/*
 * Words of the conversation: every code of the presentation rules maps to a string resource here, so no raw
 * server code ever reaches the screen (PLAN §1.6).
 */

@Composable
@ReadOnlyComposable
fun durationText(totalSeconds: Long): String {
    val s = span(totalSeconds)
    return when {
        s.hours > 0 && s.minutes > 0 -> stringResource(R.string.chat_dur_hm, s.hours.toInt(), s.minutes.toInt())
        s.hours > 0 -> stringResource(R.string.chat_dur_h, s.hours.toInt())
        s.minutes > 0 && s.seconds > 0 && s.minutes < 10 -> stringResource(R.string.chat_dur_ms, s.minutes.toInt(), s.seconds.toInt())
        s.minutes > 0 -> stringResource(R.string.chat_dur_m, s.minutes.toInt())
        else -> stringResource(R.string.chat_dur_s, s.seconds.toInt())
    }
}

@Composable
@ReadOnlyComposable
fun problemText(problem: SendProblem, attempts: Int = 0): String = when (problem) {
    SendProblem.AgentEnded -> stringResource(R.string.chat_r_agent_ended)
    SendProblem.AttemptsExhausted -> if (attempts > 0) pluralStringResource(R.plurals.chat_r_attempts, attempts, attempts) else stringResource(R.string.chat_r_attempts_plain)
    SendProblem.Refused -> stringResource(R.string.chat_r_refused)
    SendProblem.OperatorInactive -> stringResource(R.string.chat_r_operator_inactive)
    SendProblem.Busy -> stringResource(R.string.chat_r_busy)
    SendProblem.ReceiverNotReady -> stringResource(R.string.chat_r_not_ready)
    SendProblem.AgentOffline -> stringResource(R.string.chat_r_offline)
    SendProblem.QueueFull -> stringResource(R.string.chat_r_queue_full)
    SendProblem.NoPermission -> stringResource(R.string.chat_r_permission)
    SendProblem.Gone -> stringResource(R.string.chat_r_gone)
    SendProblem.ServerRefused -> stringResource(R.string.chat_r_server)
    SendProblem.Unknown -> stringResource(R.string.chat_r_unknown)
}

/** The word of a delivery state (§1.6 table). [now] is wall-clock ms for "Working · 1m 20s" and retry countdowns. */
@Composable
@ReadOnlyComposable
fun deliveryWord(shown: ShownDelivery, agentName: String?, now: Long): String {
    if (shown.waking) return stringResource(R.string.chat_d_waking)
    val status = shown.status
    return when (status.kind) {
        DeliveryKind.Sending -> stringResource(R.string.chat_d_sending)
        DeliveryKind.Offline -> stringResource(R.string.chat_d_offline)
        DeliveryKind.NotSentRetrying -> status.retryAt?.let { at -> ((at - now) / 1000).takeIf { it > 0 } }
            ?.let { stringResource(R.string.chat_d_retrying_in, durationText(it)) } ?: stringResource(R.string.chat_d_retrying)
        DeliveryKind.NotSent -> stringResource(R.string.chat_d_not_sent, problemText(sendProblem(status.reason)))
        DeliveryKind.Queued -> stringResource(R.string.chat_d_queued)
        DeliveryKind.Waiting -> agentName?.takeIf { it.isNotBlank() }?.let { stringResource(R.string.chat_d_waiting, it) } ?: stringResource(R.string.chat_d_waiting_plain)
        DeliveryKind.Delivering -> stringResource(R.string.chat_d_delivering)
        DeliveryKind.Retrying -> stringResource(R.string.chat_d_retrying_delivery, status.attempts.coerceAtLeast(1))
        DeliveryKind.Delivered -> stringResource(R.string.chat_d_delivered)
        DeliveryKind.Read -> stringResource(R.string.chat_d_read)
        DeliveryKind.Working -> status.since?.let { since -> ((now - since) / 1000).takeIf { it >= 0 } }
            ?.let { stringResource(R.string.chat_d_working, durationText(it)) } ?: stringResource(R.string.chat_d_working_plain)
        DeliveryKind.Replied -> stringResource(R.string.chat_d_replied)
        DeliveryKind.Withdrawn -> stringResource(R.string.chat_d_withdrawn)
        DeliveryKind.Expired -> stringResource(R.string.chat_d_expired)
        DeliveryKind.Failed -> if (status.reason.isNullOrBlank()) stringResource(R.string.chat_d_failed_plain)
            else stringResource(R.string.chat_d_failed, problemText(sendProblem(status.reason), status.attempts))
    }
}

/** The stable word of a state for TalkBack: no ticking numbers (they would be re-announced). */
@Composable
@ReadOnlyComposable
fun deliveryStateWord(shown: ShownDelivery, agentName: String?): String = when {
    shown.waking -> stringResource(R.string.chat_d_waking)
    shown.kind == DeliveryKind.Working -> stringResource(R.string.chat_d_working_plain)
    shown.kind == DeliveryKind.NotSentRetrying -> stringResource(R.string.chat_d_retrying)
    else -> deliveryWord(shown, agentName, 0)
}

@Composable
@ReadOnlyComposable
fun actionLabel(action: DeliveryAction): String = when (action) {
    DeliveryAction.Withdraw -> stringResource(R.string.chat_withdraw)
    DeliveryAction.RetryNow -> stringResource(R.string.chat_retry_now)
    DeliveryAction.Edit -> stringResource(R.string.chat_edit)
    DeliveryAction.Discard -> stringResource(R.string.chat_discard)
}

@Composable
@ReadOnlyComposable
fun recipientWord(state: RecipientState): String = stringResource(when (state) {
    RecipientState.NotReached -> R.string.chat_rs_not_reached
    RecipientState.Queued -> R.string.chat_rs_queued
    RecipientState.Delivering -> R.string.chat_rs_delivering
    RecipientState.Delivered -> R.string.chat_rs_delivered
    RecipientState.Working -> R.string.chat_rs_working
    RecipientState.Answered -> R.string.chat_rs_answered
    RecipientState.NoAnswer -> R.string.chat_rs_no_answer
    RecipientState.Expired -> R.string.chat_rs_expired
    RecipientState.Failed -> R.string.chat_rs_failed
})

/** "2 of 3 answered · 1 working · 1 not reached". */
@Composable
fun askSummary(ask: RoomAsk): String = buildList {
    add(stringResource(R.string.chat_ask_answered, ask.answered, ask.asked))
    if (ask.working > 0) add(pluralStringResource(R.plurals.chat_ask_working, ask.working, ask.working))
    if (ask.notReached > 0) add(pluralStringResource(R.plurals.chat_ask_not_reached, ask.notReached, ask.notReached))
    if (ask.unanswered > 0) add(pluralStringResource(R.plurals.chat_ask_unanswered, ask.unanswered, ask.unanswered))
}.joinToString(" · ")

@Composable
@ReadOnlyComposable
fun memberWord(presence: MemberPresence): String = stringResource(when (presence) {
    MemberPresence.Working -> R.string.chat_member_working
    MemberPresence.Listening -> R.string.chat_member_listening
    MemberPresence.Idle -> R.string.chat_member_idle
    MemberPresence.Available -> R.string.chat_member_available
    MemberPresence.Offline -> R.string.chat_member_offline
})

@Composable
@ReadOnlyComposable
fun blockText(block: ComposerBlock): String = stringResource(when (block) {
    ComposerBlock.Offline -> R.string.chat_block_offline
    ComposerBlock.Ended -> R.string.chat_block_ended
    ComposerBlock.ReadOnly -> R.string.chat_block_read_only
    ComposerBlock.NoPermission -> R.string.chat_block_permission
    ComposerBlock.RoomClosed -> R.string.chat_block_room_closed
})

@Composable
fun lineText(text: LineText): String = when (text) {
    is LineText.Literal -> text.text
    LineText.ParticipantsChanged -> stringResource(R.string.chat_participants_changed)
    LineText.Update -> stringResource(R.string.chat_update)
    is LineText.Lifecycle -> when (text.code) {
        LifecycleCode.Started -> stringResource(R.string.chat_life_started)
        LifecycleCode.Resumed -> stringResource(R.string.chat_life_resumed)
        LifecycleCode.Completed -> stringResource(R.string.chat_life_completed)
        LifecycleCode.Failed -> stringResource(R.string.chat_life_failed)
        LifecycleCode.CloseRequested -> stringResource(R.string.chat_life_close_requested)
        LifecycleCode.AttentionResolved -> text.detail?.let { stringResource(R.string.chat_life_resolved_detail, it) } ?: stringResource(R.string.chat_life_resolved)
    }
}

@Composable
fun dayText(date: LocalDate): String = when (val label = dayLabel(date)) {
    DayLabel.Today -> stringResource(R.string.chat_today)
    DayLabel.Yesterday -> stringResource(R.string.chat_yesterday)
    is DayLabel.Date -> {
        val locale = androidx.compose.ui.platform.LocalConfiguration.current.locales[0]
        if (label.sameYear) label.date.format(DateTimeFormatter.ofPattern(if (locale.language == "de") "EEEE, d. MMMM" else "EEEE, MMMM d", locale))
        else label.date.format(DateTimeFormatter.ofLocalizedDate(FormatStyle.LONG).withLocale(locale))
    }
}

@Composable
fun clockText(instant: Instant?): String = if (instant == null) "" else formatClock(instant.toEpochMilli())

@Composable
@ReadOnlyComposable
fun quoteAuthor(author: ReplyAuthor): String = when (author) {
    ReplyAuthor.You -> stringResource(R.string.chat_you)
    is ReplyAuthor.Agent -> author.name.ifBlank { stringResource(R.string.chat_working_agent) }
    ReplyAuthor.Earlier -> stringResource(R.string.chat_earlier_message)
}

@Composable
fun quoteContent(content: ReplyContent): String = when (content) {
    is ReplyContent.Text -> quotePlain(content.text)
    is ReplyContent.Attachments -> pluralStringResource(R.plurals.chat_quote_attachments, content.count, content.count)
    ReplyContent.Message -> stringResource(R.string.chat_quote_message)
    ReplyContent.Unavailable -> stringResource(R.string.chat_quote_unavailable)
}

@Composable
@ReadOnlyComposable
fun severityText(severity: String?): String? = when (severity) {
    "important" -> stringResource(R.string.chat_severity_important)
    "critical" -> stringResource(R.string.chat_severity_critical)
    "blocker" -> stringResource(R.string.chat_severity_blocker)
    else -> null
}

internal val systemZone: ZoneId get() = ZoneId.systemDefault()

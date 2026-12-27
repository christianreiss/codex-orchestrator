package io.uggs.orchestrator.feature.inbox

import androidx.compose.runtime.Composable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.domain.AgentState
import io.uggs.orchestrator.domain.AgentTitle
import io.uggs.orchestrator.domain.DeliveryKind
import io.uggs.orchestrator.domain.DeliveryStatus
import io.uggs.orchestrator.domain.agentTitle
import io.uggs.orchestrator.ui.components.DeliveryGlyph
import io.uggs.orchestrator.ui.components.DeliveryTone
import io.uggs.orchestrator.ui.components.Presence
import io.uggs.orchestrator.ui.components.StatusTone
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.time.format.TextStyle
import java.util.Locale

/*
 * Words and small formats shared by the Inbox and Search rows (EN/DE from strings_inbox.xml).
 */

/** How a row names an agent: `Launch name · Task`, the session name, or the session id fallback. */
@Composable
@ReadOnlyComposable
fun agentTitleText(agent: AgentSession): String = when (val title = agentTitle(agent)) {
    is AgentTitle.Named -> title.text
    is AgentTitle.Session -> stringResource(R.string.inbox_session, title.shortId)
    AgentTitle.Unnamed -> stringResource(R.string.inbox_unnamed_session)
}

/** The launch name in front of the task, drawn at full strength while the task is muted (R1-47); null without one. */
fun agentTitleLead(agent: AgentSession): String? = (agentTitle(agent) as? AgentTitle.Named)?.lead

/** The name a row leads with: the launch name alone, as on the console; without one the whole title. */
@Composable
@ReadOnlyComposable
fun agentNameText(agent: AgentSession): String = agentTitleLead(agent) ?: agentTitleText(agent)

@Composable
@ReadOnlyComposable
fun stateWord(state: AgentState): String = stringResource(when (state) {
    AgentState.Working -> R.string.inbox_state_working
    AgentState.Ready -> R.string.inbox_state_ready
    AgentState.Busy -> R.string.inbox_state_busy
    AgentState.Sleeping -> R.string.inbox_state_sleeping
    AgentState.Offline -> R.string.inbox_state_offline
    AgentState.Ended -> R.string.inbox_state_ended
})

fun stateTone(state: AgentState): StatusTone = when (state) {
    AgentState.Working -> StatusTone.Working
    // Ready and Busy are plain words (operator rule C1): neither asks the operator to do anything.
    AgentState.Ready, AgentState.Busy -> StatusTone.Neutral
    AgentState.Sleeping, AgentState.Offline, AgentState.Ended -> StatusTone.Idle
}

/** The avatar mark of a state (pulsing ring, dot, muted outline, hollow dot, dimmed). */
fun presenceOf(state: AgentState): Presence = when (state) {
    AgentState.Working -> Presence.Working
    AgentState.Ready -> Presence.Ready
    AgentState.Busy -> Presence.Busy
    AgentState.Sleeping -> Presence.Sleeping
    AgentState.Offline -> Presence.Offline
    AgentState.Ended -> Presence.Ended
}

/** "42s", "2m 10s", "1h 05m" (EN) / "42 s", "2 Min. 10 s", "1 Std. 5 Min." (DE). */
@Composable
@ReadOnlyComposable
fun durationText(ms: Long): String {
    val seconds = (ms / 1000).coerceAtLeast(0)
    return when {
        seconds < 60 -> stringResource(R.string.inbox_duration_s, seconds.toInt())
        seconds < 3600 -> stringResource(R.string.inbox_duration_ms, (seconds / 60).toInt(), (seconds % 60).toInt())
        else -> stringResource(R.string.inbox_duration_hm, (seconds / 3600).toInt(), ((seconds % 3600) / 60).toInt())
    }
}

/** A row's time: the clock time today, the weekday within a week, else the short date. */
@Composable
@ReadOnlyComposable
fun rowTime(ms: Long?, now: Long): String? {
    if (ms == null || ms <= 0) return null
    val locale: Locale = LocalConfiguration.current.locales[0] ?: Locale.ROOT
    return rowTimeText(ms, now, locale, ZoneId.systemDefault())
}

/** The pure part of [rowTime] (unit tested). */
fun rowTimeText(ms: Long, now: Long, locale: Locale, zone: ZoneId): String {
    val at = Instant.ofEpochMilli(ms).atZone(zone)
    val today = Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
    val day: LocalDate = at.toLocalDate()
    return when {
        day == today || day.isAfter(today) -> at.format(DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withLocale(locale))
        day.isAfter(today.minusDays(7)) -> at.dayOfWeek.getDisplayName(TextStyle.SHORT, locale)
        else -> at.format(DateTimeFormatter.ofLocalizedDate(FormatStyle.SHORT).withLocale(locale))
    }
}

/** The glyph and tone of a delivery state. */
fun deliveryGlyph(kind: DeliveryKind): DeliveryGlyph = when (kind) {
    DeliveryKind.Sending, DeliveryKind.Waiting -> DeliveryGlyph.Clock
    DeliveryKind.Offline -> DeliveryGlyph.ClockOffline
    DeliveryKind.NotSentRetrying, DeliveryKind.NotSent -> DeliveryGlyph.Alert
    DeliveryKind.Queued -> DeliveryGlyph.Check
    DeliveryKind.Delivering, DeliveryKind.Retrying -> DeliveryGlyph.Arrow
    DeliveryKind.Delivered -> DeliveryGlyph.DoubleCheck
    DeliveryKind.Read -> DeliveryGlyph.DoubleCheckFilled
    DeliveryKind.Working -> DeliveryGlyph.Ring
    DeliveryKind.Replied -> DeliveryGlyph.Reply
    DeliveryKind.Withdrawn -> DeliveryGlyph.Undo
    DeliveryKind.Expired, DeliveryKind.Failed -> DeliveryGlyph.Cross
}

fun deliveryTone(kind: DeliveryKind): DeliveryTone = when (kind) {
    DeliveryKind.Read -> DeliveryTone.Read
    DeliveryKind.NotSent, DeliveryKind.Failed, DeliveryKind.Expired -> DeliveryTone.Error
    else -> DeliveryTone.Muted
}

@Composable
@ReadOnlyComposable
fun deliveryWord(status: DeliveryStatus): String = stringResource(when (status.kind) {
    DeliveryKind.Sending -> R.string.inbox_delivery_sending
    DeliveryKind.Offline -> R.string.inbox_delivery_offline
    DeliveryKind.NotSentRetrying -> R.string.inbox_delivery_retrying_local
    DeliveryKind.NotSent -> R.string.inbox_delivery_not_sent
    DeliveryKind.Queued -> R.string.inbox_delivery_queued
    DeliveryKind.Waiting -> R.string.inbox_delivery_waiting
    DeliveryKind.Delivering -> R.string.inbox_delivery_delivering
    DeliveryKind.Retrying -> R.string.inbox_delivery_retrying
    DeliveryKind.Delivered -> R.string.inbox_delivery_delivered
    DeliveryKind.Read -> R.string.inbox_delivery_read
    DeliveryKind.Working -> R.string.inbox_delivery_working
    DeliveryKind.Replied -> R.string.inbox_delivery_replied
    DeliveryKind.Withdrawn -> R.string.inbox_delivery_withdrawn
    DeliveryKind.Expired -> R.string.inbox_delivery_expired
    DeliveryKind.Failed -> R.string.inbox_delivery_failed
})

@Composable
@ReadOnlyComposable
fun unreadReplies(count: Int): String = pluralStringResource(R.plurals.inbox_unread_replies, count, count)

@Composable
@ReadOnlyComposable
fun unreadMessages(count: Int): String = pluralStringResource(R.plurals.inbox_unread_messages, count, count)

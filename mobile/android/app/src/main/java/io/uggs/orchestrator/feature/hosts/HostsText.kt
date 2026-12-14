package io.uggs.orchestrator.feature.hosts

import androidx.compose.runtime.Composable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.model.HostStatusCode
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.time.RelativeTime
import io.uggs.orchestrator.domain.AgentState
import io.uggs.orchestrator.domain.AgentTitle
import io.uggs.orchestrator.domain.HostReason
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.StatusTone
import java.text.DateFormat
import java.util.Date

/* Words, tones and glyphs of the Hosts screen (every status = glyph + word + colour). */

@Composable @ReadOnlyComposable
fun hostStatusLabel(status: HostStatusCode): String = stringResource(when (status) {
    HostStatusCode.Ready -> R.string.hosts_status_ready
    HostStatusCode.Busy -> R.string.hosts_status_busy
    HostStatusCode.SettingUp -> R.string.hosts_status_setting_up
    HostStatusCode.Offline -> R.string.hosts_status_offline
    HostStatusCode.Problem -> R.string.hosts_status_problem
    HostStatusCode.NoRemoteStart -> R.string.hosts_status_no_remote_start
    HostStatusCode.Unknown -> R.string.hosts_status_unknown
})

fun hostStatusTone(status: HostStatusCode): StatusTone = when (status) {
    // Ready and Busy are plain words (operator rule C1): nothing for the operator to do, so no colour and no tick.
    HostStatusCode.Ready -> StatusTone.Neutral
    HostStatusCode.Busy -> StatusTone.Neutral
    HostStatusCode.SettingUp -> StatusTone.Info
    // Offline is plain status (operator rule C1): the host comes back on its next run; it is never red and never counted.
    HostStatusCode.Offline -> StatusTone.Neutral
    HostStatusCode.Problem -> StatusTone.Error
    HostStatusCode.NoRemoteStart, HostStatusCode.Unknown -> StatusTone.Neutral
}

fun hostStatusIcon(status: HostStatusCode): ImageVector? = when (status) {
    HostStatusCode.Ready -> null
    HostStatusCode.Busy -> AppIcons.Clock
    HostStatusCode.SettingUp -> AppIcons.Refresh
    HostStatusCode.Offline -> AppIcons.Offline
    HostStatusCode.Problem -> AppIcons.Error
    HostStatusCode.NoRemoteStart -> AppIcons.Terminal
    HostStatusCode.Unknown -> AppIcons.Info
}

/** The row's status word: "Not installed yet" for a host never contacted (console `not-installed`), else the status. */
@Composable @ReadOnlyComposable
fun hostRowStatusLabel(row: HostRowModel): String =
    if (row.notInstalled) stringResource(R.string.hosts_status_not_installed) else hostStatusLabel(row.status)

fun hostRowStatusTone(row: HostRowModel): StatusTone = if (row.notInstalled) StatusTone.Info else hostStatusTone(row.status)

fun hostRowStatusIcon(row: HostRowModel): ImageVector? = if (row.notInstalled) AppIcons.Terminal else hostStatusIcon(row.status)

@Composable @ReadOnlyComposable
fun hostReasonText(reason: HostReason): String = stringResource(when (reason) {
    HostReason.MessagingDisabled -> R.string.hosts_reason_messaging_disabled
    HostReason.AccessBlocked -> R.string.hosts_reason_access_blocked
    HostReason.Installing -> R.string.hosts_reason_installing
    HostReason.HeartbeatExpired -> R.string.hosts_reason_heartbeat_expired
    HostReason.Reconnecting -> R.string.hosts_reason_reconnecting
    HostReason.UserMismatch -> R.string.hosts_reason_user_mismatch
    HostReason.DaemonError -> R.string.hosts_reason_daemon_error
    HostReason.NoEngine -> R.string.hosts_reason_no_engine
    HostReason.EnginesPartial -> R.string.hosts_reason_engines_partial
    HostReason.WindowClosed -> R.string.hosts_reason_window_closed
    HostReason.Busy -> R.string.hosts_reason_busy
    HostReason.Unknown -> R.string.hosts_reason_unknown
})

@Composable @ReadOnlyComposable
fun hostRepairText(reason: HostReason): String = stringResource(when (reason) {
    HostReason.MessagingDisabled -> R.string.hosts_repair_messaging_disabled
    HostReason.AccessBlocked -> R.string.hosts_repair_access_blocked
    HostReason.Installing -> R.string.hosts_repair_installing
    HostReason.HeartbeatExpired -> R.string.hosts_repair_heartbeat_expired
    HostReason.Reconnecting -> R.string.hosts_repair_reconnecting
    HostReason.UserMismatch -> R.string.hosts_repair_user_mismatch
    HostReason.DaemonError -> R.string.hosts_repair_daemon_error
    HostReason.NoEngine -> R.string.hosts_repair_no_engine
    HostReason.EnginesPartial -> R.string.hosts_repair_engines_partial
    HostReason.WindowClosed -> R.string.hosts_repair_window_closed
    HostReason.Busy -> R.string.hosts_repair_busy
    HostReason.Unknown -> R.string.hosts_repair_unknown
})

fun hostReasonTone(reason: HostReason): StatusTone = when (reason) {
    HostReason.AccessBlocked, HostReason.MessagingDisabled, HostReason.UserMismatch, HostReason.DaemonError, HostReason.NoEngine -> StatusTone.Error
    HostReason.HeartbeatExpired, HostReason.Reconnecting -> StatusTone.Idle
    HostReason.Installing -> StatusTone.Info
    HostReason.EnginesPartial, HostReason.WindowClosed -> StatusTone.Warning
    // Busy ends when the running work does (operator rule C1).
    HostReason.Busy, HostReason.Unknown -> StatusTone.Neutral
}

@Composable @ReadOnlyComposable
fun summaryPart(status: HostStatusCode, count: Int): String = stringResource(when (status) {
    HostStatusCode.Ready -> R.string.hosts_summary_ready
    HostStatusCode.Busy -> R.string.hosts_summary_busy
    HostStatusCode.SettingUp -> R.string.hosts_summary_setting_up
    HostStatusCode.NoRemoteStart -> R.string.hosts_summary_no_remote_start
    HostStatusCode.Offline -> R.string.hosts_summary_offline
    HostStatusCode.Problem -> R.string.hosts_summary_problem
    HostStatusCode.Unknown -> R.string.hosts_summary_other
}, count)

/** "14:20" in the device's short time format. */
fun clockTime(ms: Long): String = DateFormat.getTimeInstance(DateFormat.SHORT).format(Date(ms))

/** "14 min ago", "3 h ago", "2 days ago", "just now". */
@Composable @ReadOnlyComposable
fun agoText(now: Long, past: Long): String {
    val distance = RelativeTime.between(now, past)
    return when {
        !distance.past || distance.totalMinutes < 1 -> stringResource(R.string.hosts_ago_now)
        distance.days >= 2 -> stringResource(R.string.hosts_ago_days, distance.days.toInt())
        distance.totalMinutes >= 60 -> stringResource(R.string.hosts_ago_hours, (distance.totalMinutes / 60).toInt())
        else -> stringResource(R.string.hosts_ago_minutes, distance.totalMinutes.toInt())
    }
}

/** "31 min left", "2 h 5 min left". */
@Composable @ReadOnlyComposable
fun leftText(now: Long, until: Long): String {
    val minutes = ((until - now) / 60_000).coerceAtLeast(0)
    return when {
        until - now < 60_000 -> stringResource(R.string.hosts_left_soon)
        minutes < 60 -> stringResource(R.string.hosts_left_minutes, minutes.toInt())
        else -> stringResource(R.string.hosts_left_hours, (minutes / 60).toInt(), (minutes % 60).toInt())
    }
}

@Composable @ReadOnlyComposable
fun runningText(count: Int): String = pluralStringResource(R.plurals.hosts_running, count, count)

/** An action's failure in a sentence ("Couldn't change access: no connection"); never a bare HTTP status. */
@Composable @ReadOnlyComposable
fun hostsErrorText(error: AppError): String = stringResource(when {
    error is AppError.Offline || error is AppError.Tls -> R.string.hosts_error_offline
    error is AppError.Timeout -> R.string.hosts_error_timeout
    error.errorCode == "insecure_fleet_window_open" -> R.string.hosts_error_fleet_open
    error is AppError.NotFound -> R.string.hosts_error_not_found
    error is AppError.Forbidden -> R.string.hosts_error_forbidden
    (error.httpStatus ?: 0) >= 500 -> R.string.hosts_error_server
    else -> R.string.hosts_error_other
})

@Composable @ReadOnlyComposable
fun agentStateText(state: AgentState): String = stringResource(when (state) {
    AgentState.Working -> R.string.hosts_agent_working
    AgentState.Ready -> R.string.hosts_agent_ready
    AgentState.Busy -> R.string.hosts_agent_busy
    AgentState.Sleeping -> R.string.hosts_agent_sleeping
    AgentState.Offline -> R.string.hosts_agent_offline
    AgentState.Ended -> R.string.hosts_agent_ended
})

fun agentStateTone(state: AgentState): StatusTone = when (state) {
    AgentState.Working -> StatusTone.Working
    AgentState.Ready, AgentState.Busy -> StatusTone.Neutral
    AgentState.Sleeping, AgentState.Offline, AgentState.Ended -> StatusTone.Idle
}

@Composable @ReadOnlyComposable
fun agentTitleText(title: AgentTitle): String = when (title) {
    is AgentTitle.Named -> title.text
    is AgentTitle.Session -> stringResource(R.string.hosts_agent_session, title.shortId)
    AgentTitle.Unnamed -> stringResource(R.string.hosts_agent_unnamed)
}

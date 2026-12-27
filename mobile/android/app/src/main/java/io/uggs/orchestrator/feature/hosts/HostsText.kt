package io.uggs.orchestrator.feature.hosts

import androidx.compose.runtime.Composable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.model.HostStatusCode
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.time.RelativeTime
import io.uggs.orchestrator.domain.HostGroup
import io.uggs.orchestrator.domain.HostReason
import io.uggs.orchestrator.ui.components.DotState
import java.text.DateFormat
import java.util.Date

/* Words, dots and tones of Hosts: every state is a word; the dot repeats it. */

/** Whether a host is there: Online, Offline, or not installed yet (`host_state` in docs/contracts/status-terms.json). */
@Composable @ReadOnlyComposable
fun hostWord(row: HostRowModel): String = stringResource(when {
    row.notInstalled -> R.string.hosts_status_not_installed
    row.group == HostGroup.Offline -> R.string.hosts_status_offline
    else -> R.string.hosts_status_online
})

/**
 * The dot of a host: amber waits for the operator, red is broken, green is there, hollow is gone. Offline is plain status
 * (operator rule C1): the host comes back on its next run, so it is never red and never counted.
 */
fun hostDot(row: HostRowModel): DotState = when {
    row.needsYou -> DotState.Attention
    row.status == HostStatusCode.Problem -> DotState.Failed
    row.group == HostGroup.Offline -> DotState.Off
    else -> DotState.On
}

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

/** Broken until somebody repairs it. Every other reason settles by itself or with the next run (operator rule C1). */
fun needsRepair(reason: HostReason): Boolean = when (reason) {
    HostReason.AccessBlocked, HostReason.MessagingDisabled, HostReason.UserMismatch, HostReason.DaemonError, HostReason.NoEngine -> true
    else -> false
}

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

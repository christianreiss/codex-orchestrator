package io.uggs.orchestrator.domain

import io.uggs.orchestrator.core.model.Host
import io.uggs.orchestrator.core.model.HostStatusCode

/*
 * Host status and reasons (PLAN §1.4 Hosts). Reads both host shapes: the S8 fleet view carries the
 * server's `status`; the default daemon-only cards are derived with the same precedence the server uses
 * (`docs/interface-api.md` › Hosts fleet view). Replaces 0.x HostsScreen.kt `hostReason`/`defaultHostEngine`.
 */

/** Engines in the order the start sheet preselects them (0.x: Codex first). */
val ENGINE_ORDER = listOf("codex", "claude", "grok", "kimi")

/** The engine the start sheet preselects; null when the host has none. */
fun defaultHostEngine(host: Host): String? = ENGINE_ORDER.firstOrNull { it in host.engines }

/** A daemon health reason the host detail explains with a repair line. [Unknown] covers new server codes. */
enum class HostReason(val wire: String) {
    MessagingDisabled("messaging_or_api_disabled"),
    AccessBlocked("host_access_blocked"),
    Installing("installation_pending"),
    Migrating("migration_pending"),
    HeartbeatExpired("heartbeat_expired"),
    Reconnecting("reconnecting"),
    UserMismatch("service_user_mismatch"),
    DaemonError("daemon_error"),
    NoEngine("no_engine_ready"),
    EnginesPartial("engines_partially_ready"),
    WindowClosed("insecure_window_closed"),
    Busy("busy"),
    Unknown("");

    companion object {
        fun of(code: String): HostReason = entries.firstOrNull { it.wire == code && it != Unknown } ?: Unknown
    }
}

/** The reason codes of [host] in either shape (fleet `reasons`, else `health.reasons`). */
fun hostReasons(host: Host): List<HostReason> =
    (host.reasons.ifEmpty { host.health?.reasons.orEmpty() }).map(HostReason::of).distinct()

/** The one reason a host row shows, by the 0.x precedence; [HostReason.NoEngine] also when no engine is assigned. */
fun primaryHostReason(host: Host): HostReason? {
    val reasons = hostReasons(host)
    val order = listOf(HostReason.MessagingDisabled, HostReason.AccessBlocked, HostReason.Installing, HostReason.Migrating,
        HostReason.HeartbeatExpired, HostReason.Reconnecting, HostReason.UserMismatch, HostReason.DaemonError, HostReason.NoEngine)
    order.firstOrNull { it in reasons }?.let { return it }
    if (defaultHostEngine(host) == null) return HostReason.NoEngine
    if (HostReason.WindowClosed in reasons) return HostReason.WindowClosed
    if (HostReason.Busy in reasons || host.freeSlots == 0) return HostReason.Busy
    return reasons.firstOrNull { it != HostReason.Unknown && it != HostReason.EnginesPartial }
}

/**
 * The status word of a host. The fleet view's `status` wins; for the default cards (every one of them has
 * a daemon) the server's precedence is applied to the health reasons.
 */
fun hostStatus(host: Host): HostStatusCode {
    host.status?.takeIf { it != HostStatusCode.Unknown }?.let { return it }
    val reasons = hostReasons(host)
    return when {
        reasons.any { it == HostReason.AccessBlocked || it == HostReason.MessagingDisabled || it == HostReason.UserMismatch } -> HostStatusCode.Problem
        reasons.any { it == HostReason.Reconnecting || it == HostReason.HeartbeatExpired } -> HostStatusCode.Offline
        reasons.any { it == HostReason.Installing || it == HostReason.Migrating } -> HostStatusCode.SettingUp
        reasons.any { it == HostReason.DaemonError || it == HostReason.NoEngine } -> HostStatusCode.Problem
        HostReason.WindowClosed in reasons -> HostStatusCode.NoRemoteStart
        HostReason.Busy in reasons || host.freeSlots == 0 -> HostStatusCode.Busy
        host.canStart -> HostStatusCode.Ready
        else -> HostStatusCode.NoRemoteStart
    }
}

/** "Needs attention" on the Hosts screen: offline or a problem. */
fun needsAttention(host: Host): Boolean = hostStatus(host).let { it == HostStatusCode.Offline || it == HostStatusCode.Problem }

/** Ready, then busy, then the rest; alphabetical by FQDN within each group. */
val hostOrder: Comparator<Host> = compareBy<Host>({
    when (hostStatus(it)) { HostStatusCode.Ready -> 0; HostStatusCode.Busy -> 1; else -> 2 }
}, { it.fqdn.orEmpty().lowercase() }, { it.hostId })

/** The summary line ("6 ready · 1 busy · 1 offline"): counts per status, zero counts left out. */
fun hostSummary(hosts: List<Host>): Map<HostStatusCode, Int> = hosts.groupingBy(::hostStatus).eachCount()

/** A daemon session's `remote_status`. */
enum class RemoteStatus(val wire: String) {
    Queued("queued"), Running("running"), Stopping("stopping"), Idle("idle"), Waiting("waiting"),
    Unknown("unknown"), Failed("failed"), Closed("closed"), Other("");

    /** "Unknown" asks the operator to check on the host; failed and closed are final. */
    val final: Boolean get() = this == Failed || this == Closed

    companion object {
        fun of(code: String?): RemoteStatus = entries.firstOrNull { it.wire == code && it != Other } ?: Other
    }
}

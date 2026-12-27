package io.uggs.orchestrator.domain

import io.uggs.orchestrator.core.model.Host
import io.uggs.orchestrator.core.model.HostStatusCode

/*
 * Host status and reasons (Hosts). Reads both host shapes: the S8 fleet view carries the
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
    val order = listOf(HostReason.MessagingDisabled, HostReason.AccessBlocked, HostReason.Installing,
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
        reasons.any { it == HostReason.Installing } -> HostStatusCode.SettingUp
        reasons.any { it == HostReason.DaemonError || it == HostReason.NoEngine } -> HostStatusCode.Problem
        HostReason.WindowClosed in reasons -> HostStatusCode.NoRemoteStart
        HostReason.Busy in reasons || host.freeSlots == 0 -> HostStatusCode.Busy
        host.canStart -> HostStatusCode.Ready
        else -> HostStatusCode.NoRemoteStart
    }
}

/**
 * A host that was added but never made contact: the install command has not run on it yet (console `not-installed`).
 * Only the fleet view says so: a daemon-less host without a live connection is `offline`, and the server's `installed`
 * is false. A host that ran before contact times were recorded has no `last_seen_at` but is installed; only a server
 * older than `installed` leaves the missing `last_seen_at` as the evidence. It is a next step, not a failure.
 */
fun notInstalled(host: Host): Boolean =
    host.status == HostStatusCode.Offline && host.daemon == null && host.health == null &&
        (host.installed?.not() ?: host.lastSeenAt.isNullOrBlank())

/**
 * What needs the operator on Hosts is a call to action only (operator rule C1, console `hostAttention`): an access
 * request from the host waiting for an answer, or a host not installed yet. Offline, a closed access window or a daemon
 * problem repair themselves on the host's next run and show in the row's words instead.
 */
fun needsAttention(host: Host, waitingRequest: Boolean): Boolean = waitingRequest || notInstalled(host)

/**
 * The groups of the Hosts list (console `host-groups.ts`): Offline, then Online. A host not installed yet has no
 * connection, so it stands under Offline.
 */
enum class HostGroup { Offline, Online }

fun hostGroup(host: Host): HostGroup = if (hostStatus(host) == HostStatusCode.Offline) HostGroup.Offline else HostGroup.Online

/**
 * Every host, group by group. Inside a group a host with a waiting access request stands first ([waiting]; a request
 * expires), then one to install, then the rest by name; the group that holds a request comes before the other.
 */
fun hostsInOrder(hosts: List<Host>, waiting: Set<Long>): List<Host> {
    val urgent = hosts.filter { it.hostId in waiting }.mapTo(mutableSetOf(), ::hostGroup)
    return hosts.sortedWith(compareBy(
        { hostGroup(it) !in urgent }, { hostGroup(it) },
        { when { it.hostId in waiting -> 0; notInstalled(it) -> 1; else -> 2 } },
        { it.fqdn.orEmpty().lowercase() }, { it.hostId },
    ))
}

/** The Hosts badge: the hosts that need the operator ([waiting]: hosts with a live access request). */
fun hostsNeedingYou(hosts: List<Host>, waiting: Set<Long>): Int = hosts.count { needsAttention(it, it.hostId in waiting) }

/**
 * The reasons the host detail explains, each with its repair line: every known reason of the host, in the
 * row's precedence, plus "no engine" for a daemon host without any engine. Unknown codes collapse into one
 * [HostReason.Unknown] at the end ("needs a look on the host").
 */
fun detailReasons(host: Host): List<HostReason> {
    val reasons = hostReasons(host)
    val order = listOf(HostReason.AccessBlocked, HostReason.MessagingDisabled, HostReason.UserMismatch, HostReason.HeartbeatExpired,
        HostReason.Reconnecting, HostReason.DaemonError, HostReason.Installing, HostReason.NoEngine,
        HostReason.EnginesPartial, HostReason.WindowClosed, HostReason.Busy)
    val known = order.filter { it in reasons }.toMutableList()
    if (host.daemon != null && host.engines.isEmpty() && HostReason.NoEngine !in known) known += HostReason.NoEngine
    if (HostReason.Unknown in reasons) known += HostReason.Unknown
    return known
}

/** Slots of a daemon host ("2 of 4 free"); null without a daemon or when the server sent no total. */
data class HostSlots(val free: Int, val total: Int)

fun hostSlots(host: Host): HostSlots? {
    val total = host.daemon?.slotsTotal ?: return host.freeSlotsLegacy?.let { free -> host.health?.usedSlots?.let { HostSlots(free, free + it) } }
    return HostSlots((host.daemon.slotsFree ?: 0).coerceIn(0, total), total)
}

/** An insecure host's access as one value: open until a deadline (own window or the fleet window), or closed. */
data class HostAccessState(val open: Boolean, val until: Long?, val fleet: Boolean)

/**
 * The access of [host] at [now] (the fleet view's `access`); null for a
 * secure host (`access` null) and on the default cards. A lapsed deadline reads closed without an event.
 */
fun hostAccess(host: Host, now: Long): HostAccessState? {
    val access = host.access ?: return null
    val until = io.uggs.orchestrator.core.time.epochMillis(access.until)
    val open = access.open && (until == null || until > now)
    return HostAccessState(open, until?.takeIf { open }, access.fleet && open)
}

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

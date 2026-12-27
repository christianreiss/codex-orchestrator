package io.uggs.orchestrator.feature.hosts

import androidx.compose.runtime.Immutable
import io.uggs.orchestrator.core.model.AccessRequest
import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.ApprovalsSnapshot
import io.uggs.orchestrator.core.model.FleetWindow
import io.uggs.orchestrator.core.model.Host
import io.uggs.orchestrator.core.model.HostStatusCode
import io.uggs.orchestrator.core.time.epochMillis
import io.uggs.orchestrator.domain.AgentState
import io.uggs.orchestrator.domain.AgentTitle
import io.uggs.orchestrator.domain.HostAccessState
import io.uggs.orchestrator.domain.HostGroup
import io.uggs.orchestrator.domain.HostReason
import io.uggs.orchestrator.domain.HostSlots
import io.uggs.orchestrator.domain.agentState
import io.uggs.orchestrator.domain.agentTitle
import io.uggs.orchestrator.domain.detailReasons
import io.uggs.orchestrator.domain.hostAccess
import io.uggs.orchestrator.domain.hostGroup
import io.uggs.orchestrator.domain.hostSlots
import io.uggs.orchestrator.domain.hostStatus
import io.uggs.orchestrator.domain.hostsInOrder
import io.uggs.orchestrator.domain.isListed
import io.uggs.orchestrator.domain.liveApproval
import io.uggs.orchestrator.domain.liveFleetWindow
import io.uggs.orchestrator.domain.liveWindow
import io.uggs.orchestrator.domain.notInstalled
import io.uggs.orchestrator.domain.openNeed
import io.uggs.orchestrator.domain.primaryHostReason

/*
 * The Hosts page as plain data, built from the hosts, approvals and agents snapshots.
 * No Android types: unit tested on the JVM (`test/.../feature/hosts`).
 */

/** One host of the list. */
@Immutable
data class HostRowModel(
    val id: Long,
    val shortName: String,
    val fqdn: String?,
    val group: HostGroup,
    val status: HostStatusCode,
    /** The one reason the row words when no agent can start there (the host page has them all). */
    val reason: HostReason?,
    val engines: List<String>,
    val slots: HostSlots?,
    /** Agents running on the host, of every operator (`daemon.sessions_running`). */
    val running: Int?,
    val access: HostAccessState?,
    /** A live access request from this host: its button opens the request. */
    val requestId: Long?,
    val startable: Boolean,
    val daemon: Boolean,
    val lastSeenAt: Long?,
    /** Added but never contacted: the next step is the install command on the machine. */
    val notInstalled: Boolean = false,
) {
    val name: String get() = fqdn?.takeIf { it.isNotBlank() } ?: shortName

    /** A call to action (operator rule C1): a request to answer, or the install command to run. */
    val needsYou: Boolean get() = requestId != null || notInstalled

    val online: Boolean get() = group == HostGroup.Online

    /** Seen before and gone now. A host not installed yet is not offline (D-24): it waits for its install. */
    val offline: Boolean get() = group == HostGroup.Offline && !notInstalled
}

/** An open per-host access window ("until 14:20 · 31 min left"). */
@Immutable
data class WindowModel(
    val hostId: Long,
    /** Empty when the host is not listed and the window names no FQDN: the UI says "Unknown host". */
    val shortName: String,
    val fqdn: String?,
    val until: Long,
    /** A domain grant that may reopen the window when the host next asks. */
    val domainAllow: String?,
    /** The fleet window is open too: only "End access for all hosts" closes this host then. */
    val fleetCovered: Boolean,
)

@Immutable
data class HostsModel(
    /** Every host in the list's own order ([hostsInOrder]). */
    val hosts: List<HostRowModel>,
    val windows: List<WindowModel>,
    /** The fleet window's deadline while it is open. */
    val fleetWindowUntil: Long?,
) {
    val total: Int get() = hosts.size
    val needsYou: Int get() = hosts.count { it.needsYou }
    val offline: Int get() = hosts.count { it.offline }
    val online: Int get() = hosts.count { it.online }
    val empty: Boolean get() = hosts.isEmpty() && windows.isEmpty() && fleetWindowUntil == null
}

/** One of this operator's agents on a host. */
@Immutable
data class HostAgent(val agent: AgentSession, val state: AgentState, val needsYou: Boolean) {
    val id: String get() = agent.id
}

/** Everything the host page shows. */
@Immutable
data class HostDetailModel(
    val row: HostRowModel,
    val reasons: List<HostReason>,
    val defaultCwd: String?,
    val agents: List<HostAgent>,
    val window: WindowModel?,
    val secure: Boolean?,
) {
    /** It keeps the credentials itself, so it needs no open access. An older server says neither; a window for the host says it is not. */
    val trusted: Boolean get() = secure == true || (secure == null && row.access == null && window == null)

    /** Until when its access is open, whichever window opened it. */
    val openUntil: Long? get() = window?.until ?: row.access?.takeIf { it.open }?.until
}

/** "build-02.example.org" → "example.org". */
fun hostDomain(fqdn: String?): String? = fqdn?.trim()?.substringAfter('.', "")?.takeIf { it.isNotBlank() }

/** The live requests per host, soonest expiry first (the row opens the one that runs out first). */
fun requestsByHost(approvals: ApprovalsSnapshot?, now: Long): Map<Long, AccessRequest> =
    approvals?.requests.orEmpty().filter { liveApproval(it, now) && it.hostId != null }
        .sortedBy { epochMillis(it.expiresAt) ?: Long.MAX_VALUE }
        .groupBy { it.hostId!! }.mapValues { it.value.first() }

fun hostRow(host: Host, request: AccessRequest?, now: Long): HostRowModel = HostRowModel(
    id = host.hostId,
    shortName = host.displayShortName,
    fqdn = host.fqdn,
    group = hostGroup(host),
    status = hostStatus(host),
    reason = primaryHostReason(host),
    engines = host.engines.distinct(),
    slots = hostSlots(host),
    running = host.daemon?.sessionsRunning,
    access = hostAccess(host, now),
    requestId = request?.id,
    startable = host.canStart,
    daemon = host.daemon != null || host.health != null,
    lastSeenAt = epochMillis(host.lastSeenAt),
    notInstalled = notInstalled(host),
)

/**
 * The open access windows: from the approvals snapshot when the device may manage access (it carries the
 * domain grants, and fleet-window changes wake only that scope), else read-only from the hosts' `access`.
 * A lapsed deadline drops the window without waiting for an event.
 */
fun accessWindows(hosts: List<Host>, hostsFleet: FleetWindow?, approvals: ApprovalsSnapshot?, now: Long): Pair<List<WindowModel>, Long?> {
    val byId = hosts.associateBy { it.hostId }
    // The approvals snapshot wakes on fleet-window changes; the hosts view only on its next hosts change.
    val fleet = approvals?.fleetWindow ?: hostsFleet.takeIf { approvals == null }
    val fleetUntil = fleet?.takeIf { liveFleetWindow(it, now) }?.let { epochMillis(it.deadline) }
    val windows = if (approvals != null) {
        approvals.activeWindows.filter { liveWindow(it, now) }.map { window ->
            val host = byId[window.hostId]
            WindowModel(window.hostId, host?.displayShortName ?: window.fqdn?.substringBefore('.') ?: "",
                window.fqdn ?: host?.fqdn, epochMillis(window.enabledUntil)!!, window.domainAllow?.takeIf { it.isNotBlank() }, fleetUntil != null)
        }
    } else {
        hosts.mapNotNull { host ->
            val access = hostAccess(host, now)?.takeIf { it.open && !it.fleet && it.until != null } ?: return@mapNotNull null
            WindowModel(host.hostId, host.displayShortName, host.fqdn, access.until!!, null, fleetUntil != null)
        }
    }
    return windows.sortedWith(compareBy({ it.until }, { it.shortName })) to fleetUntil
}

fun buildHostsModel(hosts: List<Host>, hostsFleet: FleetWindow?, approvals: ApprovalsSnapshot?, now: Long): HostsModel {
    val requests = requestsByHost(approvals, now)
    val (windows, fleetUntil) = accessWindows(hosts, hostsFleet, approvals, now)
    return HostsModel(hostsInOrder(hosts, requests.keys).map { hostRow(it, requests[it.hostId], now) }, windows, fleetUntil)
}

/** The page of host [id]; null when the host is not (or no longer) listed. */
fun hostDetail(id: Long, hosts: List<Host>, hostsFleet: FleetWindow?, approvals: ApprovalsSnapshot?, agents: List<AgentSession>, now: Long): HostDetailModel? {
    val host = hosts.firstOrNull { it.hostId == id } ?: return null
    val request = requestsByHost(approvals, now)[id]
    val window = accessWindows(hosts, hostsFleet, approvals, now).first.firstOrNull { it.hostId == id }
    // Who needs you, who works, who is ready: the console's order.
    val mine = agents.filter { it.hostId == id && isListed(it) }.map { HostAgent(it, agentState(it, now), openNeed(it) != null) }
        .sortedWith(compareBy({ !it.needsYou }, { it.state }, { (agentTitle(it.agent) as? AgentTitle.Named)?.text.orEmpty().lowercase() }, { it.id }))
    return HostDetailModel(hostRow(host, request, now), detailReasons(host), host.defaultCwd?.takeIf { it.isNotBlank() }, mine, window, host.secure)
}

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
import io.uggs.orchestrator.domain.HostReason
import io.uggs.orchestrator.domain.HostSlots
import io.uggs.orchestrator.domain.agentState
import io.uggs.orchestrator.domain.agentTitle
import io.uggs.orchestrator.domain.attentionOrder
import io.uggs.orchestrator.domain.detailReasons
import io.uggs.orchestrator.domain.hostAccess
import io.uggs.orchestrator.domain.hostOrder
import io.uggs.orchestrator.domain.hostSlots
import io.uggs.orchestrator.domain.hostStatus
import io.uggs.orchestrator.domain.isListed
import io.uggs.orchestrator.domain.liveApproval
import io.uggs.orchestrator.domain.liveFleetWindow
import io.uggs.orchestrator.domain.liveWindow
import io.uggs.orchestrator.domain.needsAttention
import io.uggs.orchestrator.domain.notInstalled
import io.uggs.orchestrator.domain.primaryHostReason

/*
 * The Hosts screen as plain data (Hosts), built from the hosts, approvals and agents snapshots.
 * No Android types: unit tested on the JVM (`test/.../feature/hosts`).
 */

/** One host row (`HostRow`). */
@Immutable
data class HostRowModel(
    val id: Long,
    val shortName: String,
    /** The FQDN without the short name ("example.org"); null for a single-label name. */
    val domain: String?,
    val fqdn: String?,
    val status: HostStatusCode,
    /** The one reason the row words next to the status (the full list is in the detail). */
    val reason: HostReason?,
    val engines: List<String>,
    val slots: HostSlots?,
    /** Agents running on the host, of every operator (`daemon.sessions_running`). */
    val running: Int?,
    val access: HostAccessState?,
    /** A live access request from this host: the row's "Access requested" opens its sheet. */
    val requestId: Long?,
    val startable: Boolean,
    val daemon: Boolean,
    val lastSeenAt: Long?,
    /** Added but never contacted: the next step is the install command on the machine. */
    val notInstalled: Boolean = false,
)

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
    /** Counts per status in the summary order (ready, busy, setting up, no remote start, offline, problem); zero counts left out. */
    val summary: List<Pair<HostStatusCode, Int>>,
    /** Calls to action only: a waiting access request (first), or a host not installed yet. */
    val attention: List<HostRowModel>,
    /** Every other host: ready, busy and the rest, alphabetical within each group. */
    val hosts: List<HostRowModel>,
    val windows: List<WindowModel>,
    /** The fleet window's deadline while it is open. */
    val fleetWindowUntil: Long?,
) {
    val total: Int get() = attention.size + hosts.size
    val empty: Boolean get() = total == 0 && windows.isEmpty() && fleetWindowUntil == null
}

/** One of this operator's agents on a host (host detail › running agents). */
@Immutable
data class HostAgent(val id: String, val title: AgentTitle, val engine: String?, val state: AgentState, val daemon: Boolean)

/** The host detail (sheet on phones, right pane at ≥ 840 dp). */
@Immutable
data class HostDetailModel(
    val row: HostRowModel,
    val reasons: List<HostReason>,
    val defaultCwd: String?,
    val agents: List<HostAgent>,
    val window: WindowModel?,
    val secure: Boolean?,
)

val SUMMARY_ORDER = listOf(HostStatusCode.Ready, HostStatusCode.Busy, HostStatusCode.SettingUp, HostStatusCode.NoRemoteStart, HostStatusCode.Offline, HostStatusCode.Problem)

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
    domain = hostDomain(host.fqdn),
    fqdn = host.fqdn,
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
    val (problems, others) = hosts.partition { needsAttention(it, it.hostId in requests) }
    val counts = hosts.groupingBy(::hostStatus).eachCount()
    val (windows, fleetUntil) = accessWindows(hosts, hostsFleet, approvals, now)
    return HostsModel(
        summary = SUMMARY_ORDER.mapNotNull { status -> counts[status]?.takeIf { it > 0 }?.let { status to it } } +
            counts.filterKeys { it !in SUMMARY_ORDER }.map { it.key to it.value },
        attention = problems.sortedWith(attentionOrder(requests.keys)).map { hostRow(it, requests[it.hostId], now) },
        hosts = others.sortedWith(compareBy<Host> { requests[it.hostId] == null }.then(hostOrder)).map { hostRow(it, requests[it.hostId], now) },
        windows = windows,
        fleetWindowUntil = fleetUntil,
    )
}

/** The detail of host [id]; null when the host is not (or no longer) listed. */
fun hostDetail(id: Long, hosts: List<Host>, hostsFleet: FleetWindow?, approvals: ApprovalsSnapshot?, agents: List<AgentSession>, now: Long): HostDetailModel? {
    val host = hosts.firstOrNull { it.hostId == id } ?: return null
    val request = requestsByHost(approvals, now)[id]
    val window = accessWindows(hosts, hostsFleet, approvals, now).first.firstOrNull { it.hostId == id }
    val mine = agents.filter { it.hostId == id && isListed(it) }
        .map { HostAgent(it.id, agentTitle(it), it.engine, agentState(it, now), it.daemonSession) }
        .sortedWith(compareBy({ it.state.ordinal }, { (it.title as? AgentTitle.Named)?.text.orEmpty().lowercase() }))
    return HostDetailModel(hostRow(host, request, now), detailReasons(host), host.defaultCwd?.takeIf { it.isNotBlank() }, mine, window, host.secure)
}

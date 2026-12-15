package io.uggs.orchestrator.feature.hosts

import io.uggs.orchestrator.core.model.AccessRequest
import io.uggs.orchestrator.core.model.AccessWindow
import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.ApprovalsSnapshot
import io.uggs.orchestrator.core.model.FleetWindow
import io.uggs.orchestrator.core.model.Host
import io.uggs.orchestrator.core.model.HostAccess
import io.uggs.orchestrator.core.model.HostDaemon
import io.uggs.orchestrator.core.model.HostStatusCode
import io.uggs.orchestrator.domain.HostReason
import io.uggs.orchestrator.domain.hostsNeedingYou
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

class HostsModelTest {
    private val now = 1_800_000_000_000L
    private fun at(offset: Long) = Instant.ofEpochMilli(now + offset).toString()

    private val ready = Host(id = 1, fqdn = "web01.example.org", status = HostStatusCode.Ready, engines = listOf("claude"),
        daemon = HostDaemon(slotsTotal = 4, slotsFree = 2, sessionsRunning = 2, startable = true, defaultCwd = "/srv"))
    private val offline = Host(id = 2, fqdn = "db01.example.org", status = HostStatusCode.Offline, reasons = listOf("heartbeat_expired"), engines = listOf("claude"),
        daemon = HostDaemon(startable = false), lastSeenAt = at(-3_600_000))
    private val problem = Host(id = 3, fqdn = "edge.example.org", status = HostStatusCode.Problem, reasons = listOf("host_access_blocked"))
    private val legacy = Host(id = 4, fqdn = "legacy.example.org", status = HostStatusCode.NoRemoteStart, engines = listOf("codex"))
    private val windowed = Host(id = 5, fqdn = "ci.example.org", status = HostStatusCode.Ready, access = HostAccess(open = true, until = at(1_800_000)),
        daemon = HostDaemon(startable = true))

    @Test fun needsAttentionHoldsCallsToActionOnlyAndTheSummaryCountsOfflineAndOnline() {
        // Offline and a problem that repairs itself are plain status (operator rule C1): nothing needs the operator.
        val model = buildHostsModel(listOf(ready, offline, problem, legacy), null, null, now)
        assertEquals(emptyList<Long>(), model.attention.map { it.id })
        assertEquals(listOf(1L, 2L, 3L, 4L), model.hosts.map { it.id })
        // The verdict's facts: only offline hosts are offline; the rest of the four are online (the console's "3 of 4 online").
        assertEquals(1, model.offline)
        assertEquals(3, model.online)
        assertEquals(4, model.total)
        assertEquals(0, hostsNeedingYou(listOf(ready, offline, problem, legacy), emptySet()))
    }

    @Test fun aWaitingRequestLeadsThenAHostNotInstalledYet() {
        val fresh = Host(id = 6, fqdn = "new01.example.org", status = HostStatusCode.Offline)
        val asking = AccessRequest(id = 51, hostId = 1, live = true, expiresAt = at(600_000))
        val model = buildHostsModel(listOf(fresh, ready, offline), null, ApprovalsSnapshot(requests = listOf(asking)), now)
        assertEquals(listOf(1L, 6L), model.attention.map { it.id })
        assertTrue(model.attention.last().notInstalled)
        assertFalse(model.attention.first().notInstalled)
        assertEquals(listOf(2L), model.hosts.map { it.id })
        // The badge counts the same hosts as the section.
        assertEquals(2, hostsNeedingYou(listOf(fresh, ready, offline), setOf(1L)))
    }

    @Test fun offlineMeansSeenBeforeAndGoneNowNeverAHostNotInstalledYet() {
        // D-24, as the console: a host never installed is under Needs attention ("Not installed yet"), so it is
        // neither offline nor online. The summary reads "1 offline · 1 of 3 online", never "2 offline".
        val fresh = Host(id = 6, fqdn = "new01.example.org", status = HostStatusCode.Offline)
        val model = buildHostsModel(listOf(fresh, ready, offline), null, null, now)
        assertEquals(listOf(6L), model.attention.map { it.id })
        assertEquals(1, model.offline)
        assertEquals(1, model.online)
        assertEquals(3, model.total)
    }

    @Test fun aHostWithoutDaemonIsListedAndCannotStart() {
        val row = buildHostsModel(listOf(legacy), null, null, now).hosts.single()
        assertFalse(row.daemon)
        assertFalse(row.startable)
        assertEquals("example.org", row.domain)
    }

    @Test fun aLiveRequestMarksItsHostAndAnExpiredOneDoesNot() {
        val live = AccessRequest(id = 42, hostId = 3, live = true, expiresAt = at(60_000))
        val later = AccessRequest(id = 43, hostId = 3, live = true, expiresAt = at(600_000))
        val expired = AccessRequest(id = 44, hostId = 1, live = true, expiresAt = at(-1_000))
        val model = buildHostsModel(listOf(ready, problem), null, ApprovalsSnapshot(requests = listOf(later, live, expired)), now)
        assertEquals(42L, model.attention.single().requestId)
        assertNull(model.hosts.single().requestId)
    }

    @Test fun aHostWaitingForAnAccessDecisionMovesToNeedsAttention() {
        val asking = AccessRequest(id = 50, hostId = 4, live = true, expiresAt = at(600_000))
        val model = buildHostsModel(listOf(ready, legacy, windowed), null, ApprovalsSnapshot(requests = listOf(asking)), now)
        assertEquals(4L, model.attention.single().id)
        assertEquals(50L, model.attention.single().requestId)
        assertEquals(listOf(5L, 1L), model.hosts.map { it.id })
    }

    @Test fun aWindowOfAnUnlistedHostWithoutNameGetsNoRawId() {
        val approvals = ApprovalsSnapshot(activeWindows = listOf(AccessWindow(hostId = 77, enabledUntil = at(3_600_000))))
        assertEquals("", buildHostsModel(listOf(ready), null, approvals, now).windows.single().shortName)
    }

    @Test fun windowsComeFromApprovalsWhenManagedAndFromHostsOtherwise() {
        val approvals = ApprovalsSnapshot(activeWindows = listOf(
            AccessWindow(hostId = 1, fqdn = "web01.example.org", enabledUntil = at(3_600_000), domainAllow = "*.example.org"),
            AccessWindow(hostId = 2, fqdn = "db01.example.org", enabledUntil = at(-5_000)),
        ))
        val managed = buildHostsModel(listOf(ready, offline, windowed), null, approvals, now)
        assertEquals(listOf(1L), managed.windows.map { it.hostId })
        assertEquals("*.example.org", managed.windows.single().domainAllow)
        val readOnly = buildHostsModel(listOf(ready, offline, windowed), null, null, now)
        assertEquals(listOf(5L), readOnly.windows.map { it.hostId })
        assertNull(readOnly.windows.single().domainAllow)
    }

    @Test fun anOpenFleetWindowCoversEveryHostWindow() {
        val approvals = ApprovalsSnapshot(
            activeWindows = listOf(AccessWindow(hostId = 1, enabledUntil = at(3_600_000))),
            fleetWindow = FleetWindow(open = true, enabledUntil = at(1_800_000)),
        )
        val model = buildHostsModel(listOf(ready), FleetWindow(open = false), approvals, now)
        assertEquals(now + 1_800_000, model.fleetWindowUntil)
        assertTrue(model.windows.single().fleetCovered)
        // A lapsed fleet deadline reads as closed without an event.
        val lapsed = buildHostsModel(listOf(ready), null, approvals.copy(fleetWindow = FleetWindow(open = true, enabledUntil = at(-1))), now)
        assertNull(lapsed.fleetWindowUntil)
        assertFalse(lapsed.windows.single().fleetCovered)
    }

    @Test fun theDetailListsReasonsAndOnlyThisHostsListedAgents() {
        val mine = agent("a1", 2)
        val other = agent("a2", 1)
        val detail = hostDetail(2, listOf(ready, offline), null, null, listOf(mine, other), now)!!
        assertEquals(listOf(HostReason.HeartbeatExpired), detail.reasons)
        assertEquals(listOf("a1"), detail.agents.map { it.id })
        assertNull(hostDetail(99, listOf(ready), null, null, emptyList(), now))
        // A daemon host without a ready engine says so even when the server sent no reason.
        val bare = Host(id = 6, fqdn = "bare.example.org", daemon = HostDaemon(startable = false))
        assertEquals(listOf(HostReason.NoEngine), hostDetail(6, listOf(bare), null, null, emptyList(), now)!!.reasons)
    }

    private fun agent(id: String, host: Long): AgentSession = AppJson.decodeFromString(AgentSession.serializer(),
        """{"id":"$id","host_id":$host,"presence":"listening","liveness":"live","status":"active","presence_source":"connection","relay_ready":true}""")

    @Test fun anEmptyFleetIsEmpty() {
        assertTrue(buildHostsModel(emptyList(), null, null, now).empty)
        assertFalse(buildHostsModel(listOf(legacy), null, null, now).empty)
    }
}

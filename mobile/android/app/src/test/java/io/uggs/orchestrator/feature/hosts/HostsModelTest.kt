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
import io.uggs.orchestrator.domain.AgentState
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

    private fun HostsModel.ids(): List<Long> = hosts.map { it.id }
    private fun HostsModel.needing(): List<Long> = hosts.filter { it.needsYou }.map { it.id }

    @Test fun onlyCallsToActionNeedYouAndTheSentenceCountsOfflineAndOnline() {
        // Offline and a problem that repairs itself are plain status (operator rule C1): nothing needs the operator.
        val model = buildHostsModel(listOf(ready, offline, problem, legacy), null, null, now)
        assertEquals(0, model.needsYou)
        assertEquals(listOf(2L, 3L, 4L, 1L), model.ids())
        // Only the host without contact is offline; the rest of the four are online (the console's "1 of 4 offline").
        assertEquals(1, model.offline)
        assertEquals(3, model.online)
        assertEquals(4, model.total)
        assertEquals(0, hostsNeedingYou(listOf(ready, offline, problem, legacy), emptySet()))
    }

    @Test fun aWaitingRequestAndAHostNotInstalledYetNeedYou() {
        val fresh = Host(id = 6, fqdn = "new01.example.org", status = HostStatusCode.Offline)
        val asking = AccessRequest(id = 51, hostId = 1, live = true, expiresAt = at(600_000))
        val model = buildHostsModel(listOf(fresh, ready, offline), null, ApprovalsSnapshot(requests = listOf(asking)), now)
        // The group of the request comes first; under Offline the one to install stands before the one that is gone.
        assertEquals(listOf(1L, 6L, 2L), model.ids())
        assertEquals(listOf(1L, 6L), model.needing())
        assertTrue(model.hosts[1].notInstalled)
        // The badge counts the same hosts as the sentence.
        assertEquals(2, model.needsYou)
        assertEquals(2, hostsNeedingYou(listOf(fresh, ready, offline), setOf(1L)))
    }

    @Test fun offlineMeansSeenBeforeAndGoneNowNeverAHostNotInstalledYet() {
        // D-24, as the console: a host never installed is neither offline nor online. The sentence reads "1 of 3 offline".
        val fresh = Host(id = 6, fqdn = "new01.example.org", status = HostStatusCode.Offline)
        val model = buildHostsModel(listOf(fresh, ready, offline), null, null, now)
        assertEquals(listOf(6L), model.needing())
        assertEquals(1, model.offline)
        assertEquals(1, model.online)
        assertEquals(3, model.total)
    }

    @Test fun aHostWithoutDaemonIsListedAndCannotStart() {
        val row = buildHostsModel(listOf(legacy), null, null, now).hosts.single()
        assertFalse(row.daemon)
        assertFalse(row.startable)
        assertEquals("legacy.example.org", row.name)
    }

    @Test fun aLiveRequestMarksItsHostAndAnExpiredOneDoesNot() {
        val live = AccessRequest(id = 42, hostId = 3, live = true, expiresAt = at(60_000))
        val later = AccessRequest(id = 43, hostId = 3, live = true, expiresAt = at(600_000))
        val expired = AccessRequest(id = 44, hostId = 1, live = true, expiresAt = at(-1_000))
        val model = buildHostsModel(listOf(ready, problem), null, ApprovalsSnapshot(requests = listOf(later, live, expired)), now)
        assertEquals(42L, model.hosts.first { it.id == 3L }.requestId)
        assertNull(model.hosts.first { it.id == 1L }.requestId)
    }

    @Test fun aHostWaitingForAnAccessDecisionLeadsTheList() {
        val asking = AccessRequest(id = 50, hostId = 4, live = true, expiresAt = at(600_000))
        val model = buildHostsModel(listOf(ready, legacy, windowed), null, ApprovalsSnapshot(requests = listOf(asking)), now)
        assertEquals(listOf(4L, 5L, 1L), model.ids())
        assertEquals(50L, model.hosts.first().requestId)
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

    @Test fun whoNeedsYouStandsFirstAmongTheAgentsOfAHostThenWhoWorks() {
        val asking = agent("c", 1, """, "pending_prompt": {"id": "p1", "question": "Deploy now?", "options": ["Yes", "No"]}, "needs_operator": {"kind": "question", "since": "2026-10-26T08:00:00Z", "answer_mode": "any"}""")
        val working = agent("b", 1, """, "activity": {"state": "working"}""")
        val agents = hostDetail(1, listOf(ready), null, null, listOf(agent("a", 1), working, asking), now)!!.agents
        assertEquals(listOf("c", "b", "a"), agents.map { it.id })
        assertEquals(listOf(true, false, false), agents.map { it.needsYou })
        assertEquals(listOf(AgentState.Working, AgentState.Ready), agents.drop(1).map { it.state })
    }

    @Test fun aTrustedHostNeedsNoOpenAccessAndEveryOtherSaysUntilWhen() {
        val trusted = hostDetail(1, listOf(ready.copy(secure = true)), null, null, emptyList(), now)!!
        assertTrue(trusted.trusted)
        assertNull(trusted.openUntil)
        val open = hostDetail(5, listOf(windowed.copy(secure = false)), null, null, emptyList(), now)!!
        assertFalse(open.trusted)
        assertEquals(now + 1_800_000, open.openUntil)
        assertFalse("closed, but not trusted", hostDetail(5, listOf(windowed.copy(secure = false, access = HostAccess(open = false))), null, null, emptyList(), now)!!.trusted)
        // An older server names neither trust nor access: an open window for the host answers it.
        assertFalse(hostDetail(5, listOf(windowed.copy(secure = null, access = null)), null, null, emptyList(), now)!!.let { it.trusted && it.window != null })
    }

    private fun agent(id: String, host: Long, more: String = ""): AgentSession = AppJson.decodeFromString(AgentSession.serializer(),
        """{"id":"$id","host_id":$host,"presence":"listening","liveness":"live","status":"active","presence_source":"connection","relay_ready":true$more}""")

    @Test fun anEmptyFleetIsEmpty() {
        assertTrue(buildHostsModel(emptyList(), null, null, now).empty)
        assertFalse(buildHostsModel(listOf(legacy), null, null, now).empty)
    }
}

package io.uggs.orchestrator.feature.hosts

import io.uggs.orchestrator.core.model.HostStatusCode
import io.uggs.orchestrator.domain.AgentState
import io.uggs.orchestrator.domain.HostGroup
import io.uggs.orchestrator.domain.HostReason
import io.uggs.orchestrator.feature.inbox.stateTone
import io.uggs.orchestrator.ui.components.DotState
import io.uggs.orchestrator.ui.components.StatusTone
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Operator rule C1: what needs nothing from the operator is plain words, never a warning hue or a tick. */
class HostTonesTest {
    private fun row(status: HostStatusCode, group: HostGroup = HostGroup.Online, notInstalled: Boolean = false, request: Long? = null) = HostRowModel(
        id = 1, shortName = "ws01", fqdn = "ws01.example.org", group = group, status = status, reason = null, engines = emptyList(), slots = null, running = null,
        access = null, requestId = request, startable = false, daemon = false, lastSeenAt = null, notInstalled = notInstalled,
    )

    @Test fun whoIsThereIsGreenWhateverItIsDoing() {
        for (status in listOf(HostStatusCode.Ready, HostStatusCode.Busy, HostStatusCode.SettingUp, HostStatusCode.NoRemoteStart)) assertEquals(DotState.On, hostDot(row(status)))
        assertEquals(StatusTone.Neutral, stateTone(AgentState.Busy))
        assertEquals(StatusTone.Neutral, stateTone(AgentState.Ready))
    }

    @Test fun offlineIsHollowAndNeverRed() {
        assertEquals(DotState.Off, hostDot(row(HostStatusCode.Offline, HostGroup.Offline)))
        for (reason in listOf(HostReason.HeartbeatExpired, HostReason.Reconnecting, HostReason.Installing, HostReason.Busy, HostReason.EnginesPartial, HostReason.WindowClosed)) {
            assertFalse("$reason settles by itself", needsRepair(reason))
        }
    }

    @Test fun aProblemStaysRed() {
        assertEquals(DotState.Failed, hostDot(row(HostStatusCode.Problem)))
        for (reason in listOf(HostReason.AccessBlocked, HostReason.UserMismatch, HostReason.DaemonError, HostReason.NoEngine)) assertTrue(needsRepair(reason))
    }

    /** `host_state.not_installed` in docs/contracts/status-terms.json: the install command is a call to action. */
    @Test fun whatWaitsForTheOperatorIsAmber() {
        assertEquals(DotState.Attention, hostDot(row(HostStatusCode.Offline, HostGroup.Offline, notInstalled = true)))
        assertEquals(DotState.Attention, hostDot(row(HostStatusCode.Ready, request = 42)))
        val file = generateSequence(java.io.File(System.getProperty("user.dir")).absoluteFile) { it.parentFile }
            .map { java.io.File(it, "docs/contracts/status-terms.json") }.firstOrNull { it.isFile } ?: return
        val tone = kotlinx.serialization.json.Json.parseToJsonElement(file.readText()).jsonObject.getValue("groups").jsonObject
            .getValue("host_state").jsonObject.getValue("not_installed").jsonObject.getValue("tone").jsonPrimitive.content
        assertEquals("warning", tone)
    }
}

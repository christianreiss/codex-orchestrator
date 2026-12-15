package io.uggs.orchestrator.feature.hosts

import io.uggs.orchestrator.domain.AgentState
import io.uggs.orchestrator.domain.HostReason
import io.uggs.orchestrator.core.model.HostStatusCode
import io.uggs.orchestrator.core.model.PoolCode
import io.uggs.orchestrator.domain.QuotaTone
import io.uggs.orchestrator.domain.poolTone
import io.uggs.orchestrator.feature.inbox.stateTone
import io.uggs.orchestrator.ui.components.StatusTone
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** Operator rule C1: what needs nothing from the operator is plain words, never a warning hue or a tick. */
class HostTonesTest {
    @Test fun readyAndBusyAreNeutralAndReadyHasNoTick() {
        assertEquals(StatusTone.Neutral, hostStatusTone(HostStatusCode.Ready))
        assertEquals(StatusTone.Neutral, hostStatusTone(HostStatusCode.Busy))
        assertNull(hostStatusIcon(HostStatusCode.Ready))
        assertEquals(StatusTone.Neutral, hostReasonTone(HostReason.Busy))
        assertEquals(StatusTone.Neutral, agentStateTone(AgentState.Busy))
        assertEquals(StatusTone.Neutral, agentStateTone(AgentState.Ready))
        assertEquals(StatusTone.Neutral, stateTone(AgentState.Busy))
        assertEquals(StatusTone.Neutral, stateTone(AgentState.Ready))
    }

    /** `host_state.not_installed` in docs/contracts/status-terms.json: the install command is a call to action. */
    @Test fun notInstalledTakesTheContractsWarningTone() {
        val row = HostRowModel(id = 1, shortName = "ws01", domain = "example.org", fqdn = "ws01.example.org", status = HostStatusCode.Offline,
            reason = null, engines = emptyList(), slots = null, running = null, access = null, requestId = null, startable = false,
            daemon = false, lastSeenAt = null, notInstalled = true)
        assertEquals(StatusTone.Warning, hostRowStatusTone(row))
        val file = generateSequence(java.io.File(System.getProperty("user.dir")).absoluteFile) { it.parentFile }
            .map { java.io.File(it, "docs/contracts/status-terms.json") }.firstOrNull { it.isFile } ?: return
        val tone = kotlinx.serialization.json.Json.parseToJsonElement(file.readText()).jsonObject.getValue("groups").jsonObject
            .getValue("host_state").jsonObject.getValue("not_installed").jsonObject.getValue("tone").jsonPrimitive.content
        assertEquals("warning", tone)
    }

    /** Setting up and Installing end by themselves (slop 2, A-5): plain words, not the Info tone. */
    @Test fun settingUpAndInstallingArePlainWords() {
        assertEquals(StatusTone.Neutral, hostStatusTone(HostStatusCode.SettingUp))
        assertEquals(StatusTone.Neutral, hostReasonTone(HostReason.Installing))
    }

    @Test fun aProblemStaysRed() {
        assertEquals(StatusTone.Error, hostStatusTone(HostStatusCode.Problem))
    }

    @Test fun nearQuotaIsPlainInformationAndNoUsableAccountStaysRed() {
        assertEquals(QuotaTone.Neutral, poolTone(PoolCode.NearQuota))
        assertEquals(QuotaTone.Neutral, poolTone(PoolCode.PoolNearQuota))
        assertEquals(QuotaTone.Danger, poolTone(PoolCode.NoUsable))
    }
}

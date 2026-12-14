package io.uggs.orchestrator.feature.hosts

import io.uggs.orchestrator.domain.AgentState
import io.uggs.orchestrator.domain.HostReason
import io.uggs.orchestrator.core.model.HostStatusCode
import io.uggs.orchestrator.core.model.PoolCode
import io.uggs.orchestrator.domain.QuotaTone
import io.uggs.orchestrator.domain.poolTone
import io.uggs.orchestrator.feature.inbox.stateTone
import io.uggs.orchestrator.ui.components.StatusTone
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

    @Test fun aProblemStaysRed() {
        assertEquals(StatusTone.Error, hostStatusTone(HostStatusCode.Problem))
    }

    @Test fun nearQuotaIsPlainInformationAndNoUsableAccountStaysRed() {
        assertEquals(QuotaTone.Neutral, poolTone(PoolCode.NearQuota))
        assertEquals(QuotaTone.Neutral, poolTone(PoolCode.PoolNearQuota))
        assertEquals(QuotaTone.Danger, poolTone(PoolCode.NoUsable))
    }
}

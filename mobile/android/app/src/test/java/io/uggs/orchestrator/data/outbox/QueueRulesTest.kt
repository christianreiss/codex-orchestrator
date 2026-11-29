package io.uggs.orchestrator.data.outbox

import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.domain.AgentState
import io.uggs.orchestrator.domain.InboxInput
import io.uggs.orchestrator.domain.NeedsYouKind
import io.uggs.orchestrator.domain.Sendability
import io.uggs.orchestrator.domain.agentState
import io.uggs.orchestrator.domain.buildInbox
import io.uggs.orchestrator.domain.isQueueable
import io.uggs.orchestrator.domain.sendability
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Carried from 0.x QueueRulesTest: when the server holds a message for a connected agent. */
class QueueRulesTest {
    private val portal = """"receiver":{"failure":null,"sources":[{"source":"portal"}]}"""
    private fun agent(presence: String, relayReady: Boolean, extra: String = ",$portal"): AgentSession =
        AppJson.decodeFromString(AgentSession.serializer(), """{"id":"a","presence":"$presence","relay_ready":$relayReady$extra}""")

    @Test fun connectedAgentsThatDoNotTakeMessagesAreQueueable() {
        assertTrue(isQueueable(agent("working", false)))
        assertTrue(isQueueable(agent("idle", false)))
        // Ready agents send directly; offline and ended agents are neither listed nor queueable.
        assertFalse(isQueueable(agent("listening", true)))
        assertFalse(isQueueable(agent("offline", false)))
        assertFalse(isQueueable(agent("ended", false)))
        assertFalse(isQueueable(agent("working", false, ",$portal,\"read_only\":true")))
        assertEquals(Sendability.Waits, sendability(agent("working", false)))
        assertEquals(Sendability.Now, sendability(agent("listening", true)))
    }

    @Test fun failedReceiversAndRemoteDaemonSessionsDoNotQueue() {
        assertFalse(isQueueable(agent("working", false, ""","receiver":{"failure":"probe_failed"}""")))
        assertFalse(isQueueable(agent("working", false, ""","receiver":{"failure":{"code":"disconnected"}}""")))
        assertTrue(isQueueable(agent("working", false, ""","receiver":{"failure":null}""")))
        assertFalse(isQueueable(agent("working", false, ",$portal,\"daemon_session\":true,\"remote_status\":\"running\"")))
        // Without receiver state, or with the portal source closed, the server refuses: so does the app.
        assertFalse(isQueueable(agent("working", false, "")))
        assertFalse(isQueueable(agent("working", false, ""","receiver":{"failure":null,"sources":[{"source":"peer"}]}""")))
        assertTrue("plain string sources are understood", isQueueable(agent("working", false, ""","receiver":{"failure":null,"sources":["portal"]}""")))
        assertEquals(Sendability.No, sendability(agent("working", false, "")))
    }

    @Test fun queueProtocolIsReadFromMe() {
        assertEquals(1, AppJson.decodeFromString(Me.serializer(), """{"portal_queue_protocol":1}""").portalQueueProtocol)
        assertEquals(0, AppJson.decodeFromString(Me.serializer(), """{}""").portalQueueProtocol)
        assertEquals("a malformed flag is not support", 0, AppJson.decodeFromString(Me.serializer(), """{"portal_queue_protocol":null}""").portalQueueProtocol)
    }

    @Test fun rowStateNamesActivityAndNeedsYouTakesPrecedence() {
        val now = System.currentTimeMillis()
        assertEquals(AgentState.Ready, agentState(agent("listening", true), now))
        assertEquals(AgentState.Busy, agentState(agent("idle", false), now))
        assertEquals(AgentState.Working, agentState(agent("working", false), now))
        assertEquals(AgentState.Offline, agentState(agent("listening", true, ",\"liveness\":\"offline\""), now))
        // Attention moves the agent out of its section into Needs you (0.x: the Attention role won).
        val model = buildInbox(InboxInput(agents = listOf(agent("listening", true, ",\"attention\":{\"summary\":\"Check build\"}")), now = now))
        assertEquals(listOf(NeedsYouKind.Attention), model.needsYou.map { it.kind })
        assertTrue(model.ready.isEmpty())
    }
}

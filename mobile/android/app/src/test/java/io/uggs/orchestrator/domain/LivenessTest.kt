package io.uggs.orchestrator.domain

import io.uggs.orchestrator.domain.Fixtures.agent
import io.uggs.orchestrator.domain.Fixtures.at
import io.uggs.orchestrator.domain.Fixtures.now
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The 7 cases of 0.x NativeActivityTest are kept as the legacy branch (servers without the connection shape
 * and without S5 `liveness`); the connection-shape and S5 cases follow.
 */
class LivenessTest {
    /** The 0.x legacy row: listening, receiver ready, native activity "working" valid for 45 s. */
    private fun legacy(
        presence: String = "listening",
        relayReady: Boolean = true,
        state: String = "working",
        source: String = "grok-session",
        expires: String? = at(now + 45_000),
        extra: String = "",
    ): String {
        val expiry = expires?.let { ",\"expires_at\":\"$it\"" } ?: ""
        return """{"id":"a","presence":"$presence","relay_ready":$relayReady,"heartbeat_at":"${at(now)}",
            "activity":{"state":"$state","source":"$source"$expiry}$extra}"""
    }

    // ---- Legacy branch (0.x NativeActivityTest) ----

    @Test fun chatIndicatorsSeparateWorkFromReceiverReadiness() {
        assertEquals(AgentActivity.Working, activity(agent(legacy(relayReady = false)), now))
        for (state in listOf("idle", "waiting")) assertEquals(state, AgentActivity.Idle, activity(agent(legacy(relayReady = false, state = state)), now))
        for (presence in listOf("listening", "idle")) {
            assertEquals(presence, AgentActivity.Idle, activity(agent("""{"id":"a","presence":"$presence","relay_ready":false}"""), now))
        }
        assertEquals(AgentActivity.Working, activity(agent("""{"id":"a","presence":"working","relay_ready":false}"""), now))
    }

    @Test fun chatIndicatorsDoNotAdvertiseStaleOrClosedAgentsAsWorking() {
        assertEquals(AgentActivity.Unknown, activity(agent(legacy()), now + 45_000))
        assertEquals(Liveness.Offline, liveness(agent(legacy(presence = "offline"))))
        assertEquals(AgentActivity.Unknown, activity(agent(legacy(presence = "offline")), now))
        assertEquals(Liveness.Ended, liveness(agent(legacy(presence = "ended"))))
        assertEquals(AgentActivity.Unknown, activity(agent(legacy(presence = "ended")), now))
        val closedDaemon = agent(legacy(presence = "working", extra = ""","daemon_session":true,"remote_status":"closed""""))
        assertEquals(Liveness.Ended, liveness(closedDaemon))
        assertFalse(isWorking(closedDaemon, now))
        // Read-only: 0.x showed "unknown"; 1.0 classes it offline (not listed, not writable).
        val readOnly = agent(legacy(presence = "working", extra = ""","read_only":true"""))
        assertEquals(Liveness.Offline, liveness(readOnly))
        assertEquals(AgentActivity.Unknown, activity(readOnly, now))
    }

    @Test fun receiverFailureInvalidatesNativeWorkEvidence() {
        val row = agent(legacy(extra = ""","receiver":{"failure":"disconnected","heartbeat_at":"${at(now)}"}"""))
        assertEquals(AgentActivity.Unknown, activity(row, now))
        assertEquals("unknown", legacyActivity(row, now))
        val future = agent(legacy(extra = ""","receiver":{"failure":null,"heartbeat_at":"${at(now + 5_000)}"}"""))
        assertEquals("a heartbeat from the future is not evidence", AgentActivity.Unknown, activity(future, now))
    }

    @Test fun activityIsIndependentOfDelivery() {
        val ready = agent(legacy())
        assertEquals(AgentActivity.Working, activity(ready, now))
        assertTrue(isReachable(ready))
        val notReady = agent(legacy(relayReady = false))
        assertEquals(AgentActivity.Working, activity(notReady, now))
        assertFalse(isReachable(notReady))
        assertEquals("unknown", legacyActivity(notReady, now + 45_000))
    }

    @Test fun lifecycleAndLegacyRemainSupported() {
        assertEquals(AgentState.Ended, agentState(agent(legacy(presence = "ended")), now))
        val listening = agent("""{"id":"a","presence":"listening","relay_ready":true}""")
        assertNull(legacyActivity(listening, now))
        assertEquals(AgentActivity.Idle, activity(listening, now))
        assertEquals(AgentState.Ready, agentState(listening, now))
    }

    @Test fun explicitQuestionsAndUnknownValues() {
        assertEquals(AgentActivity.Unknown, activity(agent(legacy(state = "future")), now))
        val question = agent(legacy(state = "future", source = "portal-question", expires = null, extra = ""","pending_prompt":{"id":"question"}"""))
        assertEquals(AgentActivity.WaitingForYou, activity(question, now))
        assertEquals("waiting", legacyActivity(question, now))
    }

    @Test fun evidenceExpiryDoesNotInventASessionLifecycle() {
        val row = agent(legacy(extra = ""","receiver":{"failure":null,"heartbeat_at":"${at(now)}"}"""))
        assertEquals(AgentActivity.Working, activity(row, now))
        assertTrue(isReachable(row))
        // Expired evidence makes the activity unknown, never the session offline or ended.
        assertEquals(AgentActivity.Unknown, activity(row, now + 45_000))
        assertEquals(Liveness.Live, liveness(row))
        assertTrue(isReachable(row))
        val offline = agent(legacy(presence = "offline", extra = ""","receiver":{"failure":null,"heartbeat_at":"${at(now)}"}"""))
        assertEquals(AgentState.Offline, agentState(offline, now + 45_000))
        assertFalse(isReachable(offline))
    }

    // ---- Connection shape (owned control plane) and S5 liveness ----

    @Test fun connectionShapeTrustsPresenceDespiteNullExpiryAndAStaleHeartbeat() {
        // The owned snapshot reports activity.expires_at null and a receiver heartbeat that does not advance;
        // the legacy rule read that as expired and showed every agent as "unknown".
        val stale = at(now - 10 * 60_000)
        val working = agent("""{"id":"a","presence":"working","presence_source":"connection","relay_ready":false,
            "activity":{"state":"working","source":"connection","expires_at":null},"receiver":{"failure":null,"heartbeat_at":"$stale"}}""")
        assertTrue(isConnectionShape(working))
        assertEquals("unknown", legacyActivity(working, now))
        assertEquals(AgentActivity.Working, activity(working, now))
        assertEquals(AgentState.Working, agentState(working, now))

        val listening = agent("""{"id":"b","presence":"listening","presence_source":"connection","relay_ready":true,
            "activity":{"state":"idle","expires_at":null},"receiver":{"failure":null,"heartbeat_at":"$stale"}}""")
        assertEquals(AgentActivity.Idle, activity(listening, now))
        assertEquals(AgentState.Ready, agentState(listening, now))

        val asking = agent("""{"id":"c","presence":"listening","presence_source":"connection","relay_ready":true,
            "activity":{"state":"waiting","expires_at":null},"pending_prompt":{"id":"p1","question":"Deploy?"}}""")
        assertEquals(AgentActivity.WaitingForYou, activity(asking, now))
        val waitingWithoutPrompt = agent("""{"id":"d","presence":"listening","presence_source":"connection","activity":{"state":"waiting"}}""")
        assertEquals(AgentActivity.Idle, activity(waitingWithoutPrompt, now))
    }

    @Test fun serverLivenessWinsOverPresence() {
        assertEquals(Liveness.Offline, liveness(agent("""{"id":"a","presence":"listening","relay_ready":true,"liveness":"offline"}""")))
        assertEquals(Liveness.Offline, liveness(agent("""{"id":"a","presence":"listening","liveness":"live","read_only":true}""")))
        assertEquals(Liveness.Live, liveness(agent("""{"id":"a","presence":"offline","liveness":"live"}""")))
        assertEquals(Liveness.Sleeping, liveness(agent("""{"id":"a","liveness":"sleeping"}""")))
        assertEquals(Liveness.Ended, liveness(agent("""{"id":"a","presence":"listening","liveness":"ended"}""")))
        assertEquals(Liveness.Ended, liveness(agent("""{"id":"a","presence":"listening","ended_at":"2026-10-11T11:00:00Z"}""")))
        // An unknown future code falls back to presence instead of hiding the agent.
        assertEquals(Liveness.Live, liveness(agent("""{"id":"a","presence":"working","liveness":"hibernating"}""")))
        assertEquals(Liveness.Offline, liveness(agent("""{"id":"a","presence":"hibernating"}""")))
        assertEquals(Liveness.Offline, liveness(agent("""{"id":"a"}""")))
    }

    @Test fun daemonConversationsDeriveLivenessFromTheirRemoteStatus() {
        fun daemon(status: String, presence: String, relay: Boolean, extra: String = "") =
            agent("""{"id":"d","daemon_session":true,"remote_status":"$status","presence":"$presence","relay_ready":$relay$extra}""")
        assertEquals(Liveness.Sleeping, liveness(daemon("idle", "listening", true)))
        assertEquals(Liveness.Sleeping, liveness(daemon("waiting", "listening", true)))
        assertEquals("not resumable: no address or host not startable", Liveness.Offline, liveness(daemon("idle", "offline", false)))
        assertEquals(Liveness.Live, liveness(daemon("running", "working", false)))
        assertEquals(Liveness.Live, liveness(daemon("stopping", "working", false)))
        assertEquals("daemon unreachable", Liveness.Offline, liveness(daemon("queued", "offline", false)))
        for (status in listOf("closed", "failed", "unknown")) assertEquals(status, Liveness.Ended, liveness(daemon(status, "ended", false)))
        assertEquals(Liveness.Offline, liveness(daemon("running", "working", false, ""","read_only":true""")))
        // SV3 supplies the value itself.
        assertEquals(Liveness.Sleeping, liveness(daemon("idle", "listening", true, ""","liveness":"sleeping"""")))
        assertEquals(Liveness.Live, liveness(daemon("running", "working", true, ""","liveness":"live"""")))
    }

    @Test fun resumableDaemonIgnoresTheEndedBoundSessionItInherits() {
        // remote.project() spreads `...bound`: after the CLI exits, an idle resumable conversation carries the
        // Portal session's `liveness:"ended"` and `ended_at`, but it wakes on the next message.
        val sleeping = agent("""{"id":"d","daemon_session":true,"remote_status":"idle","presence":"listening","relay_ready":true,
            "liveness":"ended","ended_at":"2026-10-11T11:00:00Z","read_only":false}""")
        assertFalse(isEnded(sleeping))
        assertEquals(Liveness.Sleeping, liveness(sleeping))
        assertTrue(isListed(sleeping))
        assertEquals(Sendability.Wakes, sendability(sleeping))
        assertTrue("it wakes for its answer", takesAnswer(sleeping))
        assertEquals(AgentState.Sleeping, agentState(sleeping, now))
    }

    @Test fun sendabilityNamesHowAMessageWouldBeHandled() {
        assertEquals(Sendability.Now, sendability(agent("""{"id":"a","presence":"listening","relay_ready":true}""")))
        val busy = agent("""{"id":"a","presence":"idle","relay_ready":false,"receiver":{"failure":null,"sources":[{"source":"portal"}]}}""")
        assertEquals(Sendability.Waits, sendability(busy))
        assertFalse("a busy agent takes messages, not answers", takesAnswer(busy))
        assertEquals(AgentState.Busy, agentState(busy, now))
        val noReceiver = agent("""{"id":"a","presence":"idle","relay_ready":false}""")
        assertEquals(Sendability.No, sendability(noReceiver))
        assertEquals(AgentState.Busy, agentState(noReceiver, now))
        assertEquals(Sendability.No, sendability(agent("""{"id":"a","presence":"offline","relay_ready":true}""")))
        assertEquals(Sendability.No, sendability(agent("""{"id":"a","presence":"ended"}""")))
        assertEquals(Sendability.Wakes, sendability(agent("""{"id":"d","daemon_session":true,"remote_status":"waiting","presence":"listening","relay_ready":true}""")))
    }

    @Test fun workingSinceComesFromTheTurnStart() {
        assertEquals(now - 130_000, workingSince(agent("""{"id":"a","active_turn_started_at":"${at(now - 130_000)}"}""")))
        assertNull(workingSince(agent("""{"id":"a","active_turn_started_at":"broken"}""")))
        assertNull(workingSince(agent("""{"id":"a"}""")))
    }
}

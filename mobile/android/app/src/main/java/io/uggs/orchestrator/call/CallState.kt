package io.uggs.orchestrator.call

import androidx.compose.runtime.Immutable

/** An agent that calls, as the push and `GET /calls/current` describe it (docs/calls.md, "The app's side"). */
@Immutable
data class AgentCall(
    val id: String,
    val agentName: String,
    val engine: String?,
    val reason: String,
    /** The chat of the agent. */
    val conversation: String,
    /** When it stops ringing (epoch ms). */
    val expiresAt: Long?,
)

enum class CallPhase {
    Ringing,
    /** Answered, and the line is not up yet. */
    Connecting,
    /** The agent waits for words. */
    Listening,
    Speaking,
    /** The agent thinks or looks something up; the line stays open. */
    Working,
    /** No network; the server keeps the call for 20 seconds. */
    Reconnecting,
    Ended,
}

/** How it ended, in the words of the server; anything else is [Over]. */
enum class CallEnd(val wire: String) {
    AgentHungUp("agent_hung_up"),
    HungUp("operator_hung_up"),
    Declined("declined"),
    Missed("missed"),
    AgentSilent("agent_silent"),
    ConnectionLost("connection_lost"),
    TooLong("too_long"),
    VoiceFailed("voice_failed"),
    Stopped("stopped"),
    AnsweredElsewhere("answered_elsewhere"),
    Over("call_over");

    companion object {
        fun of(wire: String?): CallEnd = when (wire) { "call_taken" -> AnsweredElsewhere; else -> entries.firstOrNull { it.wire == wire } ?: Over }
    }
}

@Immutable
data class CallState(
    val call: AgentCall,
    val phase: CallPhase = CallPhase.Ringing,
    val muted: Boolean = false,
    val speaker: Boolean = false,
    /** An ordinary call came in between. */
    val held: Boolean = false,
    /** What the agent is saying, or said last. */
    val saying: String = "",
    /** What was understood of one's own words; it may still change while speaking. */
    val heard: String = "",
    /** When the line came up (elapsed ms of the clock), for the running time. */
    val answeredAt: Long? = null,
    val end: CallEnd? = null,
) {
    val ongoing: Boolean get() = phase != CallPhase.Ringing && phase != CallPhase.Ended
    /** Over, and nobody has to read why: it was never answered, or somebody hung up. The page closes by itself. */
    val endedQuietly: Boolean get() = phase == CallPhase.Ended && (answeredAt == null || end == CallEnd.HungUp || end == CallEnd.AgentHungUp)
}

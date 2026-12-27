package io.uggs.orchestrator.domain

import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.LivenessCode
import io.uggs.orchestrator.core.model.Presence
import io.uggs.orchestrator.core.time.epochMillis

/*
 * Whether an agent can act on a message now, and what it is doing ("Liveness").
 * Carried from 0.x NativeActivity.kt / MobileOverview.kt with the connection-shape fix: the owned
 * control plane reports `presence_source:"connection"` with `activity.expires_at:null` and a receiver
 * heartbeat that does not advance; that shape is trusted, never read as expired.
 */

/** Listing class of a conversation: only [Live] and [Sleeping] agents appear in the inbox. */
enum class Liveness { Live, Sleeping, Offline, Ended }

/** What a listed agent is doing. [WaitingForYou]: its question is open. [Unknown]: no fresh evidence. */
enum class AgentActivity { Working, Idle, WaitingForYou, Unknown }

/** Remote daemon statuses that end a conversation for good. */
private val CLOSED_REMOTE = setOf("closed", "failed", "unknown")
private val RUNNING_REMOTE = setOf("queued", "running", "stopping")
private val RESUMABLE_REMOTE = setOf("idle", "waiting")
private val LIVE_PRESENCE = setOf(Presence.Working, Presence.Listening, Presence.Idle)

/** Evidence older than this from a legacy receiver heartbeat is not trusted (0.x rule). */
const val LEGACY_RECEIVER_FRESH_MS = 45_000L

/**
 * Ended: the session finished, or its remote conversation closed. Never listed, never writable.
 * A daemon conversation is judged by its own remote status and presence only: the remote projection
 * spreads the bound Portal session (`...bound`), so a resumable conversation whose CLI exited carries the
 * bound session's `liveness:"ended"` and `ended_at` although it wakes on the next message.
 */
fun isEnded(agent: AgentSession): Boolean = if (agent.daemonSession) {
    agent.remoteStatus in CLOSED_REMOTE || agent.presence == Presence.Ended
} else {
    agent.presence == Presence.Ended || agent.liveness == LivenessCode.Ended || agent.endedAt != null
}

/** The server's connection-owned presence shape (owned control plane, Companion API 2 and late 0.x servers). */
fun isConnectionShape(agent: AgentSession): Boolean = agent.presenceSource == "connection"

/**
 * The listing class. Order: ended; then a daemon conversation by its remote status (the remote projection
 * supplies `sleeping`/`live` only from server package SV3 on, and otherwise inherits the bound Portal
 * session's value); then the server's S5 `liveness`; then the presence fallback for older servers.
 */
fun liveness(agent: AgentSession): Liveness {
    if (isEnded(agent)) return Liveness.Ended
    if (agent.daemonSession) {
        when (agent.liveness) {
            LivenessCode.Sleeping -> return Liveness.Sleeping
            LivenessCode.Live -> if (!agent.readOnly) return Liveness.Live
            else -> Unit
        }
        if (agent.readOnly) return Liveness.Offline
        // A resumable remote conversation (idle or waiting, host startable) is writable: it wakes on a message.
        if (agent.remoteStatus in RESUMABLE_REMOTE && agent.relayReady) return Liveness.Sleeping
        if (agent.remoteStatus in RUNNING_REMOTE && agent.presence in LIVE_PRESENCE) return Liveness.Live
        return Liveness.Offline
    }
    when (agent.liveness) {
        LivenessCode.Live -> return if (agent.readOnly) Liveness.Offline else Liveness.Live
        LivenessCode.Sleeping -> return Liveness.Sleeping
        LivenessCode.Offline -> return Liveness.Offline
        LivenessCode.Ended -> return Liveness.Ended
        LivenessCode.Unknown, null -> Unit
    }
    // Servers without S5: connection shape and legacy shape agree that presence decides listing.
    return if (!agent.readOnly && agent.presence in LIVE_PRESENCE) Liveness.Live else Liveness.Offline
}

/** Only live agents and sleeping daemon sessions are listed. */
fun isListed(agent: AgentSession): Boolean = liveness(agent).let { it == Liveness.Live || it == Liveness.Sleeping }

/**
 * What the agent is doing at [now] (wall-clock ms). The connection shape trusts `activity.state` and
 * `presence` as reported. The legacy shape keeps the 0.x rule: activity evidence expires at
 * `activity.expires_at`, and a failed, future or stale (≥ 45 s) receiver heartbeat makes it unknown.
 */
fun activity(agent: AgentSession, now: Long): AgentActivity {
    if (liveness(agent) != Liveness.Live && liveness(agent) != Liveness.Sleeping) return AgentActivity.Unknown
    val a = agent.activity
    if (a != null && a.source == "portal-question" && agent.pendingPrompt != null) return AgentActivity.WaitingForYou
    if (isConnectionShape(agent)) {
        return when {
            agent.presence == Presence.Working || a?.state == "working" -> AgentActivity.Working
            a?.state == "waiting" -> if (agent.pendingPrompt != null) AgentActivity.WaitingForYou else AgentActivity.Idle
            else -> AgentActivity.Idle
        }
    }
    return when (legacyActivity(agent, now)) {
        "working" -> AgentActivity.Working
        "idle" -> AgentActivity.Idle
        "waiting" -> if (agent.pendingPrompt != null) AgentActivity.WaitingForYou else AgentActivity.Idle
        "unknown" -> AgentActivity.Unknown
        else -> if (agent.presence == Presence.Working) AgentActivity.Working else AgentActivity.Idle
    }
}

fun isWorking(agent: AgentSession, now: Long): Boolean = activity(agent, now) == AgentActivity.Working

/**
 * The 0.x `nativeActivity` rule for servers without the connection shape: null without an activity
 * report, `unknown` for expired or unverifiable evidence, else the reported state.
 */
fun legacyActivity(agent: AgentSession, now: Long): String? {
    val a = agent.activity ?: return null
    if (a.source == "portal-question" && agent.pendingPrompt != null) return "waiting"
    if ((epochMillis(a.expiresAt) ?: 0) <= now) return "unknown"
    agent.receiver?.let { receiver ->
        val beat = epochMillis(receiver.heartbeatAt) ?: 0
        if (receiver.failed || beat > now || now - beat >= LEGACY_RECEIVER_FRESH_MS) return "unknown"
    }
    return a.state?.takeIf { it in setOf("working", "idle", "waiting", "unknown") } ?: "unknown"
}

/** The server's receiver readiness: the agent takes a message right now. */
fun isReachable(agent: AgentSession): Boolean = agent.relayReady && !agent.readOnly && !isEnded(agent) &&
    agent.presence != Presence.Offline && liveness(agent) != Liveness.Offline

/**
 * A connected agent that is not taking messages right now (busy, or its receiver paused) whose server
 * holds messages for it (0.x `isQueueable`): an automatic receiver exists without failure and still offers
 * the portal source. Sessions without receiver state and remote daemon sessions are not queueable.
 */
fun isQueueable(agent: AgentSession): Boolean {
    if (liveness(agent) != Liveness.Live || isReachable(agent) || agent.daemonSession) return false
    val receiver = agent.receiver ?: return false
    if (receiver.failed) return false
    return receiver.offersPortal ?: true
}

/** How a message sent now would be handled. */
enum class Sendability {
    /** Delivered at once. */
    Now,
    /** Queued on the server until the agent is free ("Busy · messages wait"). */
    Waits,
    /** A sleeping daemon conversation resumes on the message. */
    Wakes,
    /** Cannot take messages: offline, ended or read-only (the composer shows why). */
    No,
}

fun sendability(agent: AgentSession): Sendability = when (liveness(agent)) {
    Liveness.Ended, Liveness.Offline -> Sendability.No
    Liveness.Sleeping -> Sendability.Wakes
    Liveness.Live -> when {
        isReachable(agent) -> Sendability.Now
        isQueueable(agent) -> Sendability.Waits
        else -> Sendability.No
    }
}

/**
 * The agent takes an answer to its question now, or wakes for it. A busy one takes neither a button nor the answer call
 * (`agent_relay_not_ready`); a typed message waits on the server and is handed over as the answer.
 */
fun takesAnswer(agent: AgentSession): Boolean = sendability(agent).let { it == Sendability.Now || it == Sendability.Wakes }

/** The one-word state the conversation header and inbox rows show. */
enum class AgentState { Working, Ready, Busy, Sleeping, Offline, Ended }

fun agentState(agent: AgentSession, now: Long): AgentState = when (liveness(agent)) {
    Liveness.Ended -> AgentState.Ended
    Liveness.Offline -> AgentState.Offline
    Liveness.Sleeping -> AgentState.Sleeping
    Liveness.Live -> when {
        isWorking(agent, now) -> AgentState.Working
        isReachable(agent) -> AgentState.Ready
        else -> AgentState.Busy
    }
}

/** When the running turn started (S5 `active_turn_started_at`), for "Working 2m 10s"; null when unknown. */
fun workingSince(agent: AgentSession): Long? = epochMillis(agent.activeTurnStartedAt)

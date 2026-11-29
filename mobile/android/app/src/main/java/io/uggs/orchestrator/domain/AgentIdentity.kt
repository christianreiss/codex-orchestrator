package io.uggs.orchestrator.domain

import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.AccessRequest
import io.uggs.orchestrator.core.model.AccessWindow
import io.uggs.orchestrator.core.model.FleetWindow
import io.uggs.orchestrator.core.time.epochMillis

/*
 * Names and small time rules shared by every list (carried from 0.x MobileOverview.kt).
 */

/** How an agent is named; the UI words [Session] ("Session 1a2b3c4d") and [Unnamed] itself. */
sealed interface AgentTitle {
    data class Named(val text: String) : AgentTitle
    /** No name: the first 8 characters of the native or Portal session id. */
    data class Session(val shortId: String) : AgentTitle
    data object Unnamed : AgentTitle
}

/**
 * `(Launch name) Task`, else the session name, else a session id fallback (0.x `agentTitle`).
 * A task that already starts with the `(Name)` prefix is not prefixed twice.
 */
fun agentTitle(agent: AgentSession): AgentTitle {
    val name = compactSummary(agent.launchName)
    val title = compactSummary(agent.sessionName)
    if (name != null) {
        val prefix = "($name)"
        val task = compactSummary(agent.taskTitle) ?: title
        return AgentTitle.Named(compactSummary(when {
            task == null -> prefix
            task == prefix || task.startsWith("$prefix ") -> task
            else -> "$prefix $task"
        })!!)
    }
    title?.let { return AgentTitle.Named(it) }
    agent.upstreamSessionId?.trim()?.takeIf { it.isNotBlank() }?.let { return AgentTitle.Session(it.take(8)) }
    agent.id.trim().takeIf { it.isNotBlank() }?.let { return AgentTitle.Session(it.take(8)) }
    return AgentTitle.Unnamed
}

/** The host as the server names it (a blank `host` falls back to `fqdn`, as in 0.x); the UI shows its first DNS label ([hostShortName]). */
fun agentHost(agent: AgentSession?): String? = agent?.let { listOf(it.host, it.fqdn).firstNotNullOfOrNull { name -> name?.trim()?.takeIf(String::isNotBlank) } }

fun hostShortName(fqdn: String?): String? = fqdn?.trim()?.substringBefore('.')?.takeIf { it.isNotBlank() }

/** Whitespace collapsed, at most 160 Unicode characters with a trailing ellipsis; null when empty. */
fun compactSummary(value: String?, max: Int = 160): String? {
    val text = value?.replace(Regex("\\s+"), " ")?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    return if (text.codePointCount(0, text.length) > max) text.substring(0, text.offsetByCodePoints(0, max - 1)).trimEnd() + "…" else text
}

/** A pending approval is answerable while a wrapper waits for it and it has not expired (fail closed). */
fun liveApproval(request: AccessRequest, now: Long): Boolean = request.live && (epochMillis(request.expiresAt)?.let { it > now } ?: false)

/** A host window is open until its deadline; a missing or malformed deadline is closed. */
fun liveWindow(window: AccessWindow, now: Long): Boolean = epochMillis(window.enabledUntil)?.let { it > now } ?: false

fun liveFleetWindow(window: FleetWindow?, now: Long): Boolean =
    window != null && window.open && (epochMillis(window.deadline)?.let { it > now } ?: false)

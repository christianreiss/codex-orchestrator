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
    /** [text] is the whole title ("Carolina · Inbox polish"); [lead] the launch name in front of the task, if any. */
    data class Named(val text: String, val lead: String? = null) : AgentTitle
    /** No name: the first 8 characters of the native or Portal session id. */
    data class Session(val shortId: String) : AgentTitle
    data object Unnamed : AgentTitle
}

/** Between the launch name and the task in a title (R1-47, operator decision 2026-11-30). */
const val TITLE_SEPARATOR = " · "

private val PAREN_NAME = Regex("^\\(([^()]{1,80})\\)(?:\\s+(.*))?$")

/**
 * `Name · Task` (R1-47: the 0.x `(Name) Task` read like code), else the session name, else a session id fallback.
 * Fleet session names arrive as `(Name) Task`; that prefix is read as the name, never shown in brackets.
 */
fun agentTitle(agent: AgentSession): AgentTitle {
    val name = compactSummary(agent.launchName)
    val session = compactSummary(agent.sessionName)
    if (name != null) {
        val task = (compactSummary(agent.taskTitle) ?: session)?.let { stripName(it, name) }
        return if (task == null) AgentTitle.Named(name) else titled(name, task)
    }
    session?.let { raw ->
        val m = PAREN_NAME.matchEntire(raw) ?: return AgentTitle.Named(raw)
        val lead = m.groupValues[1].trim()
        val task = m.groupValues[2].trim()
        return if (task.isEmpty()) AgentTitle.Named(lead) else titled(lead, task)
    }
    agent.upstreamSessionId?.trim()?.takeIf { it.isNotBlank() }?.let { return AgentTitle.Session(it.take(8)) }
    agent.id.trim().takeIf { it.isNotBlank() }?.let { return AgentTitle.Session(it.take(8)) }
    return AgentTitle.Unnamed
}

private fun titled(name: String, task: String) = AgentTitle.Named(compactSummary("$name$TITLE_SEPARATOR$task")!!, name)

/** A task that repeats the name (`(Name) Task`, `(Name)`, `Name · Task`) loses it; null when nothing else is left. */
private fun stripName(task: String, name: String): String? {
    val rest = when {
        task == "($name)" -> ""
        task.startsWith("($name) ") -> task.removePrefix("($name) ")
        task.startsWith("$name$TITLE_SEPARATOR") -> task.removePrefix("$name$TITLE_SEPARATOR")
        else -> task
    }
    return rest.trim().takeIf { it.isNotEmpty() }
}

/** A title the server wrote (search hits, push senders): `(Name) Task` reads `Name · Task`; anything else unchanged. */
fun readableAgentTitle(raw: String?): String? {
    val text = compactSummary(raw) ?: return null
    val m = PAREN_NAME.matchEntire(text) ?: return text
    val task = m.groupValues[2].trim()
    return if (task.isEmpty()) m.groupValues[1].trim() else "${m.groupValues[1].trim()}$TITLE_SEPARATOR$task"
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

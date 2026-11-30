package io.uggs.orchestrator.domain

import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.Host
import io.uggs.orchestrator.core.model.PermissionModeRequest
import io.uggs.orchestrator.core.model.StartRequest
import io.uggs.orchestrator.core.network.AppError

/*
 * Starting, stopping and plan mode of remote (daemon) sessions. Carried from 0.x ToolsModels.kt
 * (`startBody`, `planAvailability`, `canStopSession`, `isPlanSession`, `planPromptId`); errors are
 * returned as codes for the feature to word.
 */

const val PLAN_MODE = "plan"
const val DEFAULT_MODE = "default"

/** Why the "Plan first" switch is not usable for an engine on a host. */
enum class PlanAvailability { OFFERED, ENGINE_UNSUPPORTED, HOST_UNSUPPORTED }

/** Engines whose native CLI has no plan mode at all (the server answers 422 `permission_mode_engine_unsupported`). */
val PLAN_UNSUPPORTED_ENGINES = setOf("codex", "kimi")

/** `permission_modes:{<engine>:[...]}` of a host card lists `plan` only where a start accepts it. */
fun planAvailability(host: Host, engine: String): PlanAvailability = when {
    PLAN_MODE in host.permissionModes[engine].orEmpty() -> PlanAvailability.OFFERED
    engine in PLAN_UNSUPPORTED_ENGINES -> PlanAvailability.ENGINE_UNSUPPORTED
    else -> PlanAvailability.HOST_UNSUPPORTED
}

enum class StartProblem { PLAN_NEEDS_TASK }

/** A plan-first start needs a task; without one the sheet blocks the start. */
fun planStartProblem(plan: Boolean, task: String): StartProblem? = if (plan && task.isBlank()) StartProblem.PLAN_NEEDS_TASK else null

/** Plan-mode start errors as the server reports them (422 engine unsupported, 409 daemon too old). */
enum class PlanStartError { ENGINE, HOST }

fun planStartError(status: Int, code: String?): PlanStartError? = when {
    status == 422 && code == "permission_mode_engine_unsupported" -> PlanStartError.ENGINE
    status == 409 && code == "permission_mode_unsupported" -> PlanStartError.HOST
    else -> null
}

/** The start request; `permission_mode` only for a plan-first start, `cwd` only when given. */
fun startRequest(hostId: Long, engine: String, task: String, title: String, cwd: String, plan: Boolean, clientMessageId: String): StartRequest =
    StartRequest(
        hostId = hostId, engine = engine, clientMessageId = clientMessageId, task = task.trim(), title = title.trim(),
        cwd = cwd.trim().takeIf { it.isNotEmpty() }, permissionMode = if (plan) PLAN_MODE else null,
    )

/**
 * How a failed start is handled (PLAN §1.4 Start sheet): any 4xx except 408/429 is definitive (the sheet
 * shows it and the pending start is cleared); 5xx, timeouts and lost responses leave the outcome unknown
 * ("Check again" resends the same `client_message_id`).
 */
enum class StartOutcome { DEFINITIVE, UNKNOWN }

fun startOutcome(error: AppError): StartOutcome = when (val status = error.httpStatus) {
    null -> StartOutcome.UNKNOWN
    408, 429 -> StartOutcome.UNKNOWN
    in 400..499 -> StartOutcome.DEFINITIVE
    else -> StartOutcome.UNKNOWN
}

/**
 * A refused start, by the server's code (`docs/interface-api.md` › Hosts fleet view, approvals, starts).
 * The start sheet words each one and stays open with its inputs.
 */
enum class StartError {
    /** 403 `daemon_insecure_window_closed`: an insecure host without an open access window (or inactive). */
    WindowClosed,
    /** 403 `state_engine_unavailable`: the engine is not assigned to the host or switched off fleet-wide. */
    EngineOff,
    /** 403 `daemon_disabled`: remote starts are off, timed out or fenced for a migration. */
    DaemonOff,
    /** 403 otherwise: agent messaging or the API is switched off, or this device lacks a permission. */
    NotAllowed,
    /** 404: unknown or server-owned host. */
    HostGone,
    /** 409 `daemon_unreachable`. */
    Unreachable,
    /** 409 `daemon_engine_unavailable`: the engine is not ready on the host. */
    EngineNotReady,
    /** 409 `daemon_busy`: no free slot. */
    Busy,
    /** 422 `permission_mode_engine_unsupported`. */
    PlanEngine,
    /** 409 `permission_mode_unsupported`: the host's cxx is too old for plan mode. */
    PlanHost,
    /** 422 `validation_failed` (a relative folder, a too long prompt). */
    Invalid,
    /** 409 `conflict`: the same start id was used with other details. */
    Conflict,
    /** 503 `agent_portal_disabled` / `api_disabled` (an unknown outcome by the status, but worded). */
    ServiceOff,
    Other,
}

fun startError(error: AppError): StartError {
    val code = error.errorCode
    planStartError(error.httpStatus ?: 0, code)?.let { return if (it == PlanStartError.ENGINE) StartError.PlanEngine else StartError.PlanHost }
    return when (error.httpStatus) {
        403 -> when (code) {
            "daemon_insecure_window_closed" -> StartError.WindowClosed
            "state_engine_unavailable" -> StartError.EngineOff
            "daemon_disabled" -> StartError.DaemonOff
            else -> StartError.NotAllowed
        }
        404 -> StartError.HostGone
        409 -> when (code) {
            "daemon_unreachable" -> StartError.Unreachable
            "daemon_engine_unavailable" -> StartError.EngineNotReady
            "daemon_busy" -> StartError.Busy
            "conflict" -> StartError.Conflict
            else -> StartError.Other
        }
        422 -> StartError.Invalid
        503 -> if (code == "agent_portal_disabled" || code == "api_disabled") StartError.ServiceOff else StartError.Other
        else -> StartError.Other
    }
}

/** The server's limits on a start body (`companionStartSchema`). */
const val START_TASK_MAX_CHARS = 32_768
const val START_CWD_MAX_CHARS = 1_024
const val START_TITLE_MAX_CHARS = 160

/** Why a typed folder cannot be sent; null when it is empty (the host's default) or usable. */
enum class CwdProblem { NotAbsolute, Invalid }

fun cwdProblem(cwd: String): CwdProblem? {
    val value = cwd.trim()
    return when {
        value.isEmpty() -> null
        '\u0000' in value || value.length > START_CWD_MAX_CHARS -> CwdProblem.Invalid
        !value.startsWith('/') -> CwdProblem.NotAbsolute
        else -> null
    }
}

/**
 * The title a start sends (the app always sends one, S8): the task's first line, cut at the server's 160
 * characters, or [contactTitle] (localised "Say hello") for a contact-only start.
 */
fun startTitle(task: String, contactTitle: String): String {
    val line = task.trim().lineSequence().map { it.trim() }.firstOrNull { it.isNotEmpty() }
    return (line ?: contactTitle.trim()).take(START_TITLE_MAX_CHARS)
}

/** The device-local recent folders of a host: newest first, distinct, at most [RECENT_FOLDERS]. */
fun rememberFolder(recent: List<String>, cwd: String?): List<String> {
    if (cwd.isNullOrBlank() || cwdProblem(cwd) != null) return recent
    val value = cwd.trim().trimEnd('/').ifEmpty { "/" }
    return (listOf(value) + recent.filterNot { it == value }).take(RECENT_FOLDERS)
}

const val RECENT_FOLDERS = 5

/** True for a plan-mode remote session that is still open. */
fun isPlanSession(agent: AgentSession?): Boolean = agent != null && agent.daemonSession &&
    agent.permissionMode == PLAN_MODE && agent.remoteStatus !in setOf("closed", "failed")

enum class PlanBanner { HIDDEN, WORKING, READY }

private val PLAN_APPROVE_CAPABILITIES = setOf(Capability.MESSAGING_MANAGE, Capability.PORTAL_MANAGE, Capability.PORTAL_TRANSCRIPT)

/** The banner shows for every open plan session; approving is live only while the agent is idle or waiting and the operator may resume it. */
fun planBanner(agent: AgentSession?, capabilities: Set<String>, fresh: Boolean, busy: Boolean = false): PlanBanner = when {
    !isPlanSession(agent) -> PlanBanner.HIDDEN
    fresh && !busy && agent!!.remoteStatus in setOf("idle", "waiting") && capabilities.containsAll(PLAN_APPROVE_CAPABILITIES) -> PlanBanner.READY
    else -> PlanBanner.WORKING
}

/**
 * The open question to answer with the approval, when it is the plan question: it must offer an `approve`
 * choice, because the server answers it with that value. Anything else is left open for the operator.
 */
fun planPromptId(agent: AgentSession?): String? {
    val prompt = agent?.pendingPrompt ?: return null
    val id = prompt.id.takeIf { it.isNotBlank() } ?: return null
    val values = prompt.choices.map { it.value } + prompt.options
    return id.takeIf { values.any { it.equals("approve", ignoreCase = true) } }
}

fun planApprovalRequest(clientMessageId: String, promptId: String?): PermissionModeRequest =
    PermissionModeRequest(mode = DEFAULT_MODE, clientMessageId = clientMessageId, promptId = promptId)

enum class PlanApprovalError { CONFLICT, REJECTED, FORBIDDEN, GONE }

fun planApprovalError(status: Int): PlanApprovalError? = when (status) {
    409 -> PlanApprovalError.CONFLICT
    422 -> PlanApprovalError.REJECTED
    403 -> PlanApprovalError.FORBIDDEN
    404 -> PlanApprovalError.GONE
    else -> null
}

/** One approval id per tap, kept for a retry after a lost answer and dropped after a definite one. */
class PlanApprovals(private val newId: () -> String = { java.util.UUID.randomUUID().toString() }) {
    private val ids = mutableMapOf<String, String>()
    @Synchronized fun idFor(session: String): String = ids.getOrPut(session, newId)
    @Synchronized fun settle(session: String, status: Int?) { if (status != null && status < 500) ids.remove(session) }
    @Synchronized fun done(session: String) { ids.remove(session) }
}

/** A remote session this operator started that can still be stopped (`remote_stop_protocol`). */
fun canStopSession(agent: AgentSession?, remoteStop: Boolean, capabilities: Set<String>, fresh: Boolean): Boolean =
    agent != null && remoteStop && fresh && agent.daemonSession && Capability.MESSAGING_MANAGE in capabilities &&
        agent.remoteStatus in setOf("queued", "running", "idle", "waiting")

/** Start needs messaging management plus Portal read, manage and transcript permissions (server rule). */
fun canSpawn(capabilities: Set<String>): Boolean = capabilities.containsAll(
    setOf(Capability.MESSAGING_MANAGE, Capability.PORTAL_MANAGE, Capability.PORTAL_READ, Capability.PORTAL_TRANSCRIPT))

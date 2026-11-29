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

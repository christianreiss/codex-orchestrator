package io.uggs.orchestrator.data

import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Host
import io.uggs.orchestrator.core.model.PermissionModeRequest
import io.uggs.orchestrator.core.model.PermissionModeResponse
import io.uggs.orchestrator.core.model.StartRequest
import io.uggs.orchestrator.core.model.StartResponse
import io.uggs.orchestrator.core.model.StopResponse
import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.Endpoints
import io.uggs.orchestrator.core.network.Idempotency
import io.uggs.orchestrator.core.store.EncryptedFileStore
import io.uggs.orchestrator.core.time.Clock
import io.uggs.orchestrator.domain.PendingStartInfo
import io.uggs.orchestrator.domain.StartOutcome
import io.uggs.orchestrator.domain.planApprovalRequest
import io.uggs.orchestrator.domain.startOutcome
import io.uggs.orchestrator.domain.startRequest
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

/** A start the server has not confirmed. */
@Serializable
data class PendingStart(
    @SerialName("client_message_id") val clientMessageId: String,
    val request: StartRequest,
    @SerialName("host_name") val hostName: String? = null,
    /** Wall-clock ms of the first attempt. */
    @SerialName("created_at") val createdAt: Long? = null,
    /** True while a request is in flight; false: the outcome is unknown ("Check again / Discard"). */
    val sending: Boolean = false,
) {
    fun info() = PendingStartInfo(clientMessageId, request.hostId, hostName, request.engine, createdAt)
}

@Serializable
private data class PendingStartsFile(val version: Int = 1, val owner: String = "", val starts: List<PendingStart> = emptyList())

sealed interface StartResult {
    data class Started(val response: StartResponse) : StartResult
    /** Definitive (any 4xx except 408/429): the start did not happen and is forgotten; the sheet shows [error]. */
    data class Rejected(val error: AppError) : StartResult
    /** 5xx, timeout, lost answer: it may have started. It stays pending until "Check again" or "Discard". */
    data class Unknown(val error: AppError) : StartResult
}

/**
 * Remote starts (`POST /daemon-sessions`, the plan's `/start`), stops and the plan approval of daemon
 * sessions. A start is persisted (encrypted, per pairing) before the request; "Check again" resends the
 * same `client_message_id`, which the server answers with the original operation (S8 replay).
 *
 * Deviation from PLAN §2.5: starts are not automatic outbox retries. A start that silently fires minutes
 * later surprises the operator, so an unknown outcome waits for "Check again" exactly as 0.x did.
 */
class StartRepository(
    private val api: ApiClient,
    private val file: EncryptedFileStore,
    private val owner: String,
    private val clock: Clock,
) {
    private val lock = Mutex()
    private val state = MutableStateFlow(restore())
    /** Unconfirmed starts, oldest first. */
    val pendingStarts: StateFlow<List<PendingStart>> = state.asStateFlow()
    /** The inbox's "may not have gone through" rows. */
    val unknownStarts: List<PendingStartInfo> get() = state.value.filter { !it.sending }.map { it.info() }

    private fun restore(): List<PendingStart> {
        val saved = runCatching { file.read()?.let { AppJson.decodeFromString(PendingStartsFile.serializer(), it) } }.getOrNull()
        // A start that was in flight when the process died has an unknown outcome now.
        return saved?.takeIf { it.version == 1 && it.owner == owner }?.starts.orEmpty().map { it.copy(sending = false) }
    }

    private fun persist(starts: List<PendingStart>) {
        state.value = starts
        file.write(if (starts.isEmpty()) null else AppJson.encodeToString(PendingStartsFile.serializer(), PendingStartsFile(owner = owner, starts = starts)))
    }

    /** Moves the 0.x pending start (`ConnectionStore.pending_start`) over once; it becomes an unknown outcome. */
    suspend fun migrateLegacy(body: JsonObject?, clear: () -> Unit) = lock.withLock {
        val request = body?.let { runCatching { AppJson.decodeFromJsonElement(StartRequest.serializer(), it) }.getOrNull() }
        if (request != null && request.clientMessageId.isNotBlank() && state.value.none { it.clientMessageId == request.clientMessageId })
            persist(state.value + PendingStart(request.clientMessageId, request, null, null, sending = false))
        if (body != null) clear()
    }

    /** Starts [engine] on [host]; persisted first, so a crash or lost answer leaves a "Check again" row. */
    suspend fun start(host: Host, engine: String, task: String, title: String, cwd: String, plan: Boolean): StartResult {
        val id = Idempotency.newKey()
        val pending = PendingStart(id, startRequest(host.hostId, engine, task, title, cwd, plan, id), host.displayShortName, clock.now(), sending = true)
        lock.withLock { persist(state.value + pending) }
        return send(pending)
    }

    /** Resends an unknown start with the same `client_message_id`; null when it is unknown or already in flight. */
    suspend fun checkAgain(clientMessageId: String): StartResult? {
        val pending = lock.withLock {
            val current = state.value.firstOrNull { it.clientMessageId == clientMessageId && !it.sending } ?: return null
            persist(state.value.map { if (it.clientMessageId == clientMessageId) it.copy(sending = true) else it })
            current
        }
        return send(pending)
    }

    /** "Discard": forgets the pending start (it may still have started on the host). */
    suspend fun discard(clientMessageId: String) = lock.withLock { persist(state.value.filterNot { it.clientMessageId == clientMessageId }) }

    private suspend fun send(pending: PendingStart): StartResult {
        val answer = api.send("POST", Endpoints.START, pending.request, StartRequest.serializer(), StartResponse.serializer(), idempotencyKey = pending.clientMessageId)
        val result = when (answer) {
            is ApiResult.Ok -> StartResult.Started(answer.value)
            is ApiResult.Err -> if (startOutcome(answer.error) == StartOutcome.DEFINITIVE) StartResult.Rejected(answer.error) else StartResult.Unknown(answer.error)
        }
        lock.withLock {
            persist(when (result) {
                is StartResult.Unknown -> state.value.map { if (it.clientMessageId == pending.clientMessageId) it.copy(sending = false) else it }
                else -> state.value.filterNot { it.clientMessageId == pending.clientMessageId }
            })
        }
        return result
    }

    /** Stops an own daemon session (`remote_stop_protocol`). */
    suspend fun stop(session: String, idempotencyKey: String): ApiResult<StopResponse> =
        api.send("POST", Endpoints.stop(session), JsonObject(emptyMap()), JsonObject.serializer(), StopResponse.serializer(), idempotencyKey)

    /**
     * "Approve plan": switches a plan session to the default mode and answers the plan question [promptId]
     * with `approve` ([io.uggs.orchestrator.domain.PlanApprovals] keeps [clientMessageId] across a retry).
     */
    suspend fun approvePlan(session: String, clientMessageId: String, promptId: String?): ApiResult<PermissionModeResponse> =
        api.send("POST", Endpoints.permissionMode(session), planApprovalRequest(clientMessageId, promptId), PermissionModeRequest.serializer(),
            PermissionModeResponse.serializer(), idempotencyKey = clientMessageId)

    /** Sign-out: the file goes with the pairing. */
    suspend fun clear() = lock.withLock { persist(emptyList()) }

    companion object {
        const val FILE = "pending-starts.bin"
        const val MAX_BYTES = 256 * 1024
    }
}

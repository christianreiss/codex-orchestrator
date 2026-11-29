package io.uggs.orchestrator.data

import io.uggs.orchestrator.core.model.ApprovalsSnapshot
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.DecisionRequest
import io.uggs.orchestrator.core.model.DecisionResponse
import io.uggs.orchestrator.core.model.FleetCloseResponse
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.model.WindowResponse
import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.AppException
import io.uggs.orchestrator.core.network.Endpoints
import io.uggs.orchestrator.core.network.errorOrNull
import kotlinx.coroutines.flow.StateFlow

/**
 * Host-access approvals and access windows (`hosts.activate_insecure`). A decided request disappears
 * at once (the decision is final on the server; a lost answer is retried with the same key and the
 * server answers the replay), then the list is re-read.
 */
class ApprovalsRepository(
    private val api: ApiClient,
    private val me: () -> Me?,
    clock: () -> Long,
) {
    private val resource = RefreshingResource(clock) { load() }
    val snapshot: StateFlow<Resource<ApprovalsSnapshot>> = resource.flow

    suspend fun refresh(reason: RefreshReason) = resource.refresh(reason)

    private suspend fun load(): Result<ApprovalsSnapshot> {
        val me = me() ?: return Result.failure(AppException(AppError.Local(IllegalStateException("no /me yet"))))
        if (!me.can(Capability.HOSTS_ACCESS)) return Result.success(ApprovalsSnapshot())
        return when (val answer = api.get(Endpoints.APPROVALS, ApprovalsSnapshot.serializer())) {
            is ApiResult.Ok -> Result.success(answer.value)
            is ApiResult.Err -> if (answer.error is AppError.Forbidden) Result.success(ApprovalsSnapshot()) else Result.failure(AppException(answer.error))
        }
    }

    /**
     * Approves request [id] for [durationMinutes] (null: the server default, 480). [idempotencyKey] is
     * created once per tap and reused when the operator retries after a lost answer.
     */
    suspend fun approve(id: Long, durationMinutes: Int?, idempotencyKey: String): ApiResult<DecisionResponse> =
        decide(Endpoints.approve(id), id, durationMinutes, idempotencyKey)

    suspend fun deny(id: Long, idempotencyKey: String): ApiResult<DecisionResponse> = decide(Endpoints.deny(id), id, null, idempotencyKey)

    private suspend fun decide(path: String, id: Long, minutes: Int?, key: String): ApiResult<DecisionResponse> {
        val result = api.send("POST", path, DecisionRequest(minutes), DecisionRequest.serializer(), DecisionResponse.serializer(), key)
        // Gone (404) or already decided (409) means the request is no longer pending either.
        if (result is ApiResult.Ok || result.errorOrNull() is AppError.NotFound || result.errorOrNull() is AppError.Conflict)
            resource.update { s -> s.copy(requests = s.requests.filterNot { it.id == id }) }
        refresh(RefreshReason.Action)
        return result
    }

    /** Opens or extends one host's window ("Extend +1 h"); an open window is extended from its deadline. */
    suspend fun enableWindow(hostId: Long, durationMinutes: Int?): ApiResult<WindowResponse> {
        val result = api.send("POST", Endpoints.enableWindow(hostId), DecisionRequest(durationMinutes), DecisionRequest.serializer(), WindowResponse.serializer())
        refresh(RefreshReason.Action)
        return result
    }

    /** Ends one host's window; 409 `insecure_fleet_window_open` while the fleet window covers it. */
    suspend fun disableWindow(hostId: Long): ApiResult<WindowResponse> {
        val result = api.post<Map<String, String>, WindowResponse>(Endpoints.disableWindow(hostId), emptyMap())
        if (result is ApiResult.Ok) resource.update { s -> s.copy(activeWindows = s.activeWindows.filterNot { it.hostId == hostId }) }
        refresh(RefreshReason.Action)
        return result
    }

    /** "End access for all hosts". */
    suspend fun closeFleetWindow(): ApiResult<FleetCloseResponse> {
        val result = api.post<Map<String, String>, FleetCloseResponse>(Endpoints.CLOSE_FLEET_WINDOW, emptyMap())
        refresh(RefreshReason.Action)
        return result
    }

    fun reset() = resource.reset()
}

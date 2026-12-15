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
 * at once (the decision is final on the server), then the list is re-read. A lost answer is retried
 * with the same key, but the server does not replay a decision: the retry meets 409 when the first
 * attempt went through (see [decide]).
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
        decide(Endpoints.approve(id), id, durationMinutes, idempotencyKey, allow = true)

    suspend fun deny(id: Long, idempotencyKey: String): ApiResult<DecisionResponse> = decide(Endpoints.deny(id), id, null, idempotencyKey, allow = false)

    /**
     * The request's host per decision key sent without a definitive answer: a key sent again is a retry after a lost
     * answer. A definitive answer (done, gone, already decided) forgets the key.
     */
    private val attempts = mutableMapOf<String, Long?>()

    private suspend fun decide(path: String, id: Long, minutes: Int?, key: String, allow: Boolean): ApiResult<DecisionResponse> {
        val (retry, hostId) = synchronized(attempts) {
            val retry = key in attempts
            if (!retry) attempts[key] = snapshot.value.data?.requests?.firstOrNull { it.id == id }?.hostId
            retry to attempts[key]
        }
        val result = api.send("POST", path, DecisionRequest(minutes), DecisionRequest.serializer(), DecisionResponse.serializer(), key)
        // Gone (404) or already decided (409) means the request is no longer pending either.
        if (result is ApiResult.Ok || result.errorOrNull() is AppError.NotFound || result.errorOrNull() is AppError.Conflict) {
            resource.update { s -> s.copy(requests = s.requests.filterNot { it.id == id }) }
            synchronized(attempts) { attempts.remove(key) }
        }
        refresh(RefreshReason.Action)
        // A retried Allow that meets 409 while a fresh list shows the host's window open went through the first
        // time: report it as this device's decision, with the window's deadline. A Deny leaves nothing to prove it.
        if (allow && retry && hostId != null && result.errorOrNull() is AppError.Conflict) {
            val fresh = snapshot.value.takeIf { it.error == null }?.data
            fresh?.activeWindows?.firstOrNull { it.hostId == hostId }?.let { window ->
                return ApiResult.Ok(DecisionResponse(requestId = id, decision = "approve", enabledUntil = window.enabledUntil))
            }
        }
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

package io.uggs.orchestrator.data

import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.HostsSnapshot
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.AppException
import io.uggs.orchestrator.core.network.Endpoints
import kotlinx.coroutines.flow.StateFlow

/** The hosts list and whether it is the S8 fleet view (every visible host) or the daemon-only cards. */
data class HostsData(val snapshot: HostsSnapshot, val fleet: Boolean)

/**
 * `GET /hosts` (`admin.read`). With `/me.hosts_fleet_protocol >= 1` the S8 fleet view (`view=fleet`);
 * otherwise the default daemon-only cards, which [io.uggs.orchestrator.domain.hostStatus] reads too.
 */
class HostsRepository(
    private val api: ApiClient,
    private val me: () -> Me?,
    clock: () -> Long,
) {
    private val resource = RefreshingResource(clock) { load() }
    val hosts: StateFlow<Resource<HostsData>> = resource.flow

    suspend fun refresh(reason: RefreshReason) = resource.refresh(reason)

    private suspend fun load(): Result<HostsData> {
        val me = me() ?: return Result.failure(AppException(AppError.Local(IllegalStateException("no /me yet"))))
        val fleet = (me.hostsFleetProtocol ?: 0) >= 1
        if (!me.can(Capability.ADMIN_READ)) return Result.success(HostsData(HostsSnapshot(), fleet))
        return when (val answer = api.get(Endpoints.hosts(fleet), HostsSnapshot.serializer())) {
            is ApiResult.Ok -> Result.success(HostsData(answer.value, fleet))
            is ApiResult.Err -> if (answer.error is AppError.Forbidden) Result.success(HostsData(HostsSnapshot(), fleet)) else Result.failure(AppException(answer.error))
        }
    }

    /**
     * The daemon cards of the default view (`GET /hosts` without `view`) for the start sheet: only they carry
     * the engines ready on each daemon and the `permission_modes` a start accepts (the fleet view lists the
     * engines assigned to a host, not the ready ones). Read once per open sheet, never cached here.
     */
    suspend fun startCards(): ApiResult<HostsSnapshot> = api.get(Endpoints.hosts(fleet = false), HostsSnapshot.serializer())

    fun reset() = resource.reset()
}

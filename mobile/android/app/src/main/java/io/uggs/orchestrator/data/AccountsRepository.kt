package io.uggs.orchestrator.data

import io.uggs.orchestrator.core.model.AccountsSnapshot
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.AppException
import io.uggs.orchestrator.core.network.Endpoints
import io.uggs.orchestrator.domain.AccountAttention
import kotlinx.coroutines.flow.StateFlow

/** The Quotas screen data; [supported] is false on a server without `/accounts` (S9). */
data class AccountsData(val snapshot: AccountsSnapshot, val supported: Boolean)

/**
 * `GET /accounts` (S9; `admin.read` + `auth.read_metadata`). The route is read even while
 * `/me.accounts_protocol` is still 0 (the flag flips with the consolidation package), and a 404 marks
 * the server as not supporting it.
 */
class AccountsRepository(
    private val api: ApiClient,
    private val me: () -> Me?,
    clock: () -> Long,
) {
    private val resource = RefreshingResource(clock) { load() }
    val accounts: StateFlow<Resource<AccountsData>> = resource.flow

    suspend fun refresh(reason: RefreshReason) = resource.refresh(reason)

    private suspend fun load(): Result<AccountsData> {
        val me = me() ?: return Result.failure(AppException(AppError.Local(IllegalStateException("no /me yet"))))
        if (!me.canAll(Capability.ADMIN_READ, Capability.AUTH_READ_METADATA)) return Result.success(AccountsData(AccountsSnapshot(), true))
        return when (val answer = api.get(Endpoints.ACCOUNTS, AccountsSnapshot.serializer())) {
            is ApiResult.Ok -> Result.success(AccountsData(answer.value, true))
            is ApiResult.Err -> when (answer.error) {
                is AppError.NotFound -> Result.success(AccountsData(AccountsSnapshot(), false))
                is AppError.Forbidden -> Result.success(AccountsData(AccountsSnapshot(), true))
                else -> Result.failure(AppException(answer.error))
            }
        }
    }

    fun reset() = resource.reset()

    companion object {
        /** Accounts whose login needs the operator (`login.sign_in`), for the inbox's Needs you. */
        fun signIns(snapshot: AccountsSnapshot?): List<AccountAttention> = snapshot?.engines.orEmpty().flatMap { engine ->
            engine.accounts.filter { it.login?.signIn == true }.map { AccountAttention(engine.engine, it.id, it.label ?: it.name ?: it.email) }
        }
    }
}

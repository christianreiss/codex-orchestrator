package io.uggs.orchestrator.data

import io.uggs.orchestrator.core.model.Account
import io.uggs.orchestrator.core.model.AccountPatchRequest
import io.uggs.orchestrator.core.model.AccountPatchResponse
import io.uggs.orchestrator.core.model.AccountsSnapshot
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.DrainRequest
import io.uggs.orchestrator.core.model.DrainResponse
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.model.QuotaPolicy
import io.uggs.orchestrator.core.model.QuotaPolicyResponse
import io.uggs.orchestrator.core.model.VerifyResponse
import io.uggs.orchestrator.core.model.quotaPolicyBody
import kotlinx.serialization.json.JsonObject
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

    /**
     * Pauses or resumes ([state] `paused`/`enabled`) and/or sets the reserve of account [id]. Each write
     * carries the caller's [idempotencyKey], created once per intent and kept across retries. The change shows
     * at once, then the accounts are read again (the server judges pools and drains).
     */
    suspend fun patch(id: Long, state: String?, reservePercent: Int?, idempotencyKey: String): ApiResult<AccountPatchResponse> {
        val result = api.send("PATCH", Endpoints.account(id), AccountPatchRequest(state, reservePercent), AccountPatchRequest.serializer(), AccountPatchResponse.serializer(), idempotencyKey)
        if (result is ApiResult.Ok) updateAccount(id) { it.copy(state = state ?: it.state, reserveConfiguredPercent = reservePercent ?: it.reserveConfiguredPercent) }
        refresh(RefreshReason.Action)
        return result
    }

    /** Starts or changes the drain of [id]; a drain on another account of the engine ends ([DrainResponse.superseded]). */
    suspend fun startDrain(id: Long, targetPercent: Int, overdrive: Boolean, idempotencyKey: String): ApiResult<DrainResponse> {
        val result = api.send("POST", Endpoints.accountDrain(id), DrainRequest(targetPercent, overdrive), DrainRequest.serializer(), DrainResponse.serializer(), idempotencyKey)
        if (result is ApiResult.Ok) {
            val ended = result.value.superseded.map { it.accountId }.toSet()
            updateAll { account -> if (account.id == id) account.copy(drain = result.value.drain) else if (account.id in ended) account.copy(drain = null) else account }
        }
        refresh(RefreshReason.Action)
        return result
    }

    suspend fun stopDrain(id: Long, idempotencyKey: String): ApiResult<DrainResponse> {
        val result = api.delete(Endpoints.accountDrain(id), DrainResponse.serializer(), idempotencyKey)
        if (result is ApiResult.Ok) updateAccount(id) { it.copy(drain = null) }
        refresh(RefreshReason.Action)
        return result
    }

    /** Runs the sign-in check now; the server may take up to 25 s, so this call waits up to [VERIFY_TIMEOUT_SECONDS]. */
    suspend fun verify(id: Long, idempotencyKey: String): ApiResult<VerifyResponse> {
        val result = api.send("POST", Endpoints.accountVerify(id), JsonObject(emptyMap()), JsonObject.serializer(), VerifyResponse.serializer(), idempotencyKey, VERIFY_TIMEOUT_SECONDS)
        refresh(RefreshReason.Action)
        return result
    }

    suspend fun quotaPolicy(id: Long): ApiResult<QuotaPolicyResponse> = api.get(Endpoints.accountQuotaPolicy(id), QuotaPolicyResponse.serializer())

    /** Saves [policy] for [id]; null means "use the engine defaults". */
    suspend fun setQuotaPolicy(id: Long, policy: QuotaPolicy?, idempotencyKey: String): ApiResult<QuotaPolicyResponse> {
        val result = api.send("PUT", Endpoints.accountQuotaPolicy(id), quotaPolicyBody(policy), JsonObject.serializer(), QuotaPolicyResponse.serializer(), idempotencyKey)
        if (result is ApiResult.Ok) updateAccount(id) { it.copy(unlimited = result.value.effective.unlimited) }
        refresh(RefreshReason.Action)
        return result
    }

    private fun updateAccount(id: Long, change: (Account) -> Account) = updateAll { if (it.id == id) change(it) else it }

    private fun updateAll(change: (Account) -> Account) = resource.update { data ->
        data.copy(snapshot = data.snapshot.copy(engines = data.snapshot.engines.map { engine -> engine.copy(accounts = engine.accounts.map(change)) }))
    }

    fun reset() = resource.reset()

    companion object {
        const val VERIFY_TIMEOUT_SECONDS = 45

        /** Accounts whose login needs the operator (`login.sign_in`), for the inbox's Needs you. */
        fun signIns(snapshot: AccountsSnapshot?): List<AccountAttention> = snapshot?.engines.orEmpty().flatMap { engine ->
            engine.accounts.filter { it.login?.signIn == true }.map { AccountAttention(engine.engine, it.id, it.label ?: it.name ?: it.email) }
        }
    }
}

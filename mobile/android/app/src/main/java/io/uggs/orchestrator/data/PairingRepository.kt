package io.uggs.orchestrator.data

import io.uggs.orchestrator.core.model.PairRequest
import io.uggs.orchestrator.core.model.PairResponse
import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.UserCaTrust
import io.uggs.orchestrator.core.store.Connection
import io.uggs.orchestrator.core.store.ConnectionStore
import okhttp3.OkHttpClient

/**
 * Exchanges a one-time pairing token for a device credential (`POST /pair`, unauthenticated) and stores
 * the pairing. 400 `pairing_invalid` means the code expired or was used.
 */
class PairingRepository(private val http: OkHttpClient, private val store: ConnectionStore) {
    suspend fun pair(server: String, pairingToken: String, deviceName: String, trustUserCa: Boolean = false): ApiResult<Connection> {
        val client = ApiClient(server, null, if (trustUserCa) UserCaTrust.clientWithUserCas(http) else http)
        return when (val answer = client.post<PairRequest, PairResponse>(io.uggs.orchestrator.core.network.Endpoints.PAIR, PairRequest(pairingToken, deviceName.trim().take(100)))) {
            is ApiResult.Err -> answer
            is ApiResult.Ok -> {
                val token = answer.value.token?.takeIf { it.isNotBlank() }
                val device = answer.value.deviceId?.takeIf { it.isNotBlank() }
                if (token == null || device == null) return ApiResult.Err(AppError.Local(IllegalStateException("incomplete pairing answer")))
                val connection = Connection(server.trimEnd('/'), token, device, answer.value.firebase, trustUserCa)
                try { store.save(connection) } catch (e: Exception) { return ApiResult.Err(AppError.Local(e)) }
                ApiResult.Ok(connection)
            }
        }
    }
}

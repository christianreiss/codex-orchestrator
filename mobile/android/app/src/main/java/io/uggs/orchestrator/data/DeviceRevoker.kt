package io.uggs.orchestrator.data

import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.FailureKind
import io.uggs.orchestrator.core.network.Endpoints
import io.uggs.orchestrator.core.network.UserCaTrust
import io.uggs.orchestrator.core.network.failureKind
import io.uggs.orchestrator.core.store.Connection
import io.uggs.orchestrator.core.store.ConnectionStore
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonObject
import okhttp3.OkHttpClient

/**
 * The server half of a sign-out (`DELETE /device`). Sign-out is local first: [queue] seals the old
 * credential in the [ConnectionStore] before the pairing is wiped, and [revokePending] sends the revoke
 * now and again on every later start until the server answered. An offline sign-out therefore still
 * revokes the device once the phone is back online.
 *
 * The pending revoke is dropped on success and on any definitive answer (401: the credential is already
 * dead; 403/404/4xx: retrying cannot help); offline, timeouts, 429 and 5xx keep it for the next attempt.
 */
class DeviceRevoker(private val store: ConnectionStore, private val http: OkHttpClient) {
    private val mutex = Mutex()

    /** Remembers [connection] for revocation. False when the store refused the write; [revokePending] then gets the connection directly. */
    fun queue(connection: Connection): Boolean = runCatching { store.savePendingRevoke(connection) }.isSuccess

    /** True when nothing is left to revoke afterwards. [fallback] is revoked when nothing was queued (the store write failed). */
    suspend fun revokePending(fallback: Connection? = null): Boolean = mutex.withLock {
        val connection = store.loadPendingRevoke() ?: fallback ?: return@withLock true
        val result = ApiClient(connection.server, connection.token, if (connection.trustUserCa) UserCaTrust.clientWithUserCas(http) else http).delete(Endpoints.DEVICE, JsonObject.serializer())
        val done = result is ApiResult.Ok || (result is ApiResult.Err && result.error.failureKind() != FailureKind.Transient)
        if (done) store.clearPendingRevoke()
        done
    }
}

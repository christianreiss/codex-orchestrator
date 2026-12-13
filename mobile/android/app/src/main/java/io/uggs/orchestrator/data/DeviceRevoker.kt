package io.uggs.orchestrator.data

import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.FailureKind
import io.uggs.orchestrator.core.network.Endpoints
import io.uggs.orchestrator.core.network.ServerTrust
import io.uggs.orchestrator.core.network.UserCaTrust
import io.uggs.orchestrator.core.network.failureKind
import io.uggs.orchestrator.core.store.Connection
import io.uggs.orchestrator.core.store.ConnectionStore
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonObject
import okhttp3.OkHttpClient

/** What [DeviceRevoker.revokePending] achieved. */
enum class RevokeOutcome {
    /** Nothing is left to revoke (revoked, or the server's answer was final). */
    Done,
    /** Kept for the next start (offline, timeout, 429, 5xx, a certificate failure below the limit). */
    Pending,
    /**
     * Given up without reaching the server, because its certificate could not be verified: the device may still be
     * listed there and should be removed in the console. The local sign-out is complete either way.
     */
    Abandoned,
}

/**
 * The server half of a sign-out (`DELETE /device`). Sign-out is local first: [queue] seals the old
 * credential in the [ConnectionStore] before the pairing is wiped, and [revokePending] sends the revoke
 * now and again on every later start until the server answered. An offline sign-out therefore still
 * revokes the device once the phone is back online.
 *
 * The pending revoke is dropped on success and on any definitive answer (401: the credential is already
 * dead; 403/404/4xx: retrying cannot help); offline, timeouts, 429 and 5xx keep it for the next attempt.
 *
 * A certificate failure never widens trust to get the revoke through: the credential is not sent to a server the
 * pairing does not trust. When only an authority installed on the phone vouches for the server and the pairing never
 * confirmed that ([inspect]), retrying cannot succeed and the revoke is [RevokeOutcome.Abandoned] at once. Any other
 * certificate failure (a captive portal, a missing authority) is retried, at most [MAX_TLS_ATTEMPTS] times in all.
 */
class DeviceRevoker(
    private val store: ConnectionStore,
    private val http: OkHttpClient,
    /** Inspects the server's certificate without sending a request ([UserCaTrust.inspect]). */
    private val inspect: suspend (Connection) -> ServerTrust? = { null },
) {
    companion object {
        /** Attempts that failed on the certificate before a revoke is given up (sign-out and the following starts). */
        const val MAX_TLS_ATTEMPTS = 5
    }

    private val mutex = Mutex()

    /** Remembers [connection] for revocation. False when the store refused the write; [revokePending] then gets the connection directly. */
    fun queue(connection: Connection): Boolean = runCatching { store.savePendingRevoke(connection) }.isSuccess

    /** Sends the pending revoke. [fallback] is revoked when nothing was queued (the store write failed). */
    suspend fun revokePending(fallback: Connection? = null): RevokeOutcome = mutex.withLock {
        val queued = store.loadPendingRevoke()
        val connection = queued ?: fallback ?: return@withLock RevokeOutcome.Done
        val result = ApiClient(connection.server, connection.token, if (connection.trustUserCa) UserCaTrust.clientWithUserCas(http) else http).delete(Endpoints.DEVICE, JsonObject.serializer())
        val outcome = when {
            result is ApiResult.Ok -> RevokeOutcome.Done
            result is ApiResult.Err && result.error == AppError.Tls -> {
                val unconfirmed = !connection.trustUserCa && inspect(connection)?.confirmable == true
                val attempts = if (queued != null) store.countRevokeTlsFailure() else MAX_TLS_ATTEMPTS.toLong()
                if (unconfirmed || attempts >= MAX_TLS_ATTEMPTS) RevokeOutcome.Abandoned else RevokeOutcome.Pending
            }
            result is ApiResult.Err && result.error.failureKind() != FailureKind.Transient -> RevokeOutcome.Done
            else -> RevokeOutcome.Pending
        }
        if (outcome != RevokeOutcome.Pending) store.clearPendingRevoke()
        outcome
    }
}

package io.uggs.orchestrator.data

import io.uggs.orchestrator.core.live.AuthVerdict
import io.uggs.orchestrator.core.model.DevicePatch
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.Endpoints
import io.uggs.orchestrator.core.network.isDeviceRevoked
import io.uggs.orchestrator.core.store.KeyValueStore
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

/** Whether the paired device may talk to the server right now. */
enum class SessionHealth {
    /** Not checked yet. */
    Unknown,
    Ok,
    /** A 401 that is not a confirmed revoke: "Can't verify this device · Retry"; data and pairing stay. */
    Unverified,
    /** `device_revoked` on two consecutive `/me` reads: the session ends. */
    Revoked,
    /** `/me.companion_api` < [io.uggs.orchestrator.core.model.REQUIRED_COMPANION_API]. */
    ServerTooOld,
    /** 503 `api_disabled`: the administrator switched the API off. */
    ServiceDisabled,
}

/**
 * `GET /me` and `PATCH /device` (Settings). The device's capabilities and protocol flags
 * gate every other repository, which read them through [current].
 *
 * Revoke rule: the session ends only on `device_revoked` (the server's code for revoked, expired and
 * disabled; there is no separate `device_expired`) and only after a second `/me` returns the same 401.
 */
class MeRepository(
    private val api: ApiClient,
    clock: () -> Long,
    /** Device-scoped flags (the one-time `push_protocol` upgrade). */
    private val flags: KeyValueStore,
    /** The public Firebase configuration changed on the server; the pairing is re-saved with it. */
    private val onFirebaseChanged: (JsonObject?) -> Unit = {},
) {
    private val healthState = MutableStateFlow(SessionHealth.Unknown)
    val health: StateFlow<SessionHealth> = healthState.asStateFlow()
    private var lastFirebase: JsonObject? = null
    private var firebaseSeen = false

    private val resource = RefreshingResource(clock) { load() }
    val me: StateFlow<Resource<Me>> = resource.flow

    /** The last good `/me`, or null before the first one. */
    val current: Me? get() = me.value.data

    suspend fun refresh(reason: RefreshReason) = resource.refresh(reason)

    private suspend fun load(): Result<Me> {
        val first = api.get(Endpoints.ME, Me.serializer())
        val answer = if (first is ApiResult.Err && first.error.isDeviceRevoked()) api.get(Endpoints.ME, Me.serializer()) else first
        return when (answer) {
            is ApiResult.Ok -> {
                val me = answer.value
                healthState.value = if (me.supported) SessionHealth.Ok else SessionHealth.ServerTooOld
                if (!firebaseSeen || me.firebase != lastFirebase) {
                    if (firebaseSeen) onFirebaseChanged(me.firebase)
                    firebaseSeen = true; lastFirebase = me.firebase
                }
                Result.success(me)
            }
            is ApiResult.Err -> {
                healthState.value = healthAfter(answer.error, first)
                Result.failure(io.uggs.orchestrator.core.network.AppException(answer.error))
            }
        }
    }

    private fun healthAfter(error: AppError, first: ApiResult<Me>): SessionHealth = when {
        error.isDeviceRevoked() && (first as? ApiResult.Err)?.error?.isDeviceRevoked() == true -> SessionHealth.Revoked
        error is AppError.Unauthorized -> SessionHealth.Unverified
        error is AppError.Server && error.httpStatus == 503 && error.errorCode == "api_disabled" -> SessionHealth.ServiceDisabled
        // Transport or server trouble says nothing about the device: keep the last verdict.
        else -> healthState.value
    }

    /** The live link saw a 401 / close 4001: ask `/me` (twice on `device_revoked`) and report the verdict. */
    suspend fun verify(): AuthVerdict {
        refresh(RefreshReason.Action)
        return when (healthState.value) {
            SessionHealth.Revoked -> AuthVerdict.Revoked
            SessionHealth.Unverified -> AuthVerdict.Unverified
            else -> AuthVerdict.Valid
        }
    }

    /** Push opt-in / FCM token (`PATCH /device`; absent fields stay unchanged). */
    suspend fun patchDevice(patch: DevicePatch): ApiResult<JsonObject> = api.patch<DevicePatch, JsonObject>(Endpoints.DEVICE, patch)

    /**
     * Registers [fcmToken] and, once per device and protocol, `push_protocol: 6`: protocol 2 gets `resolved`
     * pushes (S3), protocol 3 also `banked_reset` ones, protocol 4 also `account_login` ones, and
     * protocol 5 lets agents call, protocol 6 says that an answer of Iris Chat is ready. An older server answers 400
     * `invalid_push_protocol`; the app then asks for 5 down to 2, and without that for nothing. The flag is set only once 6 is accepted.
     */
    suspend fun registerPush(deviceId: String, fcmToken: String?): ApiResult<JsonObject> {
        val key = PUSH_PROTOCOL_FLAG + PUSH_PROTOCOL + ":" + deviceId
        if (flags.getBoolean(key, false)) return patchDevice(DevicePatch(fcmToken = fcmToken))
        val refused = { r: ApiResult<JsonObject> -> r is ApiResult.Err && r.error.errorCode == "invalid_push_protocol" }
        val result = patchDevice(DevicePatch(fcmToken = fcmToken, pushProtocol = PUSH_PROTOCOL))
        if (result is ApiResult.Ok) flags.edit { putBoolean(key, true) }
        if (!refused(result)) return result
        for (protocol in PUSH_PROTOCOL - 1 downTo 2) {
            val older = patchDevice(DevicePatch(fcmToken = fcmToken, pushProtocol = protocol))
            if (!refused(older)) return older
        }
        return patchDevice(DevicePatch(fcmToken = fcmToken))
    }

    /** The conversation on screen (its pushes are skipped); null clears it. Sent with an explicit JSON null. */
    suspend fun setVisibleConversation(id: String?): ApiResult<JsonObject> {
        val body = buildJsonObject { put("visible_session_id", id?.let(::JsonPrimitive) ?: JsonNull) }
        return api.send("PATCH", Endpoints.DEVICE, body, JsonObject.serializer(), JsonObject.serializer())
    }

    fun reset() { resource.reset(); healthState.value = SessionHealth.Unknown; firebaseSeen = false; lastFirebase = null }

    companion object {
        const val PUSH_PROTOCOL = 6
        const val PUSH_PROTOCOL_FLAG = "push_protocol_sent:"
    }
}

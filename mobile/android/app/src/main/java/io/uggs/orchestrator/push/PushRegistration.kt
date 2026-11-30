package io.uggs.orchestrator.push

import android.content.Context
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.messaging.FirebaseMessaging
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.core.network.ApiResult
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** Where push registration stands (Settings › Notifications shows it). */
enum class PushState { NotConfigured, Registering, Registered, Failed }

/**
 * Firebase setup with the server's public project configuration (`/me.firebase`, carried from 0.x
 * `configurePush`): the default FirebaseApp is (re)initialised for that project, the FCM token is fetched
 * and registered with `PATCH /device` (`fcm_token`, plus `push_protocol: 2` once; [io.uggs.orchestrator.data.MeRepository.registerPush]).
 *
 * AN0b placeholder of the push package: AN5 owns the `push` package and builds the handler, presenter and channels
 * on top of it.
 */
object PushRegistration {
    private val stateFlow = MutableStateFlow(PushState.NotConfigured)
    val state: StateFlow<PushState> = stateFlow.asStateFlow()

    suspend fun register(context: Context, session: SessionGraph, config: JsonObject) {
        val appId = config.string("app_id") ?: return
        stateFlow.value = PushState.Registering
        try {
            val existing = FirebaseApp.getApps(context).firstOrNull { it.name == FirebaseApp.DEFAULT_APP_NAME }
            if (existing != null && existing.options.applicationId != appId) existing.delete()
            if (FirebaseApp.getApps(context).none { it.name == FirebaseApp.DEFAULT_APP_NAME }) {
                FirebaseApp.initializeApp(context, FirebaseOptions.Builder().setApplicationId(appId)
                    .setApiKey(config.string("api_key").orEmpty()).setGcmSenderId(config.string("sender_id")).setProjectId(config.string("project_id")).build())
            }
            val messaging = FirebaseMessaging.getInstance()
            messaging.isAutoInitEnabled = true
            val token = messaging.awaitToken()
            stateFlow.value = if (registerToken(session, token)) PushState.Registered else PushState.Failed
        } catch (e: CancellationException) { throw e } catch (_: Exception) {
            stateFlow.value = PushState.Failed
        }
    }

    /** A new FCM token (FirebaseService.onNewToken) for the current session. */
    suspend fun registerToken(session: SessionGraph, token: String): Boolean =
        session.me.registerPush(session.connection.deviceId, token) is ApiResult.Ok

    private suspend fun FirebaseMessaging.awaitToken(): String = suspendCancellableCoroutine { continuation ->
        token.addOnSuccessListener { continuation.resume(it) }.addOnFailureListener { continuation.resumeWithException(it) }
    }

    private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotBlank() }
}

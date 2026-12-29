package io.uggs.orchestrator.core.model

import androidx.compose.runtime.Immutable
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

/** The minimum `/me.companion_api` app 1.0 accepts . */
const val REQUIRED_COMPANION_API = 2

/** `GET /companion/v1/me`. Every protocol flag is optional: an absent flag means "not supported". */
@Immutable
@Serializable
data class Me(
    @SerialName("device_id") val deviceId: String? = null,
    val name: String? = null,
    val actor: String? = null,
    /** The fleet owner: what they write in a room arrives during the turn unless they say otherwise. */
    val owner: Boolean = false,
    val capabilities: List<String> = emptyList(),
    val firebase: JsonObject? = null,
    val notifications: Boolean = true,
    val follows: List<String> = emptyList(),
    @SerialName("companion_api") val companionApi: Int = 0,
    @SerialName("server_version") val serverVersion: String? = null,
    @SerialName("device_expires_at") val deviceExpiresAt: String? = null,
    @SerialName("push_protocol") val pushProtocol: Int = 1,
    @SerialName("resolved_push_protocol") val resolvedPushProtocol: Int = 0,
    @SerialName("accounts_protocol") val accountsProtocol: Int? = null,
    @SerialName("delivery_protocol") val deliveryProtocol: Int? = null,
    @SerialName("rooms_live_protocol") val roomsLiveProtocol: Int? = null,
    @SerialName("hosts_fleet_protocol") val hostsFleetProtocol: Int? = null,
    /** 1: `/rooms/send` accepts `delivery_timing` ("Deliver during the current turn"). */
    @SerialName("room_send_timing_protocol") val roomSendTimingProtocol: Int? = null,
    @SerialName("read_sync_protocol") val readSyncProtocol: Int = 0,
    @SerialName("room_notifications_protocol") val roomNotificationsProtocol: Int = 0,
    @SerialName("room_delta_protocol") val roomDeltaProtocol: Int = 0,
    @SerialName("remote_stop_protocol") val remoteStopProtocol: Int = 0,
    @SerialName("permission_mode_protocol") val permissionModeProtocol: Int = 0,
    @SerialName("feedback_protocol") val feedbackProtocol: Int = 0,
    @SerialName("search_protocol") val searchProtocol: Int = 0,
    @SerialName("portal_queue_protocol") val portalQueueProtocol: Int = 0,
    /** 1: `/accounts` carries the drain and reserve fields and the account write routes exist. */
    @SerialName("account_actions_protocol") val accountActionsProtocol: Int = 0,
    /** Agents can call this device (docs/calls.md). */
    @SerialName("calls_protocol") val callsProtocol: Int = 0,
    /** Iris Chat for the app exists on this server; [chat] says whether it is switched on. */
    @SerialName("chat_protocol") val chatProtocol: Int = 0,
    val chat: Boolean = false,
    /** The speech-to-text service this server offers (https); absent or blank: no dictation, the microphone is hidden. */
    @SerialName("dictation_url") val dictationUrl: String? = null,
) {
    val supported: Boolean get() = companionApi >= REQUIRED_COMPANION_API
    fun can(capability: String) = capability in capabilities
    /** Iris Chat is there for this device. */
    val canChat: Boolean get() = chatProtocol >= 1 && chat && can(Capability.CHAT)
    fun canAll(vararg required: String) = required.all { it in capabilities }
}

/** Capability names the app gates on (server `capabilitiesForRole`). */
object Capability {
    const val ADMIN_READ = "admin.read"
    const val AUTH_READ_METADATA = "auth.read_metadata"
    const val AUTH_MANAGE = "auth.manage"
    const val PORTAL_READ = "agent_portal.read"
    const val PORTAL_MANAGE = "agent_portal.manage"
    const val PORTAL_TRANSCRIPT = "agent_portal.reveal_transcript"
    const val MESSAGING_READ = "agent_messaging.read"
    const val MESSAGING_MANAGE = "agent_messaging.manage"
    const val MESSAGING_CONTENT = "agent_messaging.reveal_content"
    const val HOSTS_ACCESS = "hosts.activate_insecure"
    const val FEEDBACK = "feedback.manage"
    /** Iris Chat. */
    const val CHAT = "chat.use"
}

/** `POST /companion/v1/pair` → `{device_id, token, firebase, capabilities}`. */
@Immutable
@Serializable
data class PairResponse(
    @SerialName("device_id") val deviceId: String? = null,
    val token: String? = null,
    val firebase: JsonObject? = null,
    val capabilities: List<String> = emptyList(),
)

@Immutable
@Serializable
data class PairRequest(val token: String, val name: String)

/** `PATCH /companion/v1/device`; absent fields are left unchanged by the server. */
@Immutable
@Serializable
data class DevicePatch(
    @SerialName("fcm_token") val fcmToken: String? = null,
    val notifications: Boolean? = null,
    @SerialName("push_protocol") val pushProtocol: Int? = null,
)

/** `POST /companion/v1/feedback` (strict body on the server: only these keys). */
@Immutable
@Serializable
data class FeedbackRequest(
    @SerialName("client_request_id") val clientRequestId: String,
    val type: String,
    val title: String,
    val description: String,
    val component: String? = null,
    val priority: String? = null,
)

@Immutable
@Serializable
data class FeedbackResponse(val feedback: FeedbackSummary? = null, val replayed: Boolean = false)

@Immutable
@Serializable
data class FeedbackSummary(val id: kotlinx.serialization.json.JsonPrimitive? = null, val status: String? = null, val title: String? = null, @SerialName("created_at") val createdAt: String? = null)

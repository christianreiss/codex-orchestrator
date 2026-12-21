package io.uggs.orchestrator.core.model

import androidx.compose.runtime.Immutable
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

// ---- Approvals (`GET /companion/v1/approvals`, `hosts.activate_insecure`) ----

@Immutable
@Serializable
data class ApprovalsSnapshot(
    val requests: List<AccessRequest> = emptyList(),
    @SerialName("active_windows") val activeWindows: List<AccessWindow> = emptyList(),
    @SerialName("fleet_window") val fleetWindow: FleetWindow? = null,
    @SerialName("default_duration_minutes") val defaultDurationMinutes: Int? = null,
    @SerialName("max_duration_minutes") val maxDurationMinutes: Int? = null,
    /** S8 (SV3): absent until the hosts package lands. */
    @SerialName("generated_at") val generatedAt: String? = null,
)

/** A pending host-access request. [live]: a wrapper still waits for the answer. */
@Immutable
@Serializable
data class AccessRequest(
    val id: Long = 0,
    @SerialName("host_id") val hostId: Long? = null,
    val fqdn: String? = null,
    @SerialName("request_ip") val requestIp: String? = null,
    @SerialName("requested_at") val requestedAt: String? = null,
    @SerialName("resolved_at") val resolvedAt: String? = null,
    @SerialName("updated_at") val updatedAt: String? = null,
    val status: String? = null,
    @SerialName("expires_at") val expiresAt: String? = null,
    val live: Boolean = false,
    /** S8: the engine that asked, when recorded. */
    val engine: String? = null,
)

@Immutable
@Serializable
data class AccessWindow(
    @SerialName("host_id") val hostId: Long = 0,
    val fqdn: String? = null,
    @SerialName("enabled_until") val enabledUntil: String? = null,
    @SerialName("domain_allow") val domainAllow: String? = null,
)

@Immutable
@Serializable
data class FleetWindow(val open: Boolean = false, @SerialName("enabled_until") val enabledUntil: String? = null, val until: String? = null) {
    val deadline: String? get() = enabledUntil ?: until
}

@Immutable
@Serializable
data class DecisionRequest(@SerialName("duration_minutes") val durationMinutes: Int? = null)

@Immutable
@Serializable
data class DecisionResponse(
    @SerialName("request_id") val requestId: Long? = null,
    val decision: String? = null,
    /** Not sent by the server: the open window's deadline, when a retried Allow was found decided ([io.uggs.orchestrator.data.ApprovalsRepository]). */
    @SerialName("enabled_until") val enabledUntil: String? = null,
)

@Immutable
@Serializable
data class WindowResponse(@SerialName("host_id") val hostId: Long? = null, @SerialName("enabled_until") val enabledUntil: String? = null)

@Immutable
@Serializable
data class FleetCloseResponse(val closed: Boolean = false)

// ---- Hosts (`GET /companion/v1/hosts[?view=fleet]`, `admin.read`) ----

@Immutable
@Serializable
data class HostsSnapshot(
    val hosts: List<Host> = emptyList(),
    @SerialName("generated_at") val generatedAt: String? = null,
    @SerialName("fleet_window") val fleetWindow: FleetWindow? = null,
)

/** S8 fleet status; [Unknown] for a value this app does not know. */
@Serializable(with = HostStatusCodeSerializer::class)
enum class HostStatusCode(override val wire: String) : WireEnum {
    Ready("ready"), Busy("busy"), SettingUp("setting_up"), Offline("offline"), Problem("problem"), NoRemoteStart("no_remote_start"), Unknown("")
}
object HostStatusCodeSerializer : WireEnumSerializer<HostStatusCode>("HostStatusCode", HostStatusCode.entries, HostStatusCode.Unknown)

/**
 * One host. Accepts both shapes: the default daemon-only view (`host_id`, `health`, `free_slots`,
 * `startable`, `permission_modes`) and the S8 fleet view (`id`, `status`, `reasons`, `daemon`, `access`).
 * Read it through [io.uggs.orchestrator.domain.HostStatus], never field by field in the UI.
 */
@Immutable
@Serializable
data class Host(
    val id: Long? = null,
    @SerialName("host_id") val hostIdLegacy: Long? = null,
    val fqdn: String? = null,
    @SerialName("short_name") val shortName: String? = null,
    val status: HostStatusCode? = null,
    val reasons: List<String> = emptyList(),
    val secure: Boolean? = null,
    val engines: List<String> = emptyList(),
    val daemon: HostDaemon? = null,
    val access: HostAccess? = null,
    @SerialName("pending_requests") val pendingRequests: Int? = null,
    @SerialName("last_seen_at") val lastSeenAt: String? = null,
    /** False only for a host that never reached the server; null from a server older than the field. */
    val installed: Boolean? = null,
    // Default (daemon-only) view.
    @SerialName("default_cwd") val defaultCwdLegacy: String? = null,
    val health: HostHealth? = null,
    @SerialName("free_slots") val freeSlotsLegacy: Int? = null,
    val startable: Boolean? = null,
    @SerialName("permission_modes") val permissionModes: Map<String, List<String>> = emptyMap(),
) {
    val hostId: Long get() = id ?: hostIdLegacy ?: 0
    val displayShortName: String get() = shortName?.takeIf { it.isNotBlank() } ?: fqdn?.substringBefore('.')?.takeIf { it.isNotBlank() } ?: "#$hostId"
    val defaultCwd: String? get() = daemon?.defaultCwd ?: defaultCwdLegacy
    val freeSlots: Int? get() = daemon?.slotsFree ?: freeSlotsLegacy
    val canStart: Boolean get() = daemon?.startable ?: startable ?: false
}

@Immutable
@Serializable
data class HostDaemon(
    val state: String? = null,
    @SerialName("slots_total") val slotsTotal: Int? = null,
    @SerialName("slots_free") val slotsFree: Int? = null,
    @SerialName("sessions_running") val sessionsRunning: Int? = null,
    val startable: Boolean = false,
    @SerialName("default_cwd") val defaultCwd: String? = null,
)

@Immutable
@Serializable
data class HostAccess(val open: Boolean = false, val until: String? = null, val fleet: Boolean = false)

@Immutable
@Serializable
data class HostHealth(
    val state: String? = null,
    val reasons: List<String> = emptyList(),
    @SerialName("used_slots") val usedSlots: Int? = null,
)

// ---- Starts and daemon sessions ----

/** `POST /companion/v1/daemon-sessions` (the plan's `/start`; the server route is `/daemon-sessions`). */
@Immutable
@Serializable
data class StartRequest(
    @SerialName("host_id") val hostId: Long,
    val engine: String,
    @SerialName("client_message_id") val clientMessageId: String,
    val task: String? = null,
    val title: String? = null,
    val cwd: String? = null,
    @SerialName("permission_mode") val permissionMode: String? = null,
)

@Immutable
@Serializable
data class StartResponse(@SerialName("operation_id") val operationId: String? = null, @SerialName("session_id") val sessionId: String? = null)

@Immutable
@Serializable
data class StopResponse(@SerialName("session_id") val sessionId: String? = null, val status: String? = null)

@Immutable
@Serializable
data class PermissionModeRequest(
    val mode: String,
    @SerialName("client_message_id") val clientMessageId: String? = null,
    @SerialName("prompt_id") val promptId: String? = null,
    val version: Int? = null,
)

@Immutable
@Serializable
data class PermissionModeResponse(
    @SerialName("session_id") val sessionId: String? = null,
    @SerialName("permission_mode") val permissionMode: String? = null,
    val changed: Boolean = false,
    @SerialName("operation_id") val operationId: String? = null,
)

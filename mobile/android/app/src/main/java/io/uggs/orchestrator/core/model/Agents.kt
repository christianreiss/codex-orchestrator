package io.uggs.orchestrator.core.model

import androidx.compose.runtime.Immutable
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** `GET`/`POST /companion/v1/agents`: the Portal snapshot plus the remote (daemon) projection. */
@Immutable
@Serializable
data class AgentsSnapshot(
    val agents: List<AgentSession> = emptyList(),
    @SerialName("generated_at") val generatedAt: String? = null,
    /** Echo of the submitted read cursors with `sync_reads:true` (read-sync outbox acknowledgement). */
    @SerialName("processed_read_cursors") val processedReadCursors: Map<String, Long>? = null,
)

/** `POST /companion/v1/agents` body: device-local read markers (≤ 500) and the shared-read opt-in. */
@Immutable
@Serializable
data class AgentsRequest(
    @SerialName("read_cursors") val readCursors: Map<String, Long>,
    @SerialName("sync_reads") val syncReads: Boolean? = null,
)

/** S5 `liveness`; absent on servers before Companion API 2 (then [io.uggs.orchestrator.domain.Liveness] derives it). */
@Serializable(with = LivenessCodeSerializer::class)
enum class LivenessCode(override val wire: String) : WireEnum { Live("live"), Sleeping("sleeping"), Offline("offline"), Ended("ended"), Unknown("") }
object LivenessCodeSerializer : WireEnumSerializer<LivenessCode>("LivenessCode", LivenessCode.entries, LivenessCode.Unknown)

@Serializable(with = PresenceSerializer::class)
enum class Presence(override val wire: String) : WireEnum {
    Working("working"), Listening("listening"), Idle("idle"), Offline("offline"), Ended("ended"), Unknown("")
}
object PresenceSerializer : WireEnumSerializer<Presence>("Presence", Presence.entries, Presence.Unknown)

/** One direct conversation in the agent snapshot. */
@Immutable
@Serializable
data class AgentSession(
    val id: String = "",
    val engine: String? = null,
    val host: String? = null,
    val fqdn: String? = null,
    @SerialName("host_id") val hostId: Long? = null,
    val username: String? = null,
    val cwd: String? = null,
    @SerialName("launch_name") val launchName: String? = null,
    @SerialName("task_title") val taskTitle: String? = null,
    @SerialName("session_name") val sessionName: String? = null,
    @SerialName("upstream_session_id") val upstreamSessionId: String? = null,
    val status: String? = null,
    /** Absent (`null`) on very old servers; [Presence.Unknown] for a value this app does not know. */
    val presence: Presence? = null,
    @SerialName("presence_source") val presenceSource: String? = null,
    val activity: Activity? = null,
    @SerialName("relay_ready") val relayReady: Boolean = false,
    val receiver: Receiver? = null,
    @SerialName("heartbeat_at") val heartbeatAt: String? = null,
    @SerialName("active_turn_id") val activeTurnId: String? = null,
    @SerialName("active_turn_started_at") val activeTurnStartedAt: String? = null,
    @SerialName("started_at") val startedAt: String? = null,
    @SerialName("last_event_at") val lastEventAt: String? = null,
    @SerialName("ended_at") val endedAt: String? = null,
    @SerialName("read_only") val readOnly: Boolean = false,
    val notices: List<Notice> = emptyList(),
    val attention: Attention? = null,
    @SerialName("pending_prompt") val pendingPrompt: PendingPrompt? = null,
    val preview: Preview? = null,
    @SerialName("reply_cursor") val replyCursor: Long? = null,
    @SerialName("read_cursor") val readCursor: Long? = null,
    @SerialName("unread_reply_count") val unreadReplyCount: Int? = null,
    // Remote (daemon) conversations, projected into the same list.
    @SerialName("daemon_session") val daemonSession: Boolean = false,
    @SerialName("portal_session_id") val portalSessionId: String? = null,
    @SerialName("remote_status") val remoteStatus: String? = null,
    @SerialName("permission_mode") val permissionMode: String? = null,
    // Companion API 2 (S5).
    val liveness: LivenessCode? = null,
    // Missing on legacy servers (derive from the old fields). An explicit JSON null means nothing is open.
    @SerialName("needs_operator") val needsOperator: NeedsOperator? = NeedsOperator(),
    @SerialName("last_operator_message") val lastOperatorMessage: OperatorMessage? = null,
)

@Immutable
@Serializable
data class Activity(
    val state: String? = null,
    val source: String? = null,
    @SerialName("wait_reason") val waitReason: String? = null,
    @SerialName("changed_at") val changedAt: String? = null,
    @SerialName("expires_at") val expiresAt: String? = null,
    val reason: String? = null,
)

/** Automatic receiver state. [failure] null means healthy; [sources] lists `{source}` objects or plain strings. */
@Immutable
@Serializable
data class Receiver(
    val failure: JsonElement? = null,
    @SerialName("heartbeat_at") val heartbeatAt: String? = null,
    val sources: JsonArray? = null,
) {
    val failed: Boolean get() = failure != null && failure !is kotlinx.serialization.json.JsonNull
    /** Null when the server sent no source list. */
    val offersPortal: Boolean? get() = sources?.let { list ->
        list.any { (it as? JsonObject)?.str("source") == "portal" || (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content == "portal" }
    }
}

/** Notice severity vocabulary: `important` < `critical` < `blocker`. */
val NOTICE_SEVERITIES = listOf("important", "critical", "blocker")

@Immutable
@Serializable
data class Notice(val id: String? = null, val severity: String? = null, val since: String? = null, val summary: String? = null)

/** The attention view: an unresolved notice (with [severity]) or a plain attention event (without). */
@Immutable
@Serializable
data class Attention(
    val id: String? = null,
    val severity: String? = null,
    val since: String? = null,
    val summary: String? = null,
    @SerialName("notice_id") val noticeId: String? = null,
) {
    val isNotice: Boolean get() = severity in NOTICE_SEVERITIES
}

@Immutable
@Serializable
data class PromptChoice(val label: String = "", val value: String = "")

@Immutable
@Serializable
data class PendingPrompt(
    val id: String = "",
    val question: String? = null,
    val options: List<String> = emptyList(),
    @SerialName("answer_mode") val answerMode: String? = null,
    val choices: List<PromptChoice> = emptyList(),
    val version: Int? = null,
    @SerialName("created_at") val createdAt: String? = null,
)

@Immutable
@Serializable
data class Preview(val summary: String? = null, val cursor: Long? = null, @SerialName("created_at") val createdAt: String? = null)

@Serializable(with = NeedsKindSerializer::class)
enum class NeedsKind(override val wire: String) : WireEnum { Question("question"), Blocker("blocker"), Notice("notice"), Attention("attention"), Unknown("") }
object NeedsKindSerializer : WireEnumSerializer<NeedsKind>("NeedsKind", NeedsKind.entries, NeedsKind.Unknown)

/** S5 `needs_operator`: why the agent is blocked on the operator. */
@Immutable
@Serializable
data class NeedsOperator(
    val kind: NeedsKind = NeedsKind.Unknown,
    val since: String? = null,
    val summary: String? = null,
    @SerialName("prompt_id") val promptId: String? = null,
    @SerialName("prompt_version") val promptVersion: Int? = null,
    @SerialName("answer_mode") val answerMode: String? = null,
    val choices: List<String> = emptyList(),
    val severity: String? = null,
)

/** S5 `last_operator_message`. */
@Immutable
@Serializable
data class OperatorMessage(
    @SerialName("message_id") val messageId: String? = null,
    @SerialName("client_message_id") val clientMessageId: String? = null,
    @SerialName("created_at") val createdAt: String? = null,
    val delivery: Delivery? = null,
)

@Serializable(with = DeliveryStateSerializer::class)
enum class DeliveryState(override val wire: String) : WireEnum {
    Queued("queued"), Waiting("waiting"), Delivering("delivering"), Retrying("retrying"), Delivered("delivered"),
    Read("read"), Working("working"), Replied("replied"), Withdrawn("withdrawn"), Expired("expired"), Failed("failed"), Unknown("")
}
object DeliveryStateSerializer : WireEnumSerializer<DeliveryState>("DeliveryState", DeliveryState.entries, DeliveryState.Unknown)

/** S6 per-message delivery, derived by the server at read time. */
@Immutable
@Serializable
data class Delivery(
    val state: DeliveryState = DeliveryState.Unknown,
    /** `session_ended`, `attempts_exhausted`, `refused`, `operator_inactive`, `busy`, `receiver_not_ready` or a future code. */
    val reason: String? = null,
    val attempts: Int = 0,
    @SerialName("max_attempts") val maxAttempts: Int? = null,
    @SerialName("retry_at") val retryAt: String? = null,
    @SerialName("waiting_for_receiver") val waitingForReceiver: Boolean = false,
    @SerialName("accepted_at") val acceptedAt: String? = null,
    @SerialName("read_at") val readAt: String? = null,
    @SerialName("processing_at") val processingAt: String? = null,
    @SerialName("replied_at") val repliedAt: String? = null,
    @SerialName("updated_at") val updatedAt: String? = null,
)

/** Response of `POST …/messages` and `…/prompts/:id/answer` (the message view). */
@Immutable
@Serializable
data class SendResponse(
    @SerialName("message_id") val messageId: String? = null,
    @SerialName("operation_id") val operationId: String? = null,
    val status: String? = null,
    val attempts: Int = 0,
    @SerialName("waiting_for_receiver") val waitingForReceiver: Boolean = false,
    val delivery: Delivery? = null,
)

/** `POST …/messages/:messageId/cancel`. */
@Immutable
@Serializable
data class CancelResponse(
    @SerialName("message_id") val messageId: String? = null,
    val status: String? = null,
    @SerialName("already_canceled") val alreadyCanceled: Boolean = false,
    val delivery: Delivery? = null,
)

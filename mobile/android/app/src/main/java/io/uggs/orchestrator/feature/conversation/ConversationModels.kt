package io.uggs.orchestrator.feature.conversation

import androidx.compose.runtime.Immutable
import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.NeedsKind
import io.uggs.orchestrator.core.model.PromptChoice
import io.uggs.orchestrator.core.model.Room
import io.uggs.orchestrator.core.model.RoomPushMode
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.data.attachments.Upload
import io.uggs.orchestrator.data.dictation.DictationAvailability
import io.uggs.orchestrator.data.dictation.DictationClip
import io.uggs.orchestrator.domain.MemberPresence
import io.uggs.orchestrator.domain.RoomCounts
import io.uggs.orchestrator.domain.RoomRecipients
import io.uggs.orchestrator.domain.timeline.ChatMessage
import io.uggs.orchestrator.domain.timeline.EarlierQuestion
import io.uggs.orchestrator.domain.timeline.MessageKey
import io.uggs.orchestrator.domain.timeline.ReplyPreview
import io.uggs.orchestrator.domain.timeline.StatusLine
import io.uggs.orchestrator.ui.components.Presence
import java.time.Instant
import java.time.LocalDate

/** What the conversation shows: a direct (Portal) chat or a room. */
sealed interface ConversationTarget {
    val key: String
    data class Direct(val sessionId: String) : ConversationTarget { override val key get() = sessionId }
    data class Room(val roomId: String) : ConversationTarget { override val key get() = ROOM_PREFIX + roomId }

    companion object {
        const val ROOM_PREFIX = "room:"
        fun of(key: String): ConversationTarget = if (key.startsWith(ROOM_PREFIX)) Room(key.removePrefix(ROOM_PREFIX)) else Direct(key)
    }
}

/** The whole screen as one value; built by [ConversationViewModel]. */
@Immutable
data class ConversationUi(
    val target: ConversationTarget,
    val header: ConversationHeader = ConversationHeader(),
    val rows: List<ConversationRow> = emptyList(),
    val body: BodyState = BodyState.Loading,
    /** Showing the offline copy until the server answers. */
    val fromCache: Boolean = false,
    /** A refresh failed while content stays visible. */
    val refreshError: AppError? = null,
    val decision: DecisionUi? = null,
    val composer: ComposerUi = ComposerUi(),
    /** Rooms: older events can be loaded. */
    val earlier: Boolean = false,
    val loadingEarlier: Boolean = false,
    /** Key of the row the first-unread divider precedes, fixed when the conversation opened. */
    val firstUnreadKey: String? = null,
    /** The newest row from the other side (a reply); reading it marks the conversation read. */
    val newestReplyKey: String? = null,
    val openNoticeIds: Set<String> = emptySet(),
    val resolvingNotices: Set<String> = emptySet(),
    val noticeErrors: Map<String, ConversationProblem> = emptyMap(),
    /** The operator may acknowledge important messages here ("Got it"). */
    val canAcknowledge: Boolean = false,
    val acknowledging: Set<Long> = emptySet(),
    val acknowledgeErrors: Map<Long, ConversationProblem> = emptyMap(),
)


sealed interface BodyState {
    data object Loading : BodyState
    data object Ready : BodyState
    /** Nothing to show because the first load failed. */
    data class Failed(val error: AppError) : BodyState
    /** The conversation is gone (removed, closed for this operator, or never existed). */
    data object Unavailable : BodyState
    /** This device may not read message content. */
    data object Hidden : BodyState
}

@Immutable
data class ConversationHeader(
    /** Null: no name (the screen says "Session <short id>" or "Unnamed session"). A direct chat is headed by the agent's name alone. */
    val title: String? = null,
    /** What the agent works on ("Ship the release"): beside the host where there is room, always in the agent info. */
    val task: String? = null,
    val shortId: String? = null,
    val engine: String? = null,
    val presence: Presence? = null,
    val status: HeaderStatus? = null,
    /** The agent waits for the operator: a question or something else; it takes the place of the state. */
    val needs: NeedsKind? = null,
    val host: String? = null,
    val agent: AgentSession? = null,
    val room: Room? = null,
    val roomCounts: RoomCounts? = null,
    val members: List<MemberUi> = emptyList(),
    /** Direct: push for every reply; null when unknown. */
    val followed: Boolean? = null,
    val canFollow: Boolean = false,
    /** Rooms: this device's push mode; null while loading or unsupported. */
    val pushMode: RoomPushMode? = null,
    val pushModes: Boolean = false,
    val canStop: Boolean = false,
    val canEndConference: Boolean = false,
)

@Immutable
data class MemberUi(
    val id: String,
    val name: String?,
    val engine: String?,
    val presence: MemberPresence,
    /** The member's own conversation ("Open chat"), when this device can open it. */
    val sessionId: String?,
    val openable: Boolean,
)

/** One row of the timeline. */
@Immutable
sealed interface ConversationRow {
    val key: String

    data class Day(val date: LocalDate, override val key: String) : ConversationRow
    /** The clock time after a longer pause in a direct chat. */
    data class Pause(val time: Instant, override val key: String) : ConversationRow
    data class UnreadDivider(override val key: String = "unread-divider") : ConversationRow
    data class Bubble(
        val message: ChatMessage,
        val own: Boolean,
        val startsGroup: Boolean,
        val endsGroup: Boolean,
        /** Room author name shown at the start of a group from another member. */
        val author: String?,
        /** The author's engine, for the avatar at the start of a group; null for a person. */
        val engine: String?,
        val quote: ReplyPreview?,
        val delivery: DeliveryUi?,
        override val key: String,
    ) : ConversationRow
    data class Run(val lines: List<StatusLine>, val summary: RunSummary, override val key: String) : ConversationRow
    data class Lifecycle(val line: StatusLine, override val key: String) : ConversationRow
    data class Question(val question: EarlierQuestion, override val key: String) : ConversationRow
    /** Rooms: "<name> is working" at the end, instead of bouncing dots. A direct chat says it in its head. */
    data class Working(val names: List<String>, override val key: String = "working") : ConversationRow
}

/** The delivery line under an own message. */
@Immutable
sealed interface DeliveryUi {
    data class Direct(
        val shown: ShownDelivery,
        val word: Boolean,
        val actions: List<DeliveryAction>,
        val localId: String?,
        val messageId: String?,
        val agentName: String?,
        /** The withdraw request of this message is running. */
        val busy: Boolean = false,
    ) : DeliveryUi
    /** A confirmed room ask: the aggregate, expandable per member (only on the latest own message). */
    data class RoomAskUi(val ask: RoomAsk, val latest: Boolean) : DeliveryUi
}

@Immutable
data class DecisionUi(
    val promptId: String,
    val question: String,
    val choices: List<PromptChoice>,
    /** The field takes the answer (answer mode `text` or `both`, or no choices at all). */
    val typed: Boolean,
    /** The agent takes a button now. While it is busy the buttons wait; words go out and reach it as the answer. */
    val ready: Boolean = true,
    /** Since when the question stands (epoch ms); null when the server does not say. */
    val askedAt: Long? = null,
    val busy: Boolean = false,
    /** Plan sessions: "Approve plan" in the same bar. */
    val plan: PlanState = PlanState.Hidden,
)

enum class PlanState { Hidden, Waiting, Ready, Busy }

@Immutable
data class ComposerUi(
    val text: String = "",
    /** Quote-reply target (long-press › Reply). */
    val replyTo: MessageKey? = null,
    val replyPreview: ReplyPreview? = null,
    /** A question that takes typed answers is open: the next send answers it. */
    val answering: Boolean = false,
    /** Who the field writes to ("Message Dora…"); null in a room and without a name. */
    val name: String? = null,
    val block: ComposerBlock? = null,
    val uploads: List<Upload> = emptyList(),
    /** Rooms: who the message asks. */
    val recipients: RoomRecipients? = null,
    val recipientsWarning: Boolean = false,
    /** Rooms: "Deliver during the current turn" is on (it only counts while someone is asked). */
    val immediate: Boolean = false,
    /** The server takes `delivery_timing` on room sends (`room_send_timing_protocol`). */
    val timingAvailable: Boolean = false,
    val dictation: DictationUi = DictationUi(),
) {
    /** Uploads still running or failed hold the send. */
    val uploadsReady: Boolean get() = uploads.all { it.state == io.uggs.orchestrator.data.attachments.UploadState.Ready }
    /** "Choose agents" is on and nobody is chosen yet. */
    val nobodyChosen: Boolean get() = (recipients as? RoomRecipients.Members)?.ids?.isEmpty() == true
    val canSend: Boolean get() = block == null && (text.isNotBlank() || uploads.isNotEmpty()) && uploadsReady && !nobodyChosen
}

@Immutable
data class DictationUi(
    val availability: DictationAvailability = DictationAvailability.Unknown,
    val phase: DictationPhase = DictationPhase.Idle,
    /** Elapsed-clock start of the running recording. */
    val startedAt: Long = 0,
    /** Clips that were not transcribed, waiting for Retry or Discard. */
    val clips: List<DictationClip> = emptyList(),
)

enum class DictationPhase { Idle, Checking, Recording, Transcribing }

/** One-off messages the screen shows as a snackbar. */
sealed interface ConversationEffect {
    data class Problem(val problem: ConversationProblem) : ConversationEffect
    data object DictationOffNetwork : ConversationEffect
    data object DictationBusy : ConversationEffect
    data object DictationNoSpeech : ConversationEffect
    data class AttachRefused(val reason: io.uggs.orchestrator.data.attachments.AttachRefusal) : ConversationEffect
    data object Copied : ConversationEffect
    data object MicPermission : ConversationEffect
    data object CameraPermission : ConversationEffect
}

enum class ConversationProblem { Offline, Follow, PushMode, Withdraw, Answer, ResolveNotice, Acknowledge, Plan, Attach, Dictation, Generic }

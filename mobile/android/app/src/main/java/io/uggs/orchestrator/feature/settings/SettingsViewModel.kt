package io.uggs.orchestrator.feature.settings

import androidx.compose.runtime.Immutable
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import io.uggs.orchestrator.app.AppGraph
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.DevicePatch
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.FailureKind
import io.uggs.orchestrator.data.RefreshReason
import io.uggs.orchestrator.data.dictation.DictationAvailability
import io.uggs.orchestrator.data.outbox.OutboxResult
import io.uggs.orchestrator.navigation.serverHost
import io.uggs.orchestrator.push.PushRegistration
import io.uggs.orchestrator.push.PushState
import io.uggs.orchestrator.ui.theme.Appearance
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** A running or failed per-item action (no global busy flag). */
sealed interface ActionState {
    data object Idle : ActionState
    data object Running : ActionState
    data class Failed(val code: String?) : ActionState
}

/** The feedback types of `POST /feedback` (server `FEEDBACK_TYPES`). */
enum class FeedbackType(val wire: String) { Bug("bug"), Idea("feature"), Other("feedback") }

/** What happened to a sent report. */
enum class FeedbackOutcome { Sent, Queued, Failed }

sealed interface SettingsEffect {
    data class Feedback(val outcome: FeedbackOutcome) : SettingsEffect
    data object NotificationsFailed : SettingsEffect
}

/** Plain-word capabilities (Settings › Server & device). Unknown server names are not shown. */
enum class Permission(val capability: String) {
    SeeAgents(Capability.PORTAL_READ), ReadConversations(Capability.PORTAL_TRANSCRIPT), ManageAgents(Capability.PORTAL_MANAGE),
    SeeRooms(Capability.MESSAGING_READ), ReadRooms(Capability.MESSAGING_CONTENT), WriteRooms(Capability.MESSAGING_MANAGE),
    ApproveAccess(Capability.HOSTS_ACCESS), SeeHosts(Capability.ADMIN_READ), SeeQuotas(Capability.AUTH_READ_METADATA), ManageAccounts(Capability.AUTH_MANAGE), ReportProblems(Capability.FEEDBACK);

    companion object {
        fun of(me: Me): List<Permission> = entries.filter { me.can(it.capability) }
    }
}

@Immutable
data class SettingsUiState(
    val server: String = "",
    val serverUrl: String = "",
    val userName: String? = null,
    val deviceName: String? = null,
    val deviceExpiresAt: String? = null,
    val serverVersion: String? = null,
    val permissions: List<Permission> = emptyList(),
    val notificationsOn: Boolean = true,
    val notificationsAction: ActionState = ActionState.Idle,
    val push: PushState = PushState.NotConfigured,
    /** The server lets agents call this device. */
    val calls: Boolean = false,
    val appearance: Appearance = Appearance.System,
    val dictation: DictationAvailability = DictationAvailability.Unknown,
    val dictationTesting: Boolean = false,
    /** Null: reporting is possible; otherwise why not. */
    val feedbackBlocked: FeedbackBlock? = null,
    val feedbackSending: Boolean = false,
)

enum class FeedbackBlock { NoPermission, ServerTooOld }

/**
 * Settings: server and device facts from `/me`, the notification master switch (`PATCH /device
 * notifications`), the theme, the dictation probe, "Report a problem" through the outbox, sign-out.
 */
class SettingsViewModel(private val app: AppGraph, private val session: SessionGraph) : ViewModel() {
    private val notificationsAction = MutableStateFlow<ActionState>(ActionState.Idle)
    private val pendingNotifications = MutableStateFlow<Boolean?>(null)
    private val dictationTesting = MutableStateFlow(false)
    private val feedbackSending = MutableStateFlow(false)
    private val effects = Channel<SettingsEffect>(Channel.BUFFERED)
    val effect = effects.receiveAsFlow()

    private val local = combine(notificationsAction, pendingNotifications, dictationTesting, feedbackSending) { action, pending, testing, sending ->
        Local(action, pending, testing, sending)
    }
    private data class Local(val action: ActionState, val pending: Boolean?, val testing: Boolean, val sending: Boolean)

    val ui: StateFlow<SettingsUiState> = combine(session.me.me, app.preferences.appearance, app.dictation.availability, PushRegistration.state, local) { me, appearance, dictation, push, l ->
        val data = me.data
        SettingsUiState(
            server = serverHost(session.connection.server),
            serverUrl = session.connection.server,
            userName = data?.name?.takeIf { it.isNotBlank() },
            deviceName = app.preferences.deviceName(session.connection.deviceId),
            deviceExpiresAt = data?.deviceExpiresAt,
            serverVersion = data?.serverVersion?.takeIf { it.isNotBlank() }?.take(12),
            permissions = data?.let(Permission::of).orEmpty(),
            notificationsOn = l.pending ?: data?.notifications ?: true,
            notificationsAction = l.action,
            push = push,
            calls = (data?.callsProtocol ?: 0) >= 1 && data?.can(Capability.PORTAL_MANAGE) == true,
            appearance = appearance,
            dictation = dictation,
            dictationTesting = l.testing,
            feedbackBlocked = when {
                data == null -> FeedbackBlock.ServerTooOld
                !data.can(Capability.FEEDBACK) -> FeedbackBlock.NoPermission
                data.feedbackProtocol < 1 -> FeedbackBlock.ServerTooOld
                else -> null
            },
            feedbackSending = l.sending,
        )
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), SettingsUiState(server = serverHost(session.connection.server)))

    /** The master switch: optimistic, rolled back with a snackbar when the server refuses. */
    fun setNotifications(enabled: Boolean) {
        if (notificationsAction.value == ActionState.Running) return
        pendingNotifications.value = enabled
        notificationsAction.value = ActionState.Running
        viewModelScope.launch {
            when (val result = session.me.patchDevice(DevicePatch(notifications = enabled))) {
                is ApiResult.Ok -> {
                    session.me.refresh(RefreshReason.Action)
                    notificationsAction.value = ActionState.Idle
                }
                is ApiResult.Err -> {
                    notificationsAction.value = ActionState.Failed(result.error.errorCode)
                    effects.trySend(SettingsEffect.NotificationsFailed)
                }
            }
            pendingNotifications.value = null
        }
    }

    fun setAppearance(value: Appearance) = app.preferences.setAppearance(value)

    fun testDictation() {
        if (dictationTesting.value) return
        dictationTesting.value = true
        viewModelScope.launch {
            try { app.dictation.check(force = true) } finally { dictationTesting.value = false }
        }
    }

    fun sendFeedback(type: FeedbackType, title: String, description: String, onDone: (FeedbackOutcome) -> Unit = {}) {
        if (feedbackSending.value || title.isBlank() || description.isBlank()) return
        feedbackSending.value = true
        viewModelScope.launch {
            val outcome = try {
                when (val result = session.feedback.report(type.wire, title, description, component = COMPONENT)) {
                    is OutboxResult.Accepted -> FeedbackOutcome.Sent
                    is OutboxResult.Rejected -> if (result.kind == FailureKind.Definitive) FeedbackOutcome.Failed else FeedbackOutcome.Queued
                    null -> FeedbackOutcome.Queued
                }
            } finally { feedbackSending.value = false }
            onDone(outcome)
            effects.trySend(SettingsEffect.Feedback(outcome))
        }
    }

    /** Local first: the pairing and caches go now; the server revoke is queued. */
    fun signOut() = app.signOut()

    companion object {
        /** The feedback `component` of reports from the phone. */
        const val COMPONENT = "android"
    }
}

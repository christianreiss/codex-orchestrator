package io.uggs.orchestrator.navigation

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.AppGraph
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.chat.ui.chatBadge
import io.uggs.orchestrator.feature.hosts.hostsBadge
import io.uggs.orchestrator.feature.inbox.inboxBadge
import io.uggs.orchestrator.feature.quotas.quotasBadge
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

/**
 * The shell's state (navigation/): which phase to show, the link banner and the destination
 * badges, all from the current session. One instance per activity.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ShellViewModel(private val graph: AppGraph) : ViewModel() {
    val phase: StateFlow<ShellPhase> = graph.session.flatMapLatest { session ->
        if (session == null) graph.sessionEnd.map { ShellPhase.Unpaired(it) }
        else combine(session.me.me, session.me.health, session.live.state, session.untrusted) { me, health, link, untrusted ->
            shellPhase(true, serverHost(session.connection.server), me.data, health, link, me.loadedAt, null, untrusted?.issuer)
        }
    }.stateIn(viewModelScope, SharingStarted.Eagerly, initial())

    /** Android holds this app's notifications back: Settings says so on its tab. The activity reports it on every resume. */
    private val notificationsBlocked = MutableStateFlow(false)
    fun setNotificationsBlocked(blocked: Boolean) { notificationsBlocked.value = blocked }

    /** Badges per destination, each from its feature's provider. */
    val badges: StateFlow<Map<Destination, NavBadge>> = graph.session.flatMapLatest { session ->
        if (session == null) flowOf(emptyMap())
        else combine(inboxBadge(session), quotasBadge(session), hostsBadge(session), notificationsBlocked, chatBadge(session)) { inbox, quotas, hosts, blocked, chat ->
            mapOf(
                Destination.Inbox to inbox, Destination.Quotas to quotas, Destination.Hosts to hosts, Destination.Chat to chat,
                Destination.Settings to if (blocked) NavBadge.Alert(R.string.settings_title_attention) else NavBadge.None,
            )
        }
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), emptyMap())

    val session: SessionGraph? get() = graph.session.value

    /** "Retry" in the banner and on the startup screens: re-read `/me`, reconnect, pump the outbox. */
    fun retry() { graph.session.value?.retry() }

    fun signOut() = graph.signOut()

    /** "Trust certificates installed on this device" on a paired device; [onResult] is false when nothing was saved. */
    fun trustInstalledCertificates(onResult: (Boolean) -> Unit) {
        viewModelScope.launch { onResult(graph.trustInstalledCertificates()) }
    }

    private fun initial(): ShellPhase {
        val session = graph.session.value ?: return ShellPhase.Unpaired(graph.sessionEnd.value)
        val me = session.me.me.value
        return shellPhase(true, serverHost(session.connection.server), me.data, session.me.health.value, session.live.state.value, me.loadedAt, null, session.untrusted.value?.issuer)
    }
}

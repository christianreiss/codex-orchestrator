package io.uggs.orchestrator.feature.hosts

import androidx.compose.runtime.Immutable
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.core.live.LinkState
import io.uggs.orchestrator.core.live.LiveScopes
import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.ApprovalsSnapshot
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.FleetWindow
import io.uggs.orchestrator.core.model.Host
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.Idempotency
import io.uggs.orchestrator.core.time.Clock
import io.uggs.orchestrator.core.time.tick
import io.uggs.orchestrator.data.LoadStatus
import io.uggs.orchestrator.data.RefreshReason
import io.uggs.orchestrator.domain.canSpawn
import io.uggs.orchestrator.domain.canStopSession
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.async
import kotlinx.coroutines.joinAll

/** A running or failed per-item action (no global busy flag). */
sealed interface HostAction {
    data object Running : HostAction
    data class Failed(val error: AppError) : HostAction
}

/** "End access for all hosts": the confirmation keeps a failed attempt's reason inside the dialog. */
@Immutable
data class FleetDialogState(val busy: Boolean = false, val error: AppError? = null)

sealed interface HostsEffect {
    /** A window was extended; [until] is the new deadline. */
    data class Extended(val shortName: String, val until: Long?) : HostsEffect
    data object Stopped : HostsEffect
}

@Immutable
data class HostsUiState(
    val model: HostsModel? = null,
    /** First load, nothing to show yet. */
    val loading: Boolean = true,
    val refreshing: Boolean = false,
    /** The last hosts read failed; older rows (if any) stay visible "as of [loadedAt]". */
    val error: AppError? = null,
    val loadedAt: Long? = null,
    /** The live link is up: actions need it (an offline list is shown, its actions are disabled). */
    val online: Boolean = false,
    val canStart: Boolean = false,
    /** `hosts.activate_insecure`: approvals, End and Extend. */
    val canManageAccess: Boolean = false,
    /** The server stops sessions and this device may do so. */
    val mayStop: Boolean = false,
    val now: Long = 0,
    /** Keys: `end:<host>`, `extend:<host>`, `stop:<session>`. */
    val actions: Map<String, HostAction> = emptyMap(),
    /** The host in the right pane of a wide window. */
    val selectedId: Long? = null,
    val fleetDialog: FleetDialogState? = null,
    private val sources: HostsSources? = null,
) {
    /** The page of host [id], from the same reads as the list; null when it is not (or no longer) listed. */
    fun detail(id: Long): HostDetailModel? = sources?.let { hostDetail(id, it.hosts, it.fleetWindow, it.approvals, it.agents, now) }

    /** An agent started from the app or the console, on a live link. */
    fun canStop(agent: AgentSession): Boolean = mayStop && canStopSession(agent, remoteStop = true, setOf(Capability.MESSAGING_MANAGE), fresh = online)
}

/** The reads behind the page, for the hosts opened from it. */
@Immutable
data class HostsSources(val hosts: List<Host>, val fleetWindow: FleetWindow?, val approvals: ApprovalsSnapshot?, val agents: List<AgentSession>)

/**
 * Hosts: which are there from `GET /hosts?view=fleet`, the open access windows from `/approvals`, this operator's agents
 * per host from `/agents`. One per pairing for the whole activity: the list and the page of a host are two entries of the
 * back stack that show the same reads.
 *
 * On a phone the route names the open host. In a wide window the right pane shows [HostsUiState.selectedId], seeded from
 * the route: choosing another host must not move the whole page.
 */
class HostsViewModel(private val session: SessionGraph) : ViewModel() {
    private val actions = MutableStateFlow<Map<String, HostAction>>(emptyMap())
    private val selected = MutableStateFlow<Long?>(null)
    private val fleetDialog = MutableStateFlow<FleetDialogState?>(null)
    private val effects = Channel<HostsEffect>(Channel.BUFFERED)
    val effect = effects.receiveAsFlow()

    /** Window deadlines lapse without an event: the list re-reads its clock every 15 s while shown. */
    private val clock = tick(Clock.System, 15_000)

    private val local = combine(actions, selected, fleetDialog) { a, s, f -> Triple(a, s, f) }
    private val data = combine(session.hosts.hosts, session.approvals.snapshot, session.agents.snapshot) { h, a, g -> Triple(h, a, g) }

    val ui: StateFlow<HostsUiState> = combine(session.me.me, data, session.live.state, clock, local) { me, (hosts, approvals, agents), link, now, (acts, sel, dialog) ->
        val current = me.data
        val caps = current?.capabilities?.toSet().orEmpty()
        val manage = current?.can(Capability.HOSTS_ACCESS) == true
        val list = hosts.data?.snapshot?.hosts
        val approvalsData = approvals.data?.takeIf { manage }
        val fleet = hosts.data?.snapshot?.fleetWindow
        val online = link is LinkState.Live
        val sources = list?.let { HostsSources(it, fleet, approvalsData, agents.data?.agents.orEmpty()) }
        HostsUiState(
            model = list?.let { buildHostsModel(it, fleet, approvalsData, now) },
            loading = list == null && hosts.status !is LoadStatus.Failed,
            refreshing = hosts.status == LoadStatus.Refreshing,
            error = hosts.error,
            loadedAt = hosts.loadedAt,
            online = online,
            canStart = canSpawn(caps),
            canManageAccess = manage,
            mayStop = (current?.remoteStopProtocol ?: 0) >= 1 && Capability.MESSAGING_MANAGE in caps,
            now = now,
            actions = acts,
            selectedId = sel,
            fleetDialog = dialog,
            sources = sources,
        )
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), HostsUiState())

    fun select(id: Long?) { selected.value = id }

    /** Pull-to-refresh: awaits the real reads. */
    suspend fun refreshAll() {
        listOf(
            viewModelScope.async { session.hosts.refresh(RefreshReason.Pull) },
            viewModelScope.async { session.approvals.refresh(RefreshReason.Pull) },
            viewModelScope.async { session.agents.refresh(RefreshReason.Pull) },
        ).joinAll()
    }

    fun retry() { viewModelScope.launch { session.hosts.refresh(RefreshReason.Action) } }

    /** The screen is shown: the 60 s hosts backstop runs, and a stale list is read again. */
    fun visible(shown: Boolean) {
        session.sync.setVisible(LiveScopes.HOSTS, shown)
        if (shown) viewModelScope.launch { session.hosts.refresh(RefreshReason.Open) }
    }

    private fun running(key: String) = actions.value[key] == HostAction.Running

    private fun settle(key: String, result: ApiResult<*>) = actions.update { map ->
        when (result) {
            is ApiResult.Ok -> map - key
            is ApiResult.Err -> map + (key to HostAction.Failed(result.error))
        }
    }

    /** "End" on one host's window; refused (409) while the fleet window covers it. */
    fun endWindow(hostId: Long) {
        val key = "end:$hostId"
        if (running(key) || running("extend:$hostId")) return
        // A new attempt on the row replaces the failure line of either action.
        actions.update { it - "extend:$hostId" + (key to HostAction.Running) }
        viewModelScope.launch {
            val result = session.approvals.disableWindow(hostId)
            settle(key, result)
            session.hosts.refresh(RefreshReason.Action)
        }
    }

    /** "Extend +1 h": the server adds the hour to an open window's deadline (`insecure/enable` is additive). */
    fun extendWindow(hostId: Long, shortName: String) {
        val key = "extend:$hostId"
        if (running(key) || running("end:$hostId")) return
        // A new attempt on the row replaces the failure line of either action.
        actions.update { it - "end:$hostId" + (key to HostAction.Running) }
        viewModelScope.launch {
            val result = session.approvals.enableWindow(hostId, EXTEND_MINUTES)
            settle(key, result)
            if (result is ApiResult.Ok) effects.trySend(HostsEffect.Extended(shortName, io.uggs.orchestrator.core.time.epochMillis(result.value.enabledUntil)))
            session.hosts.refresh(RefreshReason.Action)
        }
    }

    fun askEndFleet() { if (fleetDialog.value == null) fleetDialog.value = FleetDialogState() }
    fun cancelEndFleet() { if (fleetDialog.value?.busy != true) fleetDialog.value = null }

    /** The confirmed "End access for all hosts": the dialog closes only when the server confirms. */
    fun endFleet() {
        if (fleetDialog.value?.busy == true) return
        fleetDialog.value = FleetDialogState(busy = true)
        viewModelScope.launch {
            when (val result = session.approvals.closeFleetWindow()) {
                is ApiResult.Ok -> fleetDialog.value = null
                is ApiResult.Err -> fleetDialog.value = FleetDialogState(error = result.error)
            }
            session.hosts.refresh(RefreshReason.Action)
        }
    }

    /** Stops an agent that was started from the app or the console (confirmed on the page). */
    fun stop(sessionId: String) {
        val key = "stop:$sessionId"
        if (running(key)) return
        val agent = session.agents.agent(sessionId)
        val me = session.me.current
        if (!canStopSession(agent, (me?.remoteStopProtocol ?: 0) >= 1, me?.capabilities?.toSet().orEmpty(), fresh = session.live.state.value is LinkState.Live)) return
        actions.update { it + (key to HostAction.Running) }
        viewModelScope.launch {
            val result = session.starts.stop(sessionId, stopKeys.getOrPut(sessionId) { Idempotency.newKey() })
            settle(key, result)
            // A failure stays as `stop:<id>` in [actions] and shows inline at the agent until the next attempt.
            if (result is ApiResult.Ok) { stopKeys.remove(sessionId); effects.trySend(HostsEffect.Stopped) }
            session.agents.refresh(RefreshReason.Action)
        }
    }

    private val stopKeys = mutableMapOf<String, String>()

    override fun onCleared() { session.sync.setVisible(LiveScopes.HOSTS, false) }

    companion object {
        const val EXTEND_MINUTES = 60
    }
}

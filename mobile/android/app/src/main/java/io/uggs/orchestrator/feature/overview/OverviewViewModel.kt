package io.uggs.orchestrator.feature.overview

import androidx.compose.runtime.Immutable
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import io.uggs.orchestrator.feature.quotas.EngineUsage
import io.uggs.orchestrator.feature.quotas.engineUsage
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.core.live.LiveScopes
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.data.AccountsData
import io.uggs.orchestrator.data.HostsData
import io.uggs.orchestrator.data.RefreshReason
import io.uggs.orchestrator.data.Resource
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

/** One part of Overview that reads its own list. A part this device may not see is left out, never shown as 0. */
sealed interface Part<out T> {
    data object Hidden : Part<Nothing>
    data object Loading : Part<Nothing>
    data class Failed(val error: AppError) : Part<Nothing>
    /** [stale]: the last read failed, this is the last known value. */
    data class Ready<T>(val value: T, val stale: Boolean = false) : Part<T>

    val data: T? get() = (this as? Ready<T>)?.value
    /** Read, and its last read succeeded; a part this device does not see counts as read. */
    val current: Boolean get() = this == Hidden || (this is Ready && !stale)
}

/** Usage and counts; what needs you and who works comes from the agents list's own state. */
@Immutable
data class OverviewUiState(
    val usage: Part<List<EngineUsage>> = Part.Loading,
    val hosts: Part<HostCounts> = Part.Loading,
    val accounts: Part<AccountCounts> = Part.Loading,
    val now: Long = 0,
)

private fun <D, T> part(allowed: Boolean, resource: Resource<D>, map: (D) -> T?): Part<T> {
    if (!allowed) return Part.Hidden
    val data = resource.data
    if (data != null) return map(data)?.let { Part.Ready(it, stale = resource.error != null) } ?: Part.Hidden
    val error = resource.error
    return if (error != null && error !is AppError.Local) Part.Failed(error) else Part.Loading
}

/** Pure, unit tested. An older server without the account view leaves usage and accounts out. */
fun overviewUi(me: Me?, accounts: Resource<AccountsData>, hosts: Resource<HostsData>, now: Long): OverviewUiState {
    val seesAccounts = me != null && me.canAll(Capability.ADMIN_READ, Capability.AUTH_READ_METADATA) && (me.accountsProtocol ?: 0) >= 1
    val seesHosts = me != null && me.can(Capability.ADMIN_READ)
    return OverviewUiState(
        usage = if (me == null) Part.Loading else part(seesAccounts, accounts) { data -> data.takeIf { it.supported }?.snapshot?.engines?.map { engineUsage(it, now) } },
        hosts = if (me == null) Part.Loading else part(seesHosts, hosts) { hostCounts(it.snapshot) },
        accounts = if (me == null) Part.Loading else part(seesAccounts, accounts) { data -> data.takeIf { it.supported }?.snapshot?.let(::accountCounts) },
        now = now,
    )
}

class OverviewViewModel(private val session: SessionGraph, private val clock: () -> Long = System::currentTimeMillis) : ViewModel() {
    private val minutes: Flow<Long> = flow {
        while (true) {
            val now = clock()
            emit(now)
            delay(60_000 - now % 60_000)
        }
    }

    val state: StateFlow<OverviewUiState> = combine(session.me.me, session.accounts.accounts, session.hosts.hosts, minutes) { me, accounts, hosts, now ->
        overviewUi(me.data, accounts, hosts, now)
    }.distinctUntilChanged().stateIn(
        viewModelScope, SharingStarted.WhileSubscribed(5_000),
        overviewUi(session.me.current, session.accounts.accounts.value, session.hosts.hosts.value, clock()),
    )

    init {
        val me = session.me.current
        // A list this session has not read yet is read now; later the live channel and the backstops keep it fresh.
        if (me?.canAll(Capability.ADMIN_READ, Capability.AUTH_READ_METADATA) == true && session.accounts.accounts.value.let { it.data == null && !it.isLoading }) {
            viewModelScope.launch { session.accounts.refresh(RefreshReason.Open) }
        }
        if (me?.can(Capability.ADMIN_READ) == true && session.hosts.hosts.value.let { it.data == null && !it.isLoading }) {
            viewModelScope.launch { session.hosts.refresh(RefreshReason.Open) }
        }
    }

    /** The foreground backstops of both lists run while the page is on screen. */
    fun setVisible(visible: Boolean) {
        session.sync.setVisible(LiveScopes.QUOTAS, visible, by = "overview")
        session.sync.setVisible(LiveScopes.HOSTS, visible, by = "overview")
    }

    /** Pull to refresh: the agents list refreshes itself and the accounts, this adds the hosts. */
    fun refreshHosts() {
        if (session.me.current?.can(Capability.ADMIN_READ) == true) viewModelScope.launch { session.hosts.refresh(RefreshReason.Pull) }
    }

    override fun onCleared() = setVisible(false)
}

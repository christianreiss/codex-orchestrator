package io.uggs.orchestrator.feature.quotas

import androidx.compose.runtime.Immutable
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.core.live.LiveScopes
import io.uggs.orchestrator.core.model.AccountsSnapshot
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.data.AccountsData
import io.uggs.orchestrator.data.LoadStatus
import io.uggs.orchestrator.data.RefreshReason
import io.uggs.orchestrator.data.Resource
import io.uggs.orchestrator.domain.QuotaAlert
import io.uggs.orchestrator.domain.quotaAlert
import io.uggs.orchestrator.navigation.NavBadge
import io.uggs.orchestrator.ui.components.StatusTone
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

/** What the Quotas screen shows as a whole. */
sealed interface QuotasPhase {
    /** First load, nothing to show yet: skeleton blocks. */
    data object Loading : QuotasPhase
    /** `/me.accounts_protocol` missing (or the route 404s): "Server update needed for quotas", never the old view. */
    data object ServerUpdateNeeded : QuotasPhase
    /** The first load failed: a full error with Retry. */
    data class Failed(val error: AppError) : QuotasPhase
    /** The server has no account for any switched-on engine. */
    data object Empty : QuotasPhase
    data class Content(val snapshot: AccountsSnapshot) : QuotasPhase
}

@Immutable
data class QuotasUiState(
    val phase: QuotasPhase = QuotasPhase.Loading,
    /** When the shown data was read (app-bar "Updated 14:02"). */
    val loadedAt: Long? = null,
    val refreshing: Boolean = false,
    /** A refresh failed while older data stays visible ("Couldn't refresh · showing data from 14:02"). */
    val refreshError: AppError? = null,
    /** Wall clock for relative resets, ticking once a minute while the screen is shown. */
    val now: Long = 0,
)

/** The Quotas phase from `/me` and the accounts resource (pure; unit tested). */
fun quotasPhase(me: Me?, resource: Resource<AccountsData>): QuotasPhase {
    if (me != null && (me.accountsProtocol ?: 0) < 1) return QuotasPhase.ServerUpdateNeeded
    val data = resource.data
    if (data != null && !data.supported) return QuotasPhase.ServerUpdateNeeded
    if (data == null) {
        val status = resource.status
        return if (status is LoadStatus.Failed) QuotasPhase.Failed(status.error) else QuotasPhase.Loading
    }
    return if (data.snapshot.engines.isEmpty()) QuotasPhase.Empty else QuotasPhase.Content(data.snapshot)
}

/**
 * The Quotas screen state (PLAN §1.4 Quotas). Read-only: the server judges every account and pool; this only
 * picks the phase, keeps the last good data on a failed refresh and ticks a minute clock for "in 1 h 20 m".
 */
class QuotasViewModel(private val session: SessionGraph, private val clock: () -> Long = System::currentTimeMillis) : ViewModel() {
    private val pulling = MutableStateFlow(false)

    private val minutes: Flow<Long> = flow {
        while (true) {
            val now = clock()
            emit(now)
            delay(60_000 - now % 60_000)
        }
    }

    val state: StateFlow<QuotasUiState> = combine(session.me.me, session.accounts.accounts, pulling, minutes) { me, resource, pull, now ->
        QuotasUiState(
            phase = quotasPhase(me.data, resource),
            loadedAt = resource.loadedAt,
            refreshing = pull || resource.status == LoadStatus.Refreshing,
            refreshError = if (resource.data != null) (resource.status as? LoadStatus.Failed)?.error else null,
            now = now,
        )
    }.distinctUntilChanged().stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), QuotasUiState(now = clock()))

    init {
        // A session that has not read the accounts yet (the scope came up before this screen) reads them now.
        if (session.accounts.accounts.value.data == null && !session.accounts.accounts.value.isLoading) {
            viewModelScope.launch { session.accounts.refresh(RefreshReason.Open) }
        }
    }

    /** Pull-to-refresh and the app-bar button: the indicator stays until the read is done. */
    fun refresh() {
        if (pulling.value) return
        pulling.value = true
        viewModelScope.launch {
            try { session.accounts.refresh(RefreshReason.Pull) } finally { pulling.value = false }
        }
    }

    /** "Check again" on "Server update needed": re-reads `/me` (the flag) and the accounts. */
    fun checkAgain() {
        viewModelScope.launch {
            session.me.refresh(RefreshReason.Action)
            session.accounts.refresh(RefreshReason.Action)
        }
    }

    /** The 5-minute foreground backstop runs only while the Quotas screen is shown (PLAN §2.3). */
    fun setVisible(visible: Boolean) = session.sync.setVisible(LiveScopes.QUOTAS, visible)

    override fun onCleared() { session.sync.setVisible(LiveScopes.QUOTAS, false) }
}

/** The Quotas tab badge: red or amber dot (PLAN §1.2); nothing while the server cannot send accounts. */
fun quotasNavBadge(me: Me?, data: AccountsData?): NavBadge {
    if (me != null && (me.accountsProtocol ?: 0) < 1) return NavBadge.None
    if (data == null || !data.supported) return NavBadge.None
    return when (quotaAlert(data.snapshot)) {
        QuotaAlert.Danger -> NavBadge.Dot(StatusTone.Error)
        QuotaAlert.Warning -> NavBadge.Dot(StatusTone.Warning)
        QuotaAlert.None -> NavBadge.None
    }
}

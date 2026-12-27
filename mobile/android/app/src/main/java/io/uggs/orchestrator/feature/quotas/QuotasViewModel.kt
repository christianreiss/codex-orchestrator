package io.uggs.orchestrator.feature.quotas

import androidx.compose.runtime.Immutable
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.core.live.LinkState
import io.uggs.orchestrator.core.live.LiveScopes
import io.uggs.orchestrator.core.model.AccountsSnapshot
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.model.QuotaPolicy
import io.uggs.orchestrator.core.model.QuotaPolicyResponse
import io.uggs.orchestrator.core.model.SupersededDrain
import io.uggs.orchestrator.core.model.VerifyResponse
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.FailureKind
import io.uggs.orchestrator.core.network.Idempotency
import io.uggs.orchestrator.core.network.failureKind
import io.uggs.orchestrator.data.AccountsData
import io.uggs.orchestrator.data.LoadStatus
import io.uggs.orchestrator.data.RefreshReason
import io.uggs.orchestrator.data.Resource
import io.uggs.orchestrator.domain.QuotaAlert
import io.uggs.orchestrator.domain.loginNeedsYou
import io.uggs.orchestrator.domain.quotaAlert
import io.uggs.orchestrator.feature.hosts.FleetDialogState
import io.uggs.orchestrator.navigation.NavBadge
import io.uggs.orchestrator.ui.components.StatusTone
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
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
    /** Whether the account sheet offers actions, and if not, why. */
    val manage: ManageState = ManageState.NoServerSupport,
    /** Keys: `<verb>:<account>` with verb `drain`, `stop`, `pause`, `resume`, `verify`, `limits`. */
    val actions: Map<String, AccountAction> = emptyMap(),
    val dialog: AccountDialog? = null,
) {
    val canManage: Boolean get() = manage == ManageState.Allowed
    fun busy(account: Long): Boolean = actions.any { (key, action) -> action == AccountAction.Running && key.endsWith(":$account") }
}

/** A running or failed per-account action (no global busy flag). */
sealed interface AccountAction {
    data object Running : AccountAction
    data class Failed(val error: AppError) : AccountAction
}

/** Why the account sheet does or does not offer actions. */
enum class ManageState { Allowed, NoPermission, NoServerSupport, Offline }

/**
 * Actions need the `auth.manage` right, a server that says `account_actions_protocol` 1 and the live link
 * (an offline list is shown, its actions are not). A 403 on an action ([forbidden]) counts as a missing right.
 */
fun accountManageState(me: Me?, online: Boolean, forbidden: Boolean = false): ManageState = when {
    me == null -> ManageState.NoServerSupport
    me.accountActionsProtocol < 1 -> ManageState.NoServerSupport
    !me.can(Capability.AUTH_MANAGE) || forbidden -> ManageState.NoPermission
    !online -> ManageState.Offline
    else -> ManageState.Allowed
}

enum class AccountDialogKind { Drain, StopDrain, Pause, Limits }

/** The one open account dialog: [progress] keeps a failed attempt's reason inside it; [limits] is the policy read. */
@Immutable
data class AccountDialog(
    val kind: AccountDialogKind,
    val engine: String,
    val account: Long,
    val progress: FleetDialogState = FleetDialogState(),
    val limits: LimitsLoad = LimitsLoad.None,
)

sealed interface LimitsLoad {
    data object None : LimitsLoad
    data object Loading : LimitsLoad
    data class Loaded(val policy: QuotaPolicyResponse) : LimitsLoad
    data class Failed(val error: AppError) : LimitsLoad
}

/** What to do with the quota policy when the limits dialog saves. */
sealed interface PolicyChange {
    data object UseDefaults : PolicyChange
    data class Set(val policy: QuotaPolicy) : PolicyChange
}

sealed interface QuotasEffect {
    data class DrainStarted(val target: Int, val superseded: List<SupersededDrain>) : QuotasEffect
    data object DrainStopped : QuotasEffect
    data object Paused : QuotasEffect
    data object Resumed : QuotasEffect
    data object LimitsSaved : QuotasEffect
    data class Verified(val result: VerifyResponse) : QuotasEffect
}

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
 * The Quotas screen state (Quotas). Read-only: the server judges every account and pool; this only
 * picks the phase, keeps the last good data on a failed refresh and ticks a minute clock for "in 1 h 20 m".
 */
class QuotasViewModel(private val session: SessionGraph, private val clock: () -> Long = System::currentTimeMillis) : ViewModel() {
    private val pulling = MutableStateFlow(false)
    private val actions = MutableStateFlow<Map<String, AccountAction>>(emptyMap())
    private val dialog = MutableStateFlow<AccountDialog?>(null)
    /** A 403 on an action: the right is gone, the sheet falls back to the read-only note. */
    private val forbidden = MutableStateFlow(false)
    private val effects = Channel<QuotasEffect>(Channel.BUFFERED)
    val effect = effects.receiveAsFlow()
    /** One idempotency key per operator intent, kept across retries of a lost or failed answer. */
    private val keys = mutableMapOf<String, String>()

    private val minutes: Flow<Long> = flow {
        while (true) {
            val now = clock()
            emit(now)
            delay(60_000 - now % 60_000)
        }
    }

    private val local = combine(pulling, actions, dialog, forbidden) { pull, acts, dlg, denied -> Local(pull, acts, dlg, denied) }

    private data class Local(val pulling: Boolean, val actions: Map<String, AccountAction>, val dialog: AccountDialog?, val forbidden: Boolean)

    val state: StateFlow<QuotasUiState> = combine(session.me.me, session.accounts.accounts, minutes, session.live.state, local) { me, resource, now, link, local ->
        QuotasUiState(
            phase = quotasPhase(me.data, resource),
            loadedAt = resource.loadedAt,
            refreshing = local.pulling || resource.status == LoadStatus.Refreshing,
            refreshError = if (resource.data != null) (resource.status as? LoadStatus.Failed)?.error else null,
            now = now,
            manage = accountManageState(me.data, link is LinkState.Live, local.forbidden),
            actions = local.actions,
            dialog = local.dialog,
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

    fun openDialog(kind: AccountDialogKind, engine: String, account: Long) {
        if (dialog.value != null) return
        dialog.value = AccountDialog(kind, engine, account, limits = if (kind == AccountDialogKind.Limits) LimitsLoad.Loading else LimitsLoad.None)
        if (kind == AccountDialogKind.Limits) loadLimits(account)
    }

    /** The dialog stays while a request is in flight. */
    fun closeDialog() { if (dialog.value?.progress?.busy != true) dialog.value = null }

    fun retryLimits() { dialog.value?.takeIf { it.kind == AccountDialogKind.Limits }?.let { d -> dialog.value = d.copy(limits = LimitsLoad.Loading); loadLimits(d.account) } }

    private fun loadLimits(account: Long) {
        viewModelScope.launch {
            val result = session.accounts.quotaPolicy(account)
            if (result is ApiResult.Err && result.error is AppError.Forbidden) denied()
            dialog.update { d ->
                if (d == null || d.kind != AccountDialogKind.Limits || d.account != account) d
                else d.copy(limits = when (result) { is ApiResult.Ok -> LimitsLoad.Loaded(result.value); is ApiResult.Err -> LimitsLoad.Failed(result.error) })
            }
        }
    }

    private fun denied() { forbidden.value = true; dialog.value = null }

    /** Sends [send] with this intent's key; the key is kept for a retry unless the server gave its final answer. */
    private suspend fun <T> call(op: String, send: suspend (String) -> ApiResult<T>): ApiResult<T> {
        val result = send(keys.getOrPut(op) { Idempotency.newKey() })
        if (result is ApiResult.Ok || (result is ApiResult.Err && result.error.failureKind() == FailureKind.Definitive)) keys.remove(op)
        return result
    }

    /** One account action: Running while in flight; a failure shows in the open dialog, else inline at the account. */
    private fun <T> act(verb: String, account: Long, op: String, send: suspend (String) -> ApiResult<T>, done: (T) -> QuotasEffect) {
        val key = "$verb:$account"
        if (actions.value[key] == AccountAction.Running) return
        val inDialog = dialog.value?.account == account
        actions.update { it + (key to AccountAction.Running) }
        if (inDialog) dialog.update { it?.copy(progress = FleetDialogState(busy = true)) }
        viewModelScope.launch {
            when (val result = call(op, send)) {
                is ApiResult.Ok -> {
                    actions.update { it - key }
                    if (inDialog) dialog.value = null
                    effects.trySend(done(result.value))
                }
                is ApiResult.Err -> {
                    if (result.error is AppError.Forbidden) denied()
                    actions.update { if (inDialog) it - key else it + (key to AccountAction.Failed(result.error)) }
                    if (inDialog) dialog.update { it?.copy(progress = FleetDialogState(error = result.error)) }
                }
            }
        }
    }

    fun startDrain(account: Long, target: Int, overdrive: Boolean) =
        act("drain", account, "drain:$account:$target:$overdrive", { session.accounts.startDrain(account, target, overdrive, it) }) { QuotasEffect.DrainStarted(target, it.superseded) }

    fun stopDrain(account: Long) =
        act("stop", account, "stop:$account", { session.accounts.stopDrain(account, it) }) { QuotasEffect.DrainStopped }

    fun pause(account: Long) =
        act("pause", account, "pause:$account", { session.accounts.patch(account, "paused", null, it) }) { QuotasEffect.Paused }

    fun resume(account: Long) =
        act("resume", account, "resume:$account", { session.accounts.patch(account, "enabled", null, it) }) { QuotasEffect.Resumed }

    fun verify(account: Long) =
        act("verify", account, "verify:$account", { session.accounts.verify(account, it) }) { QuotasEffect.Verified(it) }

    /** Saves the limits dialog: the reserve first (when [reserve] changed), then the policy (when [policy] changed). */
    fun saveLimits(account: Long, reserve: Int?, policy: PolicyChange?) {
        val key = "limits:$account"
        if (actions.value[key] == AccountAction.Running || (reserve == null && policy == null)) return
        actions.update { it + (key to AccountAction.Running) }
        dialog.update { it?.copy(progress = FleetDialogState(busy = true)) }
        viewModelScope.launch {
            var failure: AppError? = null
            if (reserve != null) {
                val result = call("reserve:$account:$reserve") { session.accounts.patch(account, null, reserve, it) }
                if (result is ApiResult.Err) failure = result.error
            }
            if (failure == null && policy != null) {
                val body = (policy as? PolicyChange.Set)?.policy
                val result = call("policy:$account:$body") { session.accounts.setQuotaPolicy(account, body, it) }
                if (result is ApiResult.Err) failure = result.error
            }
            actions.update { it - key }
            if (failure == null) { dialog.value = null; effects.trySend(QuotasEffect.LimitsSaved) }
            else {
                if (failure is AppError.Forbidden) denied()
                dialog.update { it?.copy(progress = FleetDialogState(error = failure)) }
            }
        }
    }

    fun dismissFailure(key: String) = actions.update { if (it[key] is AccountAction.Failed) it - key else it }

    /** The 5-minute foreground backstop runs only while the Quotas screen is shown. */
    fun setVisible(visible: Boolean) = session.sync.setVisible(LiveScopes.QUOTAS, visible)

    override fun onCleared() { session.sync.setVisible(LiveScopes.QUOTAS, false) }
}

/** The badge of Accounts: how many need a sign-in, or a red dot when no account can work; nothing while the server cannot send accounts. */
fun quotasNavBadge(me: Me?, data: AccountsData?): NavBadge {
    if (me != null && (me.accountsProtocol ?: 0) < 1) return NavBadge.None
    if (data == null || !data.supported) return NavBadge.None
    val signIns = data.snapshot.engines.sumOf { engine -> engine.accounts.count(::loginNeedsYou) }
    return when {
        signIns > 0 -> NavBadge.Count(signIns, StatusTone.Attention)
        quotaAlert(data.snapshot) == QuotaAlert.Danger -> NavBadge.Dot(StatusTone.Error)
        else -> NavBadge.None
    }
}

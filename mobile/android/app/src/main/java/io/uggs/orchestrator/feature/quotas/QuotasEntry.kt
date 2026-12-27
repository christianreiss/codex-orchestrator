package io.uggs.orchestrator.feature.quotas

import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.PagerState
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.compose.LifecycleStartEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.core.model.AccountsSnapshot
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.domain.engineNeedsYou
import io.uggs.orchestrator.domain.findAccount
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.navigation.NavBadge
import io.uggs.orchestrator.navigation.QuotasRoute
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppScaffold
import io.uggs.orchestrator.ui.components.EmptyState
import io.uggs.orchestrator.ui.components.ErrorState
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.SkeletonList
import io.uggs.orchestrator.ui.components.StateAction
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.contentWidth
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Space
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch

/** The console's Accounts page ("Open in console"). */
const val CONSOLE_ACCOUNTS = "/admin/accounts"

/** Accounts; [route] carries the engine to open and the account whose sheet to open (deep links). */
@Composable
fun QuotasEntry(session: SessionGraph, route: QuotasRoute, nav: AppNavigator, modifier: Modifier = Modifier) {
    val vm: QuotasViewModel = viewModel(key = "quotas:" + session.connection.owner) { QuotasViewModel(session) }
    val state by vm.state.collectAsStateWithLifecycle()
    val me by session.me.me.collectAsStateWithLifecycle()
    LifecycleStartEffect(vm) {
        vm.setVisible(true)
        onStopOrDispose { vm.setVisible(false) }
    }
    val snackbar = remember { SnackbarHostState() }
    val resources = LocalResources.current
    LaunchedEffect(vm) {
        vm.effect.collect { effect -> snackbar.showSnackbar(effectText(effect, resources)) }
    }
    QuotasScreen(
        state, route, onRefresh = vm::refresh, onCheckAgain = vm::checkAgain, onConsole = { nav.openConsole(CONSOLE_ACCOUNTS) },
        modifier = modifier, actions = AccountActions.of(vm), snackbar = snackbar,
        onHost = if (me.data?.can(Capability.ADMIN_READ) == true) nav::openHost else null,
    )
}

/** The snackbar sentence of a finished account action. */
private fun effectText(effect: QuotasEffect, resources: android.content.res.Resources): String = when (effect) {
    is QuotasEffect.DrainStarted -> {
        val target = resources.getString(R.string.quotas_percent, effect.target)
        val ended = effect.superseded.firstOrNull()
        if (ended == null) resources.getString(R.string.quotas_done_drain_started, target)
        else resources.getString(R.string.quotas_done_drain_started_ended, target, effect.superseded.joinToString(", ") { it.accountLabel ?: resources.getString(R.string.quotas_account_other) })
    }
    QuotasEffect.DrainStopped -> resources.getString(R.string.quotas_done_drain_stopped)
    QuotasEffect.Paused -> resources.getString(R.string.quotas_done_paused)
    QuotasEffect.Resumed -> resources.getString(R.string.quotas_done_resumed)
    QuotasEffect.LimitsSaved -> resources.getString(R.string.quotas_done_limits)
    is QuotasEffect.Verified -> verifyOutcome(effect.result).let { outcome ->
        if (outcome.ok) resources.getString(R.string.quotas_done_verified)
        else outcome.reason?.let { resources.getString(R.string.quotas_done_verify_failed, it) } ?: resources.getString(R.string.quotas_done_verify_failed_plain)
    }
}

/** The Accounts badge: how many sign-ins need somebody; a dot when it is something else only a person can repair. */
fun quotasBadge(session: SessionGraph): Flow<NavBadge> =
    combine(session.me.me, session.accounts.accounts) { me, accounts -> quotasNavBadge(me.data, accounts.data) }.distinctUntilChanged()

/**
 * The accounts, as on the console: one tab per engine, swipe or tap to change it, and on each page the accounts with their
 * bars. [onHost] opens a host from the list of running sessions; null where this device may not see hosts.
 */
@Composable
fun QuotasScreen(
    state: QuotasUiState,
    route: QuotasRoute,
    onRefresh: () -> Unit,
    onCheckAgain: () -> Unit,
    onConsole: () -> Unit,
    modifier: Modifier = Modifier,
    actions: AccountActions = AccountActions.None,
    snackbar: SnackbarHostState = remember { SnackbarHostState() },
    onHost: ((String) -> Unit)? = null,
) {
    // "engine/id" of the open sheet; it shows the account's current data and closes when the account is gone.
    var open by rememberSaveable { mutableStateOf<String?>(null) }
    val snapshot = (state.phase as? QuotasPhase.Content)?.snapshot
    val usages = remember(snapshot, state.now) { snapshot?.engines.orEmpty().map { engineUsage(it, state.now) } }
    // The page to start with is chosen once, when the accounts are there: the link's engine, else the first that needs somebody.
    val pager = if (snapshot != null) rememberPagerState(initialPage = firstPage(snapshot, route)) { usages.size } else null
    val tabs = pager != null && usages.size > 1
    val scope = rememberCoroutineScope()
    AppScaffold(
        stringResource(R.string.nav_quotas), modifier.testTag("screen-quotas"),
        actions = { if (state.phase is QuotasPhase.Empty) UpdatedButton(state, onRefresh) },
        // While the sheet is open it shows the results itself (the sheet window covers this host).
        snackbarHost = { if (open == null) SnackbarHost(snackbar) },
        contentMaxWidth = MaxWidth.List,
        pinned = if (tabs) { {
            EngineTabs(usages, state.now, pager, { scope.launch { pager.animateScrollToPage(it) } }, Modifier.contentWidth(MaxWidth.List).padding(horizontal = Layout.gutter - Space.half))
        } } else null,
        pinnedEdge = tabs,
    ) { padding ->
        when (val phase = state.phase) {
            QuotasPhase.Loading -> SkeletonList(Modifier.contentWidth(MaxWidth.List).padding(top = Space.s4).testTag("quotas-loading"))
            QuotasPhase.ServerUpdateNeeded -> EmptyState(
                stringResource(R.string.quotas_server_update_title), Modifier.testTag("quotas-server-update"), icon = AppIcons.Hosts,
                body = stringResource(R.string.quotas_server_update_body), tone = StatusTone.Attention,
                primary = StateAction(stringResource(R.string.quotas_check_again), onCheckAgain),
            )
            is QuotasPhase.Failed -> ErrorState(stringResource(R.string.quotas_load_failed), Modifier.testTag("quotas-error"), body = stringResource(R.string.quotas_load_failed_body), onRetry = onRefresh)
            QuotasPhase.Empty -> EmptyState(
                stringResource(R.string.quotas_empty_title), Modifier.testTag("quotas-empty"), icon = AppIcons.Accounts,
                body = stringResource(R.string.quotas_empty_body), primary = StateAction(stringResource(R.string.quotas_open_console), onConsole),
            )
            is QuotasPhase.Content -> if (pager != null) QuotasContent(
                phase.snapshot, usages, state, route, pager, padding, open, { open = it },
                PageActions(actions, onRefresh, { engine, account -> open = "$engine/$account" }, onConsole, onHost), snackbar,
            )
        }
    }
}

private fun firstPage(snapshot: AccountsSnapshot, route: QuotasRoute): Int {
    val linked = findAccount(snapshot, route.engine, route.account)?.first?.engine ?: route.engine
    return snapshot.engines.indexOfFirst { it.engine == linked }.takeIf { it >= 0 } ?: snapshot.engines.indexOfFirst(::engineNeedsYou).coerceAtLeast(0)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun QuotasContent(
    snapshot: AccountsSnapshot,
    usages: List<EngineUsage>,
    state: QuotasUiState,
    route: QuotasRoute,
    pager: PagerState,
    padding: PaddingValues,
    open: String?,
    setOpen: (String?) -> Unit,
    page: PageActions,
    snackbar: SnackbarHostState,
) {
    // A deep link opens its page and its sheet once (not again after closing it or rotating).
    var linkHandled by rememberSaveable(route.engine, route.account) { mutableStateOf(false) }
    LaunchedEffect(route.engine, route.account, snapshot) {
        if (linkHandled || (route.engine == null && route.account == null)) return@LaunchedEffect
        val target = findAccount(snapshot, route.engine, route.account)
        if (route.account != null && target == null) return@LaunchedEffect // Not loaded (yet): wait for the next snapshot.
        val at = snapshot.engines.indexOfFirst { it.engine == (target?.first?.engine ?: route.engine) }
        if (at >= 0) pager.scrollToPage(at)
        if (target != null) setOpen("${target.first.engine}/${target.second.id}")
        linkHandled = true
    }

    PullToRefreshBox(state.refreshing, page.onRefresh, Modifier.fillMaxSize().testTag("quotas-pull")) {
        HorizontalPager(pager, Modifier.fillMaxSize(), key = { snapshot.engines.getOrNull(it)?.engine ?: it }) { index ->
            val engine = snapshot.engines.getOrNull(index) ?: return@HorizontalPager
            val usage = usages.getOrNull(index) ?: return@HorizontalPager
            EnginePage(engine, usage, state, rememberLazyListState(), page, named = snapshot.engines.size == 1, bottom = padding)
        }
    }

    val selected = open?.let { findAccount(snapshot, it.substringBefore('/'), it.substringAfter('/')) }
    val gone = open != null && selected == null
    LaunchedEffect(gone) { if (gone) setOpen(null) }
    if (selected != null) AccountSheet(selected.first, selected.second, state, page.account, snackbar, onConsole = page.onConsole, onDismiss = { setOpen(null) })
    // The dialogs sit above the sheet; they close with the sheet's account, or when the right is gone.
    state.dialog?.let { AccountDialogHost(it, snapshot, page.account) }
}

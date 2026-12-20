package io.uggs.orchestrator.feature.quotas

import androidx.compose.foundation.clickable
import androidx.compose.ui.semantics.Role
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyGridState
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LifecycleStartEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.core.model.AccountsSnapshot
import io.uggs.orchestrator.core.model.PoolCode
import io.uggs.orchestrator.core.model.UsageCode
import io.uggs.orchestrator.core.time.epochMillis
import io.uggs.orchestrator.domain.QuotaAlert
import io.uggs.orchestrator.domain.findAccount
import io.uggs.orchestrator.domain.loginNeedsYou
import io.uggs.orchestrator.domain.quotaSummary
import io.uggs.orchestrator.domain.summaryAlert
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.navigation.NavBadge
import io.uggs.orchestrator.navigation.QuotasRoute
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppScaffold
import io.uggs.orchestrator.ui.components.EmptyState
import io.uggs.orchestrator.ui.components.ErrorState
import io.uggs.orchestrator.ui.components.InlineError
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.SkeletonRow
import io.uggs.orchestrator.ui.components.StateAction
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.WindowClass
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.components.contentWidth
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.tabular
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch

/** The console's Accounts page ("Open in console"). */
const val CONSOLE_ACCOUNTS = "/admin/accounts"

/** Quotas; [route] carries the engine to scroll to and the account whose sheet to open (deep links). */
@Composable
fun QuotasEntry(session: SessionGraph, route: QuotasRoute, nav: AppNavigator, modifier: Modifier = Modifier) {
    val vm: QuotasViewModel = viewModel(key = "quotas:" + session.connection.owner) { QuotasViewModel(session) }
    val state by vm.state.collectAsStateWithLifecycle()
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

/** The Quotas badge: a red or amber dot. */
fun quotasBadge(session: SessionGraph): Flow<NavBadge> =
    combine(session.me.me, session.accounts.accounts) { me, accounts -> quotasNavBadge(me.data, accounts.data) }.distinctUntilChanged()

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
) {
    // "engine/id" of the open sheet; it shows the account's current data and closes when the account is gone.
    var open by rememberSaveable { mutableStateOf<String?>(null) }
    AppScaffold(
        stringResource(R.string.nav_quotas), modifier.testTag("screen-quotas"),
        actions = { if (state.phase is QuotasPhase.Content || state.phase is QuotasPhase.Empty) UpdatedButton(state, onRefresh) },
        // While the sheet is open it shows the results itself (the sheet window covers this host).
        snackbarHost = { if (open == null) SnackbarHost(snackbar) },
    ) { padding ->
        when (val phase = state.phase) {
            QuotasPhase.Loading -> QuotasSkeleton()
            QuotasPhase.ServerUpdateNeeded -> EmptyState(
                stringResource(R.string.quotas_server_update_title), Modifier.testTag("quotas-server-update"), icon = AppIcons.Hosts,
                body = stringResource(R.string.quotas_server_update_body), tone = StatusTone.Attention,
                primary = StateAction(stringResource(R.string.quotas_check_again), onCheckAgain),
            )
            is QuotasPhase.Failed -> ErrorState(stringResource(R.string.quotas_load_failed), Modifier.testTag("quotas-error"), body = stringResource(R.string.quotas_load_failed_body), onRetry = onRefresh)
            QuotasPhase.Empty -> EmptyState(
                stringResource(R.string.quotas_empty_title), Modifier.testTag("quotas-empty"), icon = AppIcons.Quotas,
                body = stringResource(R.string.quotas_empty_body), primary = StateAction(stringResource(R.string.quotas_open_console), onConsole),
            )
            is QuotasPhase.Content -> QuotasContent(phase.snapshot, state, route, padding, open, { open = it }, actions, snackbar, onRefresh, onConsole)
        }
    }
}

/** "⟳ 14:02": when the shown data was read; tap to refresh. A spinner replaces the glyph while reading. */
@Composable
private fun UpdatedButton(state: QuotasUiState, onRefresh: () -> Unit) {
    val at = state.loadedAt?.let { clockText(it) }
    val description = at?.let { stringResource(R.string.quotas_refresh_a11y, it) } ?: stringResource(R.string.quotas_refresh)
    // The button keeps its role, click action and disabled state; only the visible text is replaced by the sentence.
    TextButton(onRefresh, Modifier.heightIn(min = Size.TouchMin).testTag("quotas-refresh").semantics { contentDescription = description }, enabled = !state.refreshing) {
        if (state.refreshing) CircularProgressIndicator(Modifier.size(Size.IconSmall), strokeWidth = 2.dp)
        else Icon(AppIcons.Refresh, null, Modifier.size(Size.IconSmall))
        // At large font scales the time alone keeps the "Quotas" title readable; the description keeps the full sentence.
        val large = LocalConfiguration.current.fontScale > 1.3f
        if (at != null) Text(if (large) at else stringResource(R.string.quotas_updated_at, at), Modifier.padding(start = Space.s2).clearAndSetSemantics {}, style = MaterialTheme.typography.labelLarge.tabular, maxLines = 1)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun QuotasContent(
    snapshot: AccountsSnapshot,
    state: QuotasUiState,
    route: QuotasRoute,
    padding: PaddingValues,
    open: String?,
    setOpen: (String?) -> Unit,
    actions: AccountActions,
    snackbar: SnackbarHostState,
    onRefresh: () -> Unit,
    onConsole: () -> Unit,
) {
    val grid = rememberLazyGridState()
    val scope = rememberCoroutineScope()
    // A deep link opens its sheet once (not again after closing it or rotating).
    var linkHandled by rememberSaveable(route.engine, route.account) { mutableStateOf(false) }
    val summary = quotaSummary(snapshot)
    val headerItems = 1 + (if (showEngineDials(snapshot, LocalConfiguration.current.fontScale)) 1 else 0) + (if (state.refreshError != null) 1 else 0)
    val engineIndex = { engine: String -> snapshot.engines.indexOfFirst { it.engine == engine }.takeIf { it >= 0 }?.plus(headerItems) }

    LaunchedEffect(route.engine, route.account, snapshot) {
        if (linkHandled || (route.engine == null && route.account == null)) return@LaunchedEffect
        val target = findAccount(snapshot, route.engine, route.account)
        if (route.account != null && target == null) return@LaunchedEffect // Not loaded (yet): wait for the next snapshot.
        (target?.first?.engine ?: route.engine)?.let(engineIndex)?.let { grid.scrollToItem(it) }
        if (target != null) setOpen("${target.first.engine}/${target.second.id}")
        linkHandled = true
    }

    PullToRefreshBox(state.refreshing, onRefresh, Modifier.fillMaxSize().testTag("quotas-pull")) {
        QuotasGrid(snapshot, state, grid, padding, summaryClick = {
            summary.firstProblemEngine?.let(engineIndex)?.let { scope.launch { grid.animateScrollToItem(it) } }
        }, onDial = { engine -> engineIndex(engine)?.let { scope.launch { grid.animateScrollToItem(it) } } },
            onAccount = { engine, account -> setOpen("$engine/$account") }, onRefresh = onRefresh)
    }

    val selected = open?.let { key ->
        val engine = key.substringBefore('/')
        findAccount(snapshot, engine, key.substringAfter('/'))
    }
    val gone = open != null && selected == null
    LaunchedEffect(gone) { if (gone) setOpen(null) }
    if (selected != null) AccountSheet(selected.first, selected.second, state, actions, snackbar, onConsole = onConsole, onDismiss = { setOpen(null) })
    // The dialogs sit above the sheet; they close with the sheet's account, or when the right is gone.
    state.dialog?.let { AccountDialogHost(it, snapshot, actions) }
}

@Composable
private fun QuotasGrid(
    snapshot: AccountsSnapshot,
    state: QuotasUiState,
    grid: LazyGridState,
    padding: PaddingValues,
    summaryClick: () -> Unit,
    onDial: (String) -> Unit,
    onAccount: (String, Long) -> Unit,
    onRefresh: () -> Unit,
) {
    val expanded = Layout.windowClass == WindowClass.Expanded
    val gutter = Layout.gutter
    val dials = showEngineDials(snapshot, LocalConfiguration.current.fontScale)
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        LazyVerticalGrid(
            columns = if (expanded) GridCells.Adaptive(400.dp) else GridCells.Fixed(1),
            modifier = Modifier.contentWidth(if (expanded) MaxWidth.Grid else MaxWidth.List).fillMaxSize().testTag("quotas-list"),
            state = grid,
            contentPadding = PaddingValues(start = gutter, end = gutter, top = Space.s2, bottom = Space.s6 + padding.calculateBottomPadding()),
            horizontalArrangement = Arrangement.spacedBy(Space.s4),
            verticalArrangement = Arrangement.spacedBy(Space.s4),
        ) {
            item(key = "summary", span = { GridItemSpan(maxLineSpan) }) { SummaryStrip(snapshot, state.now, summaryClick) }
            if (dials) item(key = "dials", span = { GridItemSpan(maxLineSpan) }) { EngineDialRow(snapshot, state.now, onDial) }
            val error = state.refreshError
            if (error != null) item(key = "refresh-error", span = { GridItemSpan(maxLineSpan) }) {
                InlineError(
                    stringResource(R.string.quotas_refresh_failed), Modifier.testTag("quotas-refresh-error"),
                    asOf = state.loadedAt?.let { stringResource(R.string.quotas_as_of, clockText(it)) }, onRetry = onRefresh,
                )
            }
            items(snapshot.engines, key = { "engine:" + it.engine }) { engine ->
                EngineBlock(engine, state.now, onAccount = { onAccount(engine.engine, it.id) })
            }
        }
    }
}

/**
 * What needs the operator first (operator rule C1). A sign-in or an engine without a usable account is a red strip that
 * names the engine (tap: scroll to it). Anything that resolves by itself (a hot pace, near quota, a cooldown) is never a
 * banner: one plain line, "Nothing needs you · Claude: pace too hot · 1 account in cooldown until 8:10".
 */
@Composable
private fun SummaryStrip(snapshot: AccountsSnapshot, now: Long, onClick: () -> Unit) {
    val summary = quotaSummary(snapshot)
    val byEngine = snapshot.engines.associateBy { it.engine }
    val cooling = snapshot.engines.flatMap { it.accounts }.mapNotNull { it.usage }
        .filter { it.code == UsageCode.CooldownRefused || it.code == UsageCode.CooldownCeiling }
    val firstBack = cooling.mapNotNull { epochMillis(it.until)?.takeIf { at -> at > now } }.minOrNull()
    val coolingText = when {
        cooling.isEmpty() -> null
        firstBack != null -> pluralStringResource(R.plurals.quotas_summary_cooldown_until, cooling.size, cooling.size, whenText(firstBack, now))
        else -> pluralStringResource(R.plurals.quotas_summary_cooldown, cooling.size, cooling.size)
    }
    if (summaryAlert(snapshot) == QuotaAlert.None && summary.hotOnly.isEmpty()) {
        // Plain information only: muted text, no container, no glyph that reads as a warning.
        val notices = summary.notices.mapNotNull(byEngine::get).map { engine ->
            val pool = engine.pool?.takeIf { it.code != PoolCode.Ok && it.code != PoolCode.Unknown }
            stringResource(R.string.quotas_summary_engine, engineName(engine.engine), poolText(pool!!.code, pool.count))
        }
        val text = (listOf(stringResource(R.string.quotas_summary_ok)) + notices + listOfNotNull(coolingText)).joinToString(" · ")
        Text(text, Modifier.fillMaxWidth().testTag("quotas-summary").padding(horizontal = Space.s1, vertical = Space.s1),
            style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        return
    }
    // Every engine that needs the operator is named with its reason: the pool state when the pool says so, else the
    // login. With nothing to name (a server level alone) the strip says the server reports a problem.
    val clauses = summary.needsYou.mapNotNull(byEngine::get).map { engine ->
        val pool = engine.pool?.takeIf { it.code == PoolCode.LoginsAttention || it.code == PoolCode.NoUsable }
        val login = engine.accounts.firstOrNull(::loginNeedsYou)?.login?.code
        when {
            pool != null -> stringResource(R.string.quotas_summary_engine, engineName(engine.engine), poolText(pool.code, pool.count))
            login != null -> stringResource(R.string.quotas_summary_engine, engineName(engine.engine), stringResource(loginLabel(login)))
            else -> stringResource(R.string.quotas_summary_server)
        }
    }
    // Too hot carries an action, so it counts (D-17) in the warning tone; with a red item the strip stays red.
    val hotClauses = summary.hotOnly.mapNotNull(byEngine::get).map { stringResource(R.string.quotas_summary_hot, engineName(it.engine)) }
    val redOnly = summary.needsYou.isNotEmpty() || summaryAlert(snapshot) != QuotaAlert.None
    val all = (if (summary.needsYou.isEmpty() && redOnly) listOf(stringResource(R.string.quotas_summary_server)) else clauses) + hotClauses
    val text = when {
        all.isEmpty() -> stringResource(R.string.quotas_summary_server)
        !redOnly -> (listOf(pluralStringResource(R.plurals.quotas_summary_needs_you, all.size, all.size)) + all).joinToString(" · ")
        all.size == 1 -> all.single()
        else -> (listOf(pluralStringResource(R.plurals.quotas_summary_attention, all.size, all.size)) + all).joinToString(" · ")
    }
    val tone = if (redOnly) StatusTone.Error else StatusTone.Warning
    val colors = tone.colors()
    val showLabel = stringResource(R.string.quotas_summary_show)
    val clickable = if (summary.allOk) Modifier else Modifier.clickable(onClickLabel = showLabel, role = Role.Button, onClick = onClick)
    Surface(Modifier.fillMaxWidth(), shape = AppShape.Card, color = colors.container, contentColor = colors.onContainer) {
        Row(
            clickable.testTag("quotas-summary").heightIn(min = Size.TouchMin).padding(horizontal = Space.s4, vertical = Space.s2).semantics(mergeDescendants = true) {},
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3),
        ) {
            Icon(if (redOnly) AppIcons.Error else AppIcons.Warning, null, Modifier.size(Size.IconSmall), tint = colors.onContainer)
            Text(text, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
            if (!summary.allOk) Icon(AppIcons.Chevron, null, Modifier.size(Size.IconSmall), tint = colors.onContainer)
        }
    }
}

/** First load: two engine-shaped placeholders, no spinner. */
@Composable
private fun QuotasSkeleton() {
    val loading = stringResource(R.string.loading)
    // The same grid as the content (width, columns, gutters), so nothing jumps when the data arrives.
    val expanded = Layout.windowClass == WindowClass.Expanded
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        LazyVerticalGrid(
            columns = if (expanded) GridCells.Adaptive(400.dp) else GridCells.Fixed(1),
            modifier = Modifier.contentWidth(if (expanded) MaxWidth.Grid else MaxWidth.List).fillMaxSize().testTag("quotas-loading").semantics { contentDescription = loading },
            contentPadding = PaddingValues(horizontal = Layout.gutter, vertical = Space.s2),
            horizontalArrangement = Arrangement.spacedBy(Space.s4),
            verticalArrangement = Arrangement.spacedBy(Space.s4),
            userScrollEnabled = false,
        ) {
            item(span = { GridItemSpan(maxLineSpan) }) {
                Surface(Modifier.fillMaxWidth().heightIn(min = Size.TouchMin), shape = AppShape.Card, color = MaterialTheme.colorScheme.surfaceContainerLow) {}
            }
            items(2) {
                Surface(Modifier.fillMaxWidth(), shape = AppShape.Card, color = MaterialTheme.colorScheme.surfaceContainerLow) {
                    Column(Modifier.padding(vertical = Space.s2)) { repeat(3) { index -> SkeletonRow(widthFraction = if (index == 0) 0.45f else 0.75f) } }
                }
            }
        }
    }
}

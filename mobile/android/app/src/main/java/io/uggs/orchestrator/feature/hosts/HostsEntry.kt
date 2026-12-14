package io.uggs.orchestrator.feature.hosts

import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle
import androidx.lifecycle.ViewModelStoreOwner
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.LocalViewModelStoreOwner
import androidx.lifecycle.viewmodel.compose.viewModel
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.domain.hostsNeedingYou
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.navigation.HostsRoute
import io.uggs.orchestrator.navigation.ListDetail
import io.uggs.orchestrator.navigation.NavBadge
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppScaffold
import io.uggs.orchestrator.ui.components.AppSheet
import io.uggs.orchestrator.ui.components.ConfirmDialog
import io.uggs.orchestrator.ui.components.EmptyState
import io.uggs.orchestrator.ui.components.ErrorState
import io.uggs.orchestrator.ui.components.InlineError
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.SectionHeader
import io.uggs.orchestrator.ui.components.SkeletonList
import io.uggs.orchestrator.ui.components.StateAction
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.components.glyphSize
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.components.contentWidth
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Space
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

/**
 * Hosts: a verdict line, "Needs attention", then every other host. Open access is no section: a host row says it in
 * muted words and its End and Extend are in the host detail; only the fleet window has a line under the verdict. [route].host is the selected host: a sheet on phones, the right
 * pane at ≥ 840 dp.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun HostsEntry(session: SessionGraph, route: HostsRoute, nav: AppNavigator, modifier: Modifier = Modifier) {
    // One view model per pairing for the whole activity: opening a host from another tab must not reset the list.
    val owner = (LocalActivity.current as? ViewModelStoreOwner) ?: checkNotNull(LocalViewModelStoreOwner.current)
    val vm: HostsViewModel = viewModel(viewModelStoreOwner = owner, key = "hosts:" + session.connection.owner) { HostsViewModel(session) }
    val state by vm.ui.collectAsStateWithLifecycle()
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val resources = LocalResources.current
    var pulling by remember { mutableStateOf(false) }

    LaunchedEffect(route.host) { route.host?.toLongOrNull()?.let(vm::select) }
    LifecycleResumeEffect(vm) { vm.visible(true); onPauseOrDispose { vm.visible(false) } }
    LaunchedEffect(vm) {
        vm.effect.collect { effect ->
            val text = when (effect) {
                is HostsEffect.Extended -> {
                    val name = effect.shortName.ifEmpty { resources.getString(R.string.hosts_host_unknown) }
                    effect.until?.let { resources.getString(R.string.hosts_window_extended, name, clockTime(it)) }
                        ?: resources.getString(R.string.hosts_window_extended_no_time, name)
                }
                is HostsEffect.Stopped -> resources.getString(R.string.hosts_stopped)
            }
            snackbar.showSnackbar(text)
        }
    }

    val twoPane = Layout.windowClass.twoPane
    val detailActions = { id: Long, shortName: String ->
        HostDetailActions(
            // On phones the detail is a sheet: it closes before another sheet or screen opens over it.
            onStart = { if (!twoPane) vm.select(null); nav.startAgent(id.toString()) },
            onConsole = { nav.openConsole("/admin/hosts/$id") },
            onReview = { request -> if (!twoPane) vm.select(null); nav.openApproval(request) },
            onOpenAgent = { session -> if (!twoPane) vm.select(null); nav.openConversation(session) },
            onStop = vm::stop,
            stoppable = vm::stoppable,
            onEnd = { vm.endWindow(id) },
            onExtend = { vm.extendWindow(id, shortName) },
        )
    }

    AppScaffold(stringResource(R.string.nav_hosts), modifier.testTag("screen-hosts"), snackbarHost = { SnackbarHost(snackbar) }) { padding ->
        val list: @Composable () -> Unit = {
            PullToRefreshBox(
                isRefreshing = pulling,
                onRefresh = { scope.launch { pulling = true; try { vm.refreshAll() } finally { pulling = false } } },
                modifier = Modifier.fillMaxSize(),
            ) {
                HostsList(state, vm, nav, twoPane)
            }
        }
        Box(Modifier.fillMaxSize().padding(padding)) {
            if (twoPane) {
                ListDetail(list = list, detail = {
                    val selected = state.selected
                    when {
                        selected != null -> Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).testTag("host-detail")
                            .contentWidth(MaxWidth.Form).padding(horizontal = Layout.gutter, vertical = Space.s4), verticalArrangement = Arrangement.spacedBy(Space.s3)) {
                            HostDetailContent(selected, state, detailActions(selected.row.id, selected.row.shortName))
                        }
                        state.selectedId != null && state.model != null -> EmptyState(stringResource(R.string.hosts_detail_gone), Modifier.testTag("host-detail-gone"), icon = AppIcons.Hosts, tone = StatusTone.Neutral)
                        else -> EmptyState(stringResource(R.string.hosts_select_title), Modifier.testTag("host-detail-empty"), icon = AppIcons.Hosts,
                            body = stringResource(R.string.hosts_select_body), tone = StatusTone.Neutral)
                    }
                })
            } else list()
        }
    }

    // Phones: the host detail is a sheet; dismissing it clears the selection.
    if (!twoPane && state.selectedId != null) {
        AppSheet(onDismiss = { vm.select(null) }, modifier = Modifier.testTag("sheet-host")) {
            val selected = state.selected
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).testTag("host-detail").padding(horizontal = Layout.gutter),
                verticalArrangement = Arrangement.spacedBy(Space.s3)) {
                if (selected != null) HostDetailContent(selected, state, detailActions(selected.row.id, selected.row.shortName))
                else if (state.model != null) Text(stringResource(R.string.hosts_detail_gone), Modifier.padding(vertical = Space.s4), style = MaterialTheme.typography.bodyLarge)
            }
        }
    }

    state.fleetDialog?.let { dialog ->
        ConfirmDialog(
            title = stringResource(R.string.hosts_fleet_confirm_title),
            body = stringResource(R.string.hosts_fleet_confirm_body),
            confirmLabel = stringResource(R.string.hosts_fleet_confirm),
            onConfirm = vm::endFleet,
            onDismiss = vm::cancelEndFleet,
            destructive = true,
            busy = dialog.busy,
            error = dialog.error?.let { stringResource(R.string.hosts_fleet_failed, hostsErrorText(it)) },
            busyLabel = stringResource(R.string.action_ending),
        )
    }
}

@Composable
private fun HostsList(state: HostsUiState, vm: HostsViewModel, nav: AppNavigator, twoPane: Boolean) {
    val model = state.model
    when {
        model == null && state.loading -> SkeletonList(Modifier.testTag("hosts-loading"))
        model == null -> ErrorState(stringResource(R.string.hosts_load_failed), Modifier.testTag("hosts-error"),
            body = state.error?.let { hostsErrorText(it) }, onRetry = vm::retry)
        model.empty -> EmptyState(stringResource(R.string.hosts_empty_title), Modifier.testTag("hosts-empty"), icon = AppIcons.Hosts,
            body = stringResource(R.string.hosts_empty_body), secondary = StateAction(stringResource(R.string.hosts_detail_console)) { nav.openConsole("/admin/hosts") })
        else -> LazyColumn(Modifier.fillMaxSize().testTag("hosts-list"), contentPadding = PaddingValues(bottom = Space.s6)) {
            item(key = "summary") {
                // The list pane keeps one left edge: section headers, summary and access cards all start at Space.s4.
                Column(Modifier.contentWidth(MaxWidth.List).padding(horizontal = Space.s4, vertical = Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                    HostsSummary(model)
                    model.fleetWindowUntil?.let { until ->
                        FleetWindowRow(until, state.online, state.canManageAccess, busy = state.fleetDialog?.busy == true, onEnd = vm::askEndFleet)
                    }
                    val error = state.error
                    if (error != null) InlineError(stringResource(R.string.hosts_load_failed) + ": " + hostsErrorText(error), Modifier.testTag("hosts-stale"),
                        asOf = state.loadedAt?.let { stringResource(R.string.hosts_as_of, clockTime(it)) }, onRetry = vm::retry)
                }
            }
            if (model.attention.isNotEmpty()) {
                item(key = "h-attention") { SectionHeader(stringResource(R.string.hosts_section_attention), Modifier.contentWidth(MaxWidth.List), count = model.attention.size, tone = StatusTone.Attention) }
                items(model.attention, key = { "a:${it.id}" }) { row -> HostListRow(row, state, vm, nav, twoPane) }
            }
            if (model.hosts.isNotEmpty()) {
                item(key = "h-hosts") { SectionHeader(stringResource(R.string.hosts_section_hosts), Modifier.contentWidth(MaxWidth.List), count = model.hosts.size) }
                items(model.hosts, key = { "h:${it.id}" }) { row -> HostListRow(row, state, vm, nav, twoPane) }
            }
        }
    }
}

@Composable
private fun HostListRow(row: HostRowModel, state: HostsUiState, vm: HostsViewModel, nav: AppNavigator, twoPane: Boolean) {
    HostRow(
        row, state.now, canStart = state.canStart, online = state.online, selected = twoPane && state.selectedId == row.id,
        onOpen = { vm.select(row.id) }, onStart = { nav.startAgent(row.id.toString()) },
        onReview = if (state.canManageAccess) nav::openApproval else null,
        modifier = Modifier.contentWidth(MaxWidth.List),
    )
}

/**
 * The Hosts badge: the hosts in "Needs attention", by the same rule as the section (a waiting access request this
 * device may answer, or a host not installed yet). Offline hosts and problems that repair themselves never count.
 */
fun hostsBadge(session: SessionGraph): Flow<NavBadge> =
    combine(session.hosts.hosts, session.approvals.snapshot, session.me.me) { hosts, approvals, me ->
        val list = hosts.data?.snapshot?.hosts ?: return@combine 0
        val manage = me.data?.can(Capability.HOSTS_ACCESS) == true
        hostsNeedingYou(list, requestsByHost(approvals.data?.takeIf { manage }, System.currentTimeMillis()).keys)
    }
        .distinctUntilChanged()
        .map { count -> if (count > 0) NavBadge.Count(count, StatusTone.Attention) else NavBadge.None }

/**
 * The verdict first (the console's words and fact order): "2 hosts need attention" with the attention glyph, or
 * "Nothing needs attention" in muted ink; then the facts in muted ink, "3 offline · 5 of 9 online". Offline is plain
 * status and never raises the lead (operator rule C1).
 */
@Composable
private fun HostsSummary(model: HostsModel) {
    val attention = model.attention.size
    val tone = StatusTone.Attention.colors().foreground
    val sep = stringResource(R.string.hosts_summary_separator)
    val lead = if (attention > 0) pluralStringResource(R.plurals.hosts_summary_attention, attention, attention) else stringResource(R.string.hosts_summary_calm)
    val facts = listOfNotNull(
        model.offline.takeIf { it > 0 }?.let { stringResource(R.string.hosts_summary_offline, it) },
        stringResource(R.string.hosts_summary_online, model.online, model.total),
    )
    Row(Modifier.testTag("hosts-summary").semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite }, verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(Space.s1)) {
        if (attention > 0) {
            val line = with(LocalDensity.current) { MaterialTheme.typography.bodyMedium.lineHeight.toDp() }
            Box(Modifier.height(line), contentAlignment = Alignment.Center) { Icon(AppIcons.Attention, null, Modifier.size(glyphSize(Size.IconInline)), tint = tone) }
        }
        Text(
            buildAnnotatedString {
                withStyle(MaterialTheme.typography.labelLarge.toSpanStyle().copy(color = if (attention > 0) tone else MaterialTheme.colorScheme.onSurfaceVariant)) { append(lead) }
                append(sep + facts.joinToString(sep))
            },
            style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

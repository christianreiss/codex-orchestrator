package io.uggs.orchestrator.feature.hosts

import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.lifecycle.ViewModelStoreOwner
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.LocalViewModelStoreOwner
import androidx.lifecycle.viewmodel.compose.viewModel
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.domain.HostGroup
import io.uggs.orchestrator.domain.hostsNeedingYou
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.navigation.HostsRoute
import io.uggs.orchestrator.navigation.ListDetail
import io.uggs.orchestrator.navigation.NavBadge
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppScaffold
import io.uggs.orchestrator.ui.components.ConfirmDialog
import io.uggs.orchestrator.ui.components.EmptyState
import io.uggs.orchestrator.ui.components.ErrorState
import io.uggs.orchestrator.ui.components.GroupBand
import io.uggs.orchestrator.ui.components.HostName
import io.uggs.orchestrator.ui.components.InlineError
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.ListEmpty
import io.uggs.orchestrator.ui.components.ListTools
import io.uggs.orchestrator.ui.components.MenuChoice
import io.uggs.orchestrator.ui.components.MenuHeading
import io.uggs.orchestrator.ui.components.Narrowed
import io.uggs.orchestrator.ui.components.RowDivider
import io.uggs.orchestrator.ui.components.SecondaryButton
import io.uggs.orchestrator.ui.components.SkeletonList
import io.uggs.orchestrator.ui.components.StateAction
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.components.contentWidth
import io.uggs.orchestrator.ui.components.glyphSize
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

/**
 * Hosts, as on the console: how many are gone, a search with a filter, and every host in the groups Offline and Online,
 * what needs you first. A row opens the page of its host: on a phone a page of its own ([route].host), from 840 dp the
 * right pane.
 */
@Composable
fun HostsEntry(session: SessionGraph, route: HostsRoute, nav: AppNavigator, modifier: Modifier = Modifier) {
    // One view model per pairing for the whole activity: opening a host from another tab must not reset the list.
    val owner = (LocalActivity.current as? ViewModelStoreOwner) ?: checkNotNull(LocalViewModelStoreOwner.current)
    val vm: HostsViewModel = viewModel(viewModelStoreOwner = owner, key = "hosts:" + session.connection.owner) { HostsViewModel(session) }
    val state by vm.ui.collectAsStateWithLifecycle()
    val snackbar = remember { SnackbarHostState() }
    val twoPane = Layout.windowClass.twoPane
    val opened = route.host?.toLongOrNull()

    // The route opens its host once: a choice made since in the right pane survives a rotation and the way back to this page.
    var applied by rememberSaveable { mutableStateOf<Long?>(null) }
    LaunchedEffect(opened) { if (opened != null && opened != applied) { applied = opened; vm.select(opened) } }
    // Turned upright or folded, the page goes on with the host chosen beside the list.
    var chosen by rememberSaveable { mutableStateOf<Long?>(null) }
    LaunchedEffect(twoPane) { chosen?.takeIf { !twoPane }?.let { id -> chosen = null; if (id != opened) nav.openHost(id.toString()) } }
    // Above the one or two panes: the list keeps its search when the window is turned.
    var filter by rememberSaveable(session.connection.owner, stateSaver = HostFilterSaver) { mutableStateOf(HostFilter()) }
    LifecycleResumeEffect(vm) { vm.visible(true); onPauseOrDispose { vm.visible(false) } }
    HostsEffects(vm, snackbar)

    when {
        twoPane -> ListDetail(
            list = { HostsPage(state, vm, nav, filter, { filter = it }, snackbar, selectedId = state.selectedId, onOpen = { vm.select(it); chosen = it }) },
            detail = {
                state.selectedId?.let { id -> key(id) { HostPage(id, state, vm, nav, onBack = null) } }
                    ?: EmptyState(stringResource(R.string.hosts_select_title), Modifier.testTag("host-detail-empty"), icon = AppIcons.Hosts, body = stringResource(R.string.hosts_select_body), tone = StatusTone.Neutral)
            },
            modifier = modifier,
        )
        opened != null -> HostPage(opened, state, vm, nav, onBack = nav::back, modifier, snackbar)
        else -> HostsPage(state, vm, nav, filter, { filter = it }, snackbar, selectedId = null, onOpen = { nav.openHost(it.toString()) }, modifier)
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

/** What an action leaves behind is said once, on whichever of the two pages is open. */
@Composable
private fun HostsEffects(vm: HostsViewModel, snackbar: SnackbarHostState) {
    val resources = LocalResources.current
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
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun PullToRead(vm: HostsViewModel, content: @Composable () -> Unit) {
    var pulling by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    PullToRefreshBox(pulling, { scope.launch { pulling = true; try { vm.refreshAll() } finally { pulling = false } } }, Modifier.fillMaxSize()) { content() }
}

/** The list with its head; [selectedId] is the host open beside it. */
@Composable
private fun HostsPage(
    state: HostsUiState, vm: HostsViewModel, nav: AppNavigator, filter: HostFilter, onFilter: (HostFilter) -> Unit, snackbar: SnackbarHostState,
    selectedId: Long?, onOpen: (Long) -> Unit, modifier: Modifier = Modifier,
) {
    val model = state.model
    AppScaffold(
        stringResource(R.string.nav_hosts), modifier.testTag("screen-hosts"), snackbarHost = { SnackbarHost(snackbar) },
        pinned = if (model == null || model.empty) null else ({
            Column(Modifier.contentWidth(MaxWidth.List).padding(horizontal = Layout.gutter).padding(bottom = Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s3)) {
                // A list that could not be read again says so itself; its old numbers are not repeated above it.
                if (state.error == null) HostsLead(model)
                HostTools(model, filter, onFilter)
            }
        }),
    ) { padding ->
        PullToRead(vm) {
            when {
                model == null && state.loading -> SkeletonList(Modifier.contentWidth(MaxWidth.List).testTag("hosts-loading"))
                model == null -> ErrorState(stringResource(R.string.hosts_load_failed), Modifier.testTag("hosts-error"), body = state.error?.let { hostsErrorText(it) }, onRetry = vm::retry)
                model.empty -> EmptyState(stringResource(R.string.hosts_empty_title), Modifier.testTag("hosts-empty"), icon = AppIcons.Hosts,
                    body = stringResource(R.string.hosts_empty_body), secondary = StateAction(stringResource(R.string.hosts_detail_console)) { nav.openConsole("/admin/hosts") })
                else -> HostsList(state, model, filter, vm, nav, selectedId, onOpen, PaddingValues(bottom = padding.calculateBottomPadding() + Space.s6)) { onFilter(filter.copy(query = "", show = HostShow.All)) }
            }
        }
    }
}

@Composable
private fun HostTools(model: HostsModel, filter: HostFilter, onFilter: (HostFilter) -> Unit) {
    val chosen = stringResource(filter.show.label)
    ListTools(
        filter.query, { onFilter(filter.copy(query = it)) }, stringResource(R.string.hosts_search), "hosts-search",
        filterLabel = stringResource(R.string.hosts_filter),
        narrowed = if (filter.show == HostShow.All) emptyList() else listOf(Narrowed(chosen, stringResource(R.string.inbox_filter_remove, chosen), "narrowed-show") { onFilter(filter.copy(show = HostShow.All)) }),
    ) { close ->
        MenuHeading(stringResource(R.string.hosts_show))
        HostShow.entries.forEach { choice ->
            MenuChoice(stringResource(choice.label), filter.show == choice, { onFilter(filter.copy(show = choice)); close() }, Modifier.testTag("filter-show:${choice.name.lowercase()}"), count = model.hosts.count { it.passes(choice) })
        }
        HorizontalDivider(Modifier.padding(vertical = Space.s1), color = MaterialTheme.colorScheme.outlineVariant)
        MenuHeading(stringResource(R.string.hosts_sort))
        HostSort.entries.forEach { choice -> MenuChoice(stringResource(choice.label), filter.sort == choice, { onFilter(filter.copy(sort = choice)); close() }, Modifier.testTag("sort:${choice.name.lowercase()}")) }
    }
}

private val HostShow.label: Int get() = when (this) {
    HostShow.All -> R.string.hosts_show_all
    HostShow.Online -> R.string.hosts_status_online
    HostShow.Offline -> R.string.hosts_status_offline
    HostShow.NeedsYou -> R.string.inbox_section_needs_you
}

private val HostSort.label: Int get() = when (this) {
    HostSort.State -> R.string.hosts_sort_state
    HostSort.Name -> R.string.hosts_sort_name
    HostSort.LastContact -> R.string.hosts_sort_contact
}

@Composable
private fun HostsList(
    state: HostsUiState, model: HostsModel, filter: HostFilter, vm: HostsViewModel, nav: AppNavigator,
    selectedId: Long?, onOpen: (Long) -> Unit, padding: PaddingValues, onClear: () -> Unit,
) {
    val list = remember(model, filter) { hostListItems(model, filter) }
    val width = Modifier.contentWidth(MaxWidth.List)
    LazyColumn(Modifier.fillMaxSize().testTag("hosts-list"), contentPadding = padding) {
        state.error?.let { error ->
            item(key = "stale") {
                InlineError(stringResource(R.string.hosts_load_failed) + ": " + hostsErrorText(error), width.padding(horizontal = Layout.gutter, vertical = Space.s2).testTag("hosts-stale"),
                    asOf = state.loadedAt?.let { stringResource(R.string.hosts_as_of, clockTime(it)) }, onRetry = vm::retry)
            }
        }
        model.fleetWindowUntil?.let { until ->
            item(key = "fleet-window") { FleetWindowRow(until, state.online, state.canManageAccess, busy = state.fleetDialog?.busy == true, onEnd = vm::askEndFleet, modifier = width) }
        }
        if (list.isEmpty()) item(key = "no-match") {
            // An open window for all hosts keeps the page although no host is there yet.
            if (model.hosts.isEmpty()) ListEmpty(stringResource(R.string.hosts_empty_title), Modifier.testTag("hosts-none"))
            else ListEmpty(stringResource(R.string.hosts_no_match), Modifier.testTag("hosts-no-match")) { SecondaryButton(onClear) { Text(stringResource(R.string.inbox_filter_clear)) } }
        }
        items(list, key = { it.key }, contentType = { it::class }) { item ->
            when (item) {
                is HostListItem.Group -> GroupBand(stringResource(if (item.group == HostGroup.Offline) R.string.hosts_status_offline else R.string.hosts_status_online), item.count, width.animateItem())
                is HostListItem.Row -> Column(width.animateItem()) {
                    if (!item.first) RowDivider(Modifier.padding(horizontal = Layout.gutter))
                    HostRow(
                        item.host, state.now, item.grouped, selected = selectedId == item.host.id, onOpen = { onOpen(item.host.id) },
                        onReview = if (state.canManageAccess) nav::openApproval else null,
                    )
                }
            }
        }
    }
}

/** The page of host [id]; [onBack] is null in the right pane of a wide window. */
@Composable
private fun HostPage(id: Long, state: HostsUiState, vm: HostsViewModel, nav: AppNavigator, onBack: (() -> Unit)?, modifier: Modifier = Modifier, snackbar: SnackbarHostState? = null) {
    val detail = remember(state, id) { state.detail(id) }
    val actions = remember(vm) { HostPageActions(vm::stop, vm::endWindow, vm::extendWindow) }
    AppScaffold(
        detail?.row?.name.orEmpty(), modifier.testTag("screen-host"), onBack = onBack, showBanner = onBack != null,
        titleContent = { detail?.let { HostName(it.row.name, style = MaterialTheme.typography.titleLarge, maxLines = 2) } },
        snackbarHost = { snackbar?.let { SnackbarHost(it) } }, contentMaxWidth = MaxWidth.Form,
    ) { padding ->
        PullToRead(vm) {
            when {
                detail != null -> HostPageContent(detail, state, actions, nav, padding.calculateBottomPadding())
                state.model == null && state.loading -> SkeletonList(Modifier.testTag("host-loading"))
                state.model == null -> ErrorState(stringResource(R.string.hosts_load_failed), Modifier.testTag("host-error"), body = state.error?.let { hostsErrorText(it) }, onRetry = vm::retry)
                else -> EmptyState(stringResource(R.string.hosts_detail_gone), Modifier.testTag("host-detail-gone"), icon = AppIcons.Hosts, tone = StatusTone.Neutral)
            }
        }
    }
}

/**
 * The Hosts badge: the hosts that need you, by the same rule as the list (a waiting access request this device may answer,
 * or a host not installed yet). Offline hosts and problems that repair themselves never count.
 */
fun hostsBadge(session: SessionGraph): Flow<NavBadge> =
    combine(session.hosts.hosts, session.approvals.snapshot, session.me.me) { hosts, approvals, me ->
        val list = hosts.data?.snapshot?.hosts ?: return@combine 0
        val manage = me.data?.can(Capability.HOSTS_ACCESS) == true
        hostsNeedingYou(list, requestsByHost(approvals.data?.takeIf { manage }, System.currentTimeMillis()).keys)
    }
        .distinctUntilChanged()
        .map { count -> if (count > 0) NavBadge.Count(count, StatusTone.Attention) else NavBadge.None }

/** The page's one status sentence: "1 host needs you" in amber when one does, then how many are gone, or that none is. */
@Composable
private fun HostsLead(model: HostsModel) {
    val needs = model.needsYou
    val tone = StatusTone.Attention.colors().foreground
    val lead = if (needs > 0) pluralStringResource(R.plurals.hosts_need_you, needs, needs) else null
    val fact = if (model.offline > 0) stringResource(R.string.hosts_count_offline, model.offline, model.total) else stringResource(R.string.hosts_count_online, model.online, model.total)
    Row(Modifier.testTag("hosts-summary").semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite }, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
        if (lead != null) LineBox(MaterialTheme.typography.bodyMedium) { Icon(AppIcons.Attention, null, Modifier.size(glyphSize(Size.IconSmall)), tint = tone) }
        Text(
            buildAnnotatedString {
                if (lead != null) { withStyle(SpanStyle(color = tone, fontWeight = FontWeight.Medium)) { append(lead) }; append(" · ") }
                append(fact)
            },
            style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

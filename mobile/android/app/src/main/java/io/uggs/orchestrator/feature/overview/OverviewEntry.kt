package io.uggs.orchestrator.feature.overview

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.lifecycle.compose.LifecycleStartEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.OrchestratorApp
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.domain.NeedsYouItem
import io.uggs.orchestrator.feature.inbox.ActionState
import io.uggs.orchestrator.feature.inbox.InboxEffects
import io.uggs.orchestrator.feature.inbox.InboxScope
import io.uggs.orchestrator.feature.inbox.InboxUiState
import io.uggs.orchestrator.feature.inbox.InboxViewModel
import io.uggs.orchestrator.feature.inbox.ScopeProblem
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.navigation.LocalSettingsGear
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppScaffold
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.MoreLink
import io.uggs.orchestrator.ui.components.Panel
import io.uggs.orchestrator.ui.components.PanelTitle
import io.uggs.orchestrator.ui.components.SkeletonRow
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.components.contentWidth
import io.uggs.orchestrator.ui.components.defaultIcon
import io.uggs.orchestrator.ui.components.glyphSize
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space

/**
 * The start page, as on the console: what needs you with its answers, how much usage is left, who is working, and the counts.
 * One status sentence stands under the title; when nothing waits, that is all the first part says.
 *
 * What needs you is the agents list's own state (one view model in the activity's store): answering here answers there.
 */
@Composable
fun OverviewEntry(session: SessionGraph, nav: AppNavigator, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val ledger = remember(context) { (context.applicationContext as? OrchestratorApp)?.graph?.unread }
    val chats: InboxViewModel = viewModel(key = "inbox:" + session.connection.owner) { InboxViewModel(session, ledger) }
    val vm: OverviewViewModel = viewModel(key = "overview:" + session.connection.owner) { OverviewViewModel(session) }
    val list by chats.state.collectAsStateWithLifecycle()
    val actions by chats.actions.collectAsStateWithLifecycle()
    val refreshing by chats.refreshing.collectAsStateWithLifecycle()
    val state by vm.state.collectAsStateWithLifecycle()
    val snackbar = remember { SnackbarHostState() }
    LifecycleStartEffect(vm) {
        vm.setVisible(true)
        onStopOrDispose { vm.setVisible(false) }
    }
    InboxEffects(chats, snackbar, onOpen = nav::openConversation)
    val refresh = { chats.refresh(); vm.refreshHosts() }
    val wide = Layout.windowClass.twoPane && !Layout.largeText
    val width = if (wide) MaxWidth.Grid else MaxWidth.Chat
    AppScaffold(stringResource(R.string.nav_overview), modifier.testTag("screen-overview"), snackbarHost = { SnackbarHost(snackbar) }, contentMaxWidth = width, actions = { SettingsGear(nav) }) { padding ->
        PullToRefreshBox(refreshing, refresh, Modifier.fillMaxSize().testTag("overview-refresh")) {
            Column(
                Modifier.fillMaxSize().verticalScroll(rememberScrollState()).testTag("overview-list").contentWidth(width)
                    .padding(horizontal = Layout.gutter).padding(bottom = padding.calculateBottomPadding() + Space.s6),
            ) { OverviewSections(list, state, actions, chats, nav, wide, refresh) }
        }
    }
}

/** Settings, where the bar has no room for it beside the chat; it carries the mark its tab would have. */
@Composable
private fun SettingsGear(nav: AppNavigator) {
    val attention = LocalSettingsGear.current ?: return
    IconButton(nav::openSettings, Modifier.testTag("overview-settings")) {
        BadgedBox({ if (attention) Badge(containerColor = AppTheme.status.attentionMark) }) {
            Icon(AppIcons.Settings, stringResource(if (attention) R.string.settings_title_attention else R.string.settings_title))
        }
    }
}

@Composable
private fun ColumnScope.OverviewSections(list: InboxUiState, state: OverviewUiState, actions: Map<String, ActionState>, chats: InboxViewModel, nav: AppNavigator, wide: Boolean, refresh: () -> Unit) {
    // A question this device may not answer is said, but it is not counted: nobody can act on it here.
    val (needs, quiet) = list.model.needsYou.partition { it !is NeedsYouItem.Agent || list.canAnswer }
    val hot = hotEngines(state.usage.data.orEmpty(), needs)
    val errors = list.errors.filter { it.scope != InboxScope.Rooms }
    // Calm is said only from a current read over a live link, and not while something of one's own is still on its way.
    val certain = list.linkLive && errors.isEmpty() && !list.portalDisabled && list.starting.isEmpty() && list.ownLines.isEmpty() && state.usage.current
    val lead = overviewLead(needs, hot.size, list.loading || state.usage == Part.Loading).takeIf { it != OverviewLead.Calm || certain }
    // Agents that could not be read are said to be missing on the left; nothing is said about who works or how many there are.
    val seesAgents = Capability.PORTAL_READ in list.capabilities && !list.neverRead(InboxScope.Agents)

    if (lead != null) Lead(lead)
    val left = @Composable {
        NeedsPanel(needs, quiet, list, actions, chats, nav)
        errors.forEach { error ->
            ScopeProblem(error, Modifier.padding(top = Space.s2), refresh)
        }
        if (state.usage !is Part.Hidden) {
            Gap(needs.isNotEmpty() || quiet.isNotEmpty() || errors.isNotEmpty())
            PanelTitle(stringResource(R.string.overview_usage)) { MoreLink(stringResource(R.string.overview_all_accounts), { nav.openQuotas() }, Modifier.testTag("all-accounts")) }
            UsagePanel(state.usage, state.now, onEngine = { nav.openQuotas(it) }, onRetry = refresh)
        }
    }
    val right = @Composable {
        if (seesAgents) {
            PanelTitle(stringResource(R.string.overview_working_now)) { MoreLink(stringResource(R.string.overview_all_agents), nav::openInbox, Modifier.testTag("all-agents")) }
            val working = workingNow(list.model.agents)
            when {
                working.isNotEmpty() -> WorkingPanel(working, nav)
                list.loading -> Panel { SkeletonRow(Modifier.padding(horizontal = Space.s4)) }
                else -> Text(
                    stringResource(if (list.portalDisabled) R.string.inbox_portal_disabled else R.string.overview_nobody_works), Modifier.testTag("nobody-works"),
                    style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        val agents = if (seesAgents && !list.portalDisabled && !list.loading) agentCounts(list.model.agents) else null
        if (state.hosts !is Part.Hidden || agents != null || state.accounts !is Part.Hidden) {
            Gap(seesAgents)
            PanelTitle(stringResource(R.string.overview_glance))
            GlancePanel(state.hosts, agents, state.accounts, nav, refresh)
        }
    }
    if (wide) Row(horizontalArrangement = Arrangement.spacedBy(Space.s7)) {
        Column(Modifier.weight(1.6f)) { left() }
        Column(Modifier.weight(1f)) { right() }
    } else {
        left()
        Gap(needs.isNotEmpty() || quiet.isNotEmpty() || state.usage !is Part.Hidden)
        right()
    }
}

/** The room between two parts of the page; none above the first. */
@Composable
private fun Gap(after: Boolean) {
    if (after) Spacer(Modifier.height(Space.s6))
}

/** The page's one status sentence. */
@Composable
private fun Lead(lead: OverviewLead) {
    val (text, tone) = when (lead) {
        is OverviewLead.Waiting -> pluralStringResource(R.plurals.overview_waiting, lead.count, lead.count) to if (lead.failed) StatusTone.Error else StatusTone.Attention
        OverviewLead.Calm -> stringResource(R.string.overview_calm) to StatusTone.Ok
        OverviewLead.Checking -> stringResource(R.string.overview_checking) to StatusTone.Neutral
    }
    val color = tone.colors().foreground
    Row(
        Modifier.padding(top = Space.half, bottom = Space.s3).testTag(if (lead == OverviewLead.Calm) "nothing-needs-you" else "overview-lead").semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
        horizontalArrangement = Arrangement.spacedBy(Space.s2),
    ) {
        tone.defaultIcon()?.let { Icon(it, null, Modifier.padding(top = Space.half).size(glyphSize(Size.IconSmall)), tint = color) }
        Text(text, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium, color = if (lead == OverviewLead.Calm) MaterialTheme.colorScheme.onSurface else color)
    }
}

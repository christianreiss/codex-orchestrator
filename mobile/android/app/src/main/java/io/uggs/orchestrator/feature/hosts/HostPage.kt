package io.uggs.orchestrator.feature.hosts

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.domain.HostReason
import io.uggs.orchestrator.feature.inbox.AgentPanelRow
import io.uggs.orchestrator.feature.inbox.agentTitleText
import io.uggs.orchestrator.feature.inbox.secondsClock
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppMenu
import io.uggs.orchestrator.ui.components.ConfirmDialog
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.EngineLogo
import io.uggs.orchestrator.ui.components.Fact
import io.uggs.orchestrator.ui.components.FactList
import io.uggs.orchestrator.ui.components.FactNote
import io.uggs.orchestrator.ui.components.FactValue
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.MoreLink
import io.uggs.orchestrator.ui.components.Notice
import io.uggs.orchestrator.ui.components.Panel
import io.uggs.orchestrator.ui.components.PanelTitle
import io.uggs.orchestrator.ui.components.PrimaryButton
import io.uggs.orchestrator.ui.components.QuietButton
import io.uggs.orchestrator.ui.components.RowDivider
import io.uggs.orchestrator.ui.components.SecondaryButton
import io.uggs.orchestrator.ui.components.StatusDot
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.contentWidth
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.monospace
import io.uggs.orchestrator.ui.theme.rememberHaptics

/** What the host page may do; the entry wires it to the view model. */
@Immutable
class HostPageActions(val onStop: (String) -> Unit, val onEnd: (Long) -> Unit, val onExtend: (Long, String) -> Unit)

/**
 * One host, as on the console: how it is in one line, what needs somebody with its button, the agents there, the access of a
 * host that is not trusted, and the facts. Its name stands in the bar above. Sections that would only say "nothing" are left
 * out.
 */
@Composable
fun HostPageContent(detail: HostDetailModel, state: HostsUiState, actions: HostPageActions, nav: AppNavigator, bottom: Dp, modifier: Modifier = Modifier) {
    val row = detail.row
    Column(
        modifier.fillMaxSize().verticalScroll(rememberScrollState()).testTag("host-detail").contentWidth(MaxWidth.Form)
            .padding(horizontal = Layout.gutter).padding(bottom = bottom + Space.s6),
    ) {
        HostStatusLine(detail, state.now)
        HostNotices(detail, state, nav)
        HostAgents(detail, state, actions, nav)
        if (!detail.trusted) HostAccessPart(detail, state, actions)
        HostFacts(detail)
        // The notice of a host to install has this very button.
        if (!row.notInstalled) QuietButton({ nav.openConsole("/admin/hosts/${row.id}") }, Modifier.padding(top = Space.s3).testTag("host-detail-console"), muted = true, flush = true) {
            Icon(AppIcons.OpenExternal, null, Modifier.size(Size.IconSmall))
            Text(stringResource(R.string.hosts_detail_console), Modifier.padding(start = Space.s2))
        }
    }
}

/** "● Online · last contact 2 min ago · Trusted". */
@Composable
private fun HostStatusLine(detail: HostDetailModel, now: Long) {
    val row = detail.row
    val open = detail.openUntil
    val facts = listOfNotNull(
        if (row.notInstalled) null else stringResource(R.string.hosts_last_contact, row.lastSeenAt?.let { agoText(now, it) } ?: stringResource(R.string.hosts_contact_never)),
        when {
            detail.trusted -> stringResource(R.string.hosts_trusted)
            open != null -> stringResource(R.string.hosts_access_until, clockTime(open))
            else -> stringResource(R.string.hosts_access_closed)
        },
    )
    Row(
        // Not read out by itself: "last contact" changes every minute.
        Modifier.padding(top = Space.half, bottom = Space.s4).testTag("host-detail-status").semantics(mergeDescendants = true) {},
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        LineBox(MaterialTheme.typography.bodyMedium) { StatusDot(hostDot(row)) }
        Text(
            buildAnnotatedString {
                withStyle(SpanStyle(color = MaterialTheme.colorScheme.onSurface, fontWeight = FontWeight.Medium)) { append(hostWord(row)) }
                facts.forEach { append(" · $it") }
            },
            style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/** What needs somebody stands in a coloured box with its button; what settles by itself is one muted sentence. */
@Composable
private fun HostNotices(detail: HostDetailModel, state: HostsUiState, nav: AppNavigator) {
    val row = detail.row
    val (broken, quiet) = detail.reasons.filter { it != HostReason.WindowClosed }.partition(::needsRepair)
    val request = row.requestId
    if (request == null && !row.notInstalled && broken.isEmpty() && quiet.isEmpty()) return
    Column(Modifier.padding(bottom = Space.s4), verticalArrangement = Arrangement.spacedBy(Space.s3)) {
        if (request != null && state.canManageAccess) Notice(stringResource(R.string.hosts_request_waiting), StatusTone.Attention) {
            PrimaryButton({ nav.openApproval(request) }, Modifier.testTag("detail-review-request")) { Text(stringResource(R.string.hosts_review)) }
        }
        if (row.notInstalled) Notice(stringResource(R.string.hosts_install_next), StatusTone.Attention, Modifier.testTag("host-install")) {
            PrimaryButton({ nav.openConsole("/admin/hosts/${row.id}") }) { Text(stringResource(R.string.hosts_detail_console)) }
        }
        broken.forEach { reason ->
            Notice(hostReasonText(reason), StatusTone.Error, Modifier.testTag("host-reason:${reason.wire}"), hostRepairText(reason))
        }
        quiet.forEach { reason ->
            Text(
                hostRepairText(reason), Modifier.testTag("host-reason:${reason.wire.ifEmpty { "unknown" }}"),
                style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

/** This operator's agents on the host, who needs you first, and the start of a new one. */
@Composable
private fun HostAgents(detail: HostDetailModel, state: HostsUiState, actions: HostPageActions, nav: AppNavigator) {
    val row = detail.row
    var confirmStop by rememberSaveable { mutableStateOf<String?>(null) }
    val haptics = rememberHaptics()
    PanelTitle(stringResource(R.string.hosts_detail_agents)) {
        if (detail.agents.isNotEmpty()) MoreLink(stringResource(R.string.overview_all_agents), nav::openInbox, Modifier.testTag("host-all-agents"))
    }
    if (detail.agents.isEmpty()) Text(
        stringResource(R.string.hosts_detail_no_agents), Modifier.testTag("host-no-agents"),
        style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
    ) else Panel {
        val now = secondsClock()
        detail.agents.forEachIndexed { index, entry ->
            // Keyed: an open menu and a stop belong to this agent, also when the order changes under the finger.
            key(entry.id) {
                val action = state.actions["stop:${entry.id}"]
                if (index > 0) RowDivider()
                AgentPanelRow(
                    entry.agent, entry.state, entry.needsYou, now, onClick = { nav.openConversation(entry.id) }, Modifier.testTag("host-agent:${entry.id}"),
                    trailing = if (!state.canStop(entry.agent) && action != HostAction.Running) null else ({ AgentMenu(entry.id, stopping = action == HostAction.Running) { confirmStop = entry.id } }),
                    // A failed stop stays at its agent until the next attempt.
                    below = (action as? HostAction.Failed)?.let { failed ->
                        { ErrorLine(stringResource(R.string.hosts_stop_failed, hostsErrorText(failed.error)), Modifier.padding(start = Space.s4, end = Space.s4, bottom = Space.s3).testTag("stop-error:${entry.id}")) }
                    },
                )
            }
        }
    }
    when {
        row.startable && !state.canStart -> Unit
        row.startable && state.online -> SecondaryButton({ nav.startAgent(row.id.toString()) }, Modifier.padding(top = Space.s3).testTag("host-detail-start")) {
            Icon(AppIcons.Add, null, Modifier.size(Size.IconSmall))
            Text(stringResource(R.string.hosts_detail_start), Modifier.padding(start = Space.s2))
        }
        row.startable -> MutedLine(stringResource(R.string.hosts_start_reconnect), Modifier.testTag("host-start-offline"))
        !row.daemon && !row.notInstalled -> MutedLine(stringResource(R.string.hosts_reason_no_daemon))
    }

    // The dialog names the agent: several can run here, and one that went away closes it.
    confirmStop?.let { id -> detail.agents.firstOrNull { it.id == id } }?.let { entry ->
        ConfirmDialog(
            title = stringResource(R.string.inbox_stop_title), body = stringResource(R.string.inbox_stop_body, agentTitleText(entry.agent), row.shortName), confirmLabel = stringResource(R.string.hosts_stop),
            onConfirm = { haptics.reject(); confirmStop = null; actions.onStop(entry.id) }, onDismiss = { confirmStop = null }, destructive = true,
        )
    }
}

@Composable
private fun MutedLine(text: String, modifier: Modifier = Modifier) =
    Text(text, modifier.padding(top = Space.s3), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)

/** What else can be done to an agent here: an agent started from the app can be stopped. */
@Composable
private fun AgentMenu(id: String, stopping: Boolean, onStop: () -> Unit) {
    var open by rememberSaveable { mutableStateOf(false) }
    Box {
        IconButton({ open = true }, Modifier.testTag("host-agent-menu:$id"), enabled = !stopping) {
            if (stopping) CircularProgressIndicator(Modifier.size(Size.IconSmall), strokeWidth = 2.dp)
            else Icon(AppIcons.More, stringResource(R.string.inbox_more_actions), Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        AppMenu(open, { open = false }) {
            DropdownMenuItem({ Text(stringResource(R.string.hosts_stop), color = MaterialTheme.colorScheme.error) }, { open = false; onStop() }, Modifier.testTag("stop-agent:$id"))
        }
    }
}

/** The access of a host that keeps no credentials: open until when, with End and Extend, or closed and how it opens. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun HostAccessPart(detail: HostDetailModel, state: HostsUiState, actions: HostPageActions) {
    val row = detail.row
    val window = detail.window
    val open = detail.openUntil
    val fleet = row.access?.takeIf { it.fleet }?.until
    Spacer(Modifier.height(Space.s6))
    PanelTitle(stringResource(R.string.hosts_detail_access))
    Panel(Modifier.testTag("host-access")) {
        Column(Modifier.fillMaxWidth().padding(horizontal = Space.s4, vertical = Space.s3), verticalArrangement = Arrangement.spacedBy(Space.half)) {
            Text(
                when {
                    window != null -> stringResource(R.string.hosts_access_until, clockTime(window.until))
                    fleet != null -> stringResource(R.string.hosts_access_fleet_until, clockTime(fleet))
                    open != null -> stringResource(R.string.hosts_access_until, clockTime(open))
                    else -> stringResource(R.string.hosts_access_closed)
                },
                style = MaterialTheme.typography.titleSmall,
            )
            val muted = @Composable { text: String -> Text(text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
            if (window == null) { if (open == null) muted(stringResource(R.string.hosts_repair_window_closed)) }
            else {
                muted(leftText(state.now, window.until))
                window.domainAllow?.let { muted(stringResource(R.string.hosts_window_domain, it)) }
                if (state.canManageAccess) {
                    val ending = state.actions["end:${row.id}"]
                    val extending = state.actions["extend:${row.id}"]
                    val busy = ending == HostAction.Running || extending == HostAction.Running
                    if (window.fleetCovered && state.online) muted(stringResource(R.string.hosts_window_fleet_covered))
                    if (!state.online) AccessOfflineNote(Modifier.padding(top = Space.s1))
                    FlowRow(Modifier.fillMaxWidth().padding(top = Space.s2), horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s1)) {
                        SecondaryButton({ actions.onExtend(row.id, row.shortName) }, Modifier.testTag("detail-extend-window"), enabled = state.online && !busy) { Text(stringResource(R.string.hosts_window_extend)) }
                        QuietButton({ actions.onEnd(row.id) }, Modifier.testTag("detail-end-window"), enabled = state.online && !busy && !window.fleetCovered, muted = true) { Text(stringResource(R.string.hosts_window_end)) }
                    }
                    (ending as? HostAction.Failed ?: extending as? HostAction.Failed)?.let {
                        ErrorLine(stringResource(R.string.hosts_window_failed, hostsErrorText(it.error)), Modifier.padding(top = Space.s1).testTag("window-error:${row.id}"))
                    }
                }
            }
        }
    }
}

/** What the host has and is. Capacity is a live figure: a host without contact shows none. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun HostFacts(detail: HostDetailModel) {
    val row = detail.row
    Spacer(Modifier.height(Space.s6))
    FactList(Modifier.testTag("host-facts")) {
        Fact(stringResource(R.string.hosts_detail_engines)) {
            if (row.engines.isEmpty()) FactValue(stringResource(R.string.hosts_engines_none))
            else FlowRow(horizontalArrangement = Arrangement.spacedBy(Space.s4), verticalArrangement = Arrangement.spacedBy(Space.s1)) {
                row.engines.map(Engine::of).forEach { engine ->
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                        EngineLogo(engine, size = Size.EngineLogoSmall)
                        FactValue(engine.label.ifEmpty { stringResource(R.string.hosts_engine_other) })
                    }
                }
            }
        }
        val capacity = if (!row.online) emptyList() else listOfNotNull(row.slots?.let { stringResource(R.string.hosts_slots, it.free, it.total) }, row.running?.let { runningText(it) })
        if (capacity.isNotEmpty()) Fact(stringResource(R.string.hosts_detail_capacity)) {
            FactValue(capacity.first(), Modifier.testTag("host-detail-capacity"))
            capacity.drop(1).forEach { FactNote(it) }
        }
        detail.defaultCwd?.let { folder ->
            Fact(stringResource(R.string.hosts_detail_folder)) { Text(folder, style = MaterialTheme.typography.bodyMedium.monospace) }
        }
        if (detail.trusted) Fact(stringResource(R.string.hosts_detail_access)) {
            FactValue(stringResource(R.string.hosts_trusted_host))
            FactNote(stringResource(R.string.hosts_trusted_note))
        }
    }
}

package io.uggs.orchestrator.feature.hosts

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.model.HostStatusCode
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.ConfirmDialog
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.EngineLogo
import io.uggs.orchestrator.ui.components.StatusChip
import io.uggs.orchestrator.ui.components.StatusWord
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.components.outlinedButtonBorder
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.monospace
import io.uggs.orchestrator.ui.theme.rememberHaptics
import io.uggs.orchestrator.ui.theme.sectionHeader
import io.uggs.orchestrator.ui.theme.tabular

/** What the detail may do; the entry wires them to the view model and the navigator. */
class HostDetailActions(
    val onStart: () -> Unit,
    val onConsole: () -> Unit,
    val onReview: (Long) -> Unit,
    val onOpenAgent: (String) -> Unit,
    val onStop: (String) -> Unit,
    val stoppable: (String) -> Boolean,
    val onEnd: () -> Unit,
    val onExtend: () -> Unit,
)

/**
 * The host detail (a sheet on phones, the right pane at ≥ 840 dp): the status header with every
 * reason and its repair line, capacity and engines, this operator's agents on the host (open, Stop for own
 * daemon sessions), the access window with End and Extend, then "Start agent here" and "Open in console".
 * The caller provides scrolling and the outer padding.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ColumnScope.HostDetailContent(detail: HostDetailModel, state: HostsUiState, actions: HostDetailActions) {
    val row = detail.row
    val now = state.now
    val haptics = rememberHaptics()
    var confirmStop by rememberSaveable { mutableStateOf<String?>(null) }

    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
        HostAvatar()
        Column(Modifier.weight(1f)) {
            Text(row.shortName, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge, maxLines = 2, overflow = TextOverflow.Ellipsis)
            if (row.fqdn != null && row.fqdn != row.shortName) Text(row.fqdn, style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 3)
        }
    }
    StatusChip(hostRowStatusLabel(row), hostRowStatusTone(row), Modifier.testTag("host-detail-status"), icon = hostRowStatusIcon(row))

    // Status: every reason and what to do about it. A ready host has nothing to add to its chip.
    val offline = row.status == HostStatusCode.Offline
    val lastSeen = when {
        row.lastSeenAt != null && (offline || !row.daemon) -> stringResource(R.string.hosts_last_seen, agoText(now, row.lastSeenAt))
        row.notInstalled -> stringResource(R.string.hosts_install_next)
        row.lastSeenAt == null && offline -> stringResource(R.string.hosts_never_seen)
        else -> null
    }
    if (detail.reasons.isNotEmpty() || !row.daemon || lastSeen != null) Section(stringResource(R.string.hosts_detail_status)) {
        if (detail.reasons.isEmpty() && !row.daemon) Text(stringResource(R.string.hosts_reason_no_daemon), style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant)
        if (lastSeen != null) Text(lastSeen, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        detail.reasons.forEach { reason ->
            val colors = hostReasonTone(reason).colors()
            Surface(Modifier.fillMaxWidth().testTag("host-reason:${reason.wire.ifEmpty { "unknown" }}"), shape = AppShape.Card, color = colors.container, contentColor = colors.onContainer) {
                Column(Modifier.padding(horizontal = Space.s3, vertical = Space.s2), verticalArrangement = Arrangement.spacedBy(Space.half)) {
                    Text(hostReasonText(reason), style = MaterialTheme.typography.titleSmall)
                    Text(hostRepairText(reason), style = MaterialTheme.typography.bodyMedium)
                }
            }
        }
    }

    // Capacity is a live figure: a host without contact shows none (only its default folder).
    val capacity = if (offline) emptyList() else listOfNotNull(row.slots?.let { stringResource(R.string.hosts_slots, it.free, it.total) }, row.running?.let { runningText(it) })
    if (row.daemon && (capacity.isNotEmpty() || detail.defaultCwd != null)) {
        Section(stringResource(R.string.hosts_detail_capacity)) {
            if (capacity.isNotEmpty()) Text(capacity.joinToString(" · "), Modifier.testTag("host-detail-capacity"), style = MaterialTheme.typography.bodyLarge.tabular)
            if (detail.defaultCwd != null) {
                Text(stringResource(R.string.hosts_detail_folder), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Text(detail.defaultCwd, style = MaterialTheme.typography.bodyMedium.monospace)
            }
        }
    }

    Section(stringResource(R.string.hosts_detail_engines)) {
        if (row.engines.isEmpty()) Text(stringResource(R.string.hosts_engines_none), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(Space.s4), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
            row.engines.map(Engine::of).forEach { engine ->
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                    EngineLogo(engine, size = Size.EngineLogoRow, tint = MaterialTheme.colorScheme.onSurface)
                    Text(engine.label.ifEmpty { stringResource(R.string.hosts_engine_other) }, style = MaterialTheme.typography.bodyLarge)
                }
            }
        }
    }

    // Access: secure hosts need none; insecure ones show their window with End and Extend.
    Section(stringResource(R.string.hosts_detail_access)) {
        val window = detail.window
        val access = row.access
        when {
            window != null -> {
                Text(stringResource(R.string.hosts_window_until, clockTime(window.until), leftText(now, window.until)), style = MaterialTheme.typography.bodyLarge.tabular)
                if (window.domainAllow != null) Text(stringResource(R.string.hosts_window_domain, window.domainAllow), style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant)
                if (state.canManageAccess) {
                    val ending = state.actions["end:${row.id}"]
                    val extending = state.actions["extend:${row.id}"]
                    val busy = ending == HostAction.Running || extending == HostAction.Running
                    // Same order, alignment and notes as the window card in the list.
                    if (!state.online) AccessOfflineNote(Modifier.align(Alignment.End))
                    else if (window.fleetCovered) Text(stringResource(R.string.hosts_window_fleet_covered), Modifier.align(Alignment.End),
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(Space.s2, Alignment.End), verticalArrangement = Arrangement.spacedBy(Space.s1)) {
                        TextButton(actions.onExtend, Modifier.heightIn(min = Size.TouchMin).testTag("detail-extend-window"), enabled = state.online && !busy) {
                            Text(stringResource(R.string.hosts_window_extend))
                        }
                        OutlinedButton(actions.onEnd, Modifier.heightIn(min = Size.TouchMin).testTag("detail-end-window"), enabled = state.online && !busy && !window.fleetCovered, border = outlinedButtonBorder(state.online && !busy && !window.fleetCovered)) {
                            Text(stringResource(R.string.hosts_window_end))
                        }
                    }
                    (ending as? HostAction.Failed ?: extending as? HostAction.Failed)?.let { ErrorLine(stringResource(R.string.hosts_window_failed, hostsErrorText(it.error)), Modifier.testTag("window-error:${row.id}")) }
                }
            }
            access?.fleet == true && access.until != null -> Text(stringResource(R.string.hosts_detail_access_fleet, clockTime(access.until)), style = MaterialTheme.typography.bodyLarge)
            access != null && access.open && access.until != null -> Text(stringResource(R.string.hosts_access_until, clockTime(access.until)), style = MaterialTheme.typography.bodyLarge)
            detail.secure == true || (access == null && detail.secure != false) -> Text(stringResource(R.string.hosts_detail_access_secure), style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant)
            else -> Text(stringResource(R.string.hosts_detail_access_closed), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        if (row.requestId != null && state.canManageAccess) {
            Button({ actions.onReview(row.requestId) }, Modifier.heightIn(min = Size.TouchMin).testTag("detail-review-request")) {
                Icon(AppIcons.Shield, null, Modifier.size(Size.IconSmall)); Text(stringResource(R.string.hosts_detail_review_request), Modifier.padding(start = Space.s2))
            }
        }
    }

    Section(stringResource(R.string.hosts_detail_agents)) {
        if (detail.agents.isEmpty()) Text(stringResource(R.string.hosts_detail_no_agents), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        detail.agents.forEach { agent ->
            val stopping = state.actions["stop:${agent.id}"] == HostAction.Running
            val stopFailed = (state.actions["stop:${agent.id}"] as? HostAction.Failed)?.error
            Surface(onClick = { actions.onOpenAgent(agent.id) }, modifier = Modifier.fillMaxWidth().testTag("host-agent:${agent.id}"), shape = AppShape.Card,
                color = MaterialTheme.colorScheme.surfaceContainer) {
                Column {
                    Row(Modifier.heightIn(min = Size.RowMin).padding(start = Space.s3, end = Space.s1), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
                        EngineLogo(Engine.of(agent.engine), size = Size.EngineLogoRow, tint = MaterialTheme.colorScheme.onSurface)
                        Column(Modifier.weight(1f).padding(vertical = Space.s2)) {
                            Text(agentTitleText(agent.title), style = MaterialTheme.typography.titleSmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
                            StatusWord(agentStateText(agent.state), agentStateTone(agent.state), maxLines = 2)
                        }
                        if (state.canStop && agent.daemon && actions.stoppable(agent.id)) {
                            TextButton({ confirmStop = agent.id }, Modifier.heightIn(min = Size.TouchMin).testTag("stop-agent:${agent.id}"), enabled = !stopping,
                                colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error)) {
                                if (stopping) CircularProgressIndicator(Modifier.size(Size.IconSmall), strokeWidth = 2.dp) else Text(stringResource(R.string.hosts_stop))
                            }
                        }
                    }
                    // A failed stop stays at its agent until the next attempt.
                    if (stopFailed != null) ErrorLine(stringResource(R.string.hosts_stop_failed, hostsErrorText(stopFailed)),
                        Modifier.padding(start = Space.s3, end = Space.s3, bottom = Space.s2).testTag("stop-error:${agent.id}"))
                }
            }
        }
    }

    HorizontalDivider(Modifier.padding(vertical = Space.s1), color = MaterialTheme.colorScheme.outlineVariant)
    FlowRow(horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
        if (state.canStart && row.startable) {
            if (state.online) Button(actions.onStart, Modifier.heightIn(min = Size.TouchMin).testTag("host-detail-start")) { Text(stringResource(R.string.hosts_detail_start)) }
            else Text(stringResource(R.string.hosts_start_reconnect), Modifier.align(Alignment.CenterVertically), style = MaterialTheme.typography.labelLarge,
                color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        FilledTonalButton(actions.onConsole, Modifier.heightIn(min = Size.TouchMin).testTag("host-detail-console")) {
            Icon(AppIcons.OpenExternal, null, Modifier.size(Size.IconSmall)); Text(stringResource(R.string.hosts_detail_console), Modifier.padding(start = Space.s2))
        }
    }

    confirmStop?.let { id ->
        ConfirmDialog(
            title = stringResource(R.string.hosts_stop_title), body = stringResource(R.string.hosts_stop_body), confirmLabel = stringResource(R.string.hosts_stop),
            onConfirm = { haptics.reject(); confirmStop = null; actions.onStop(id) }, onDismiss = { confirmStop = null }, destructive = true,
        )
    }
}

@Composable
private fun Section(title: String, content: @Composable ColumnScope.() -> Unit) {
    Column(Modifier.fillMaxWidth().padding(top = Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
        Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.sectionHeader, color = MaterialTheme.colorScheme.onSurfaceVariant)
        content()
    }
}

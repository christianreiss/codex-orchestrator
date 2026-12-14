package io.uggs.orchestrator.feature.hosts

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.components.outlinedButtonBorder
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.tabular

/*
 * Hosts › Open access: one row per host window ("until 14:20 · 31 min left", End, Extend +1 h)
 * and the fleet window with "End access for all hosts" (confirmed). Offline, the rows stay with their
 * actions disabled; a running action disables both buttons of its row (no duplicate requests).
 */

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun WindowRow(
    window: WindowModel,
    now: Long,
    online: Boolean,
    canManage: Boolean,
    ending: HostAction?,
    extending: HostAction?,
    onEnd: () -> Unit,
    onExtend: () -> Unit,
    onOpen: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val busy = ending == HostAction.Running || extending == HostAction.Running
    val failure = (ending as? HostAction.Failed ?: extending as? HostAction.Failed)?.error
    AccessCard(modifier.testTag("window:${window.hostId}"), onClick = onOpen) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
            AccessGlyph()
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(Space.half)) {
                Text(window.shortName.ifEmpty { stringResource(R.string.hosts_host_unknown) }, style = MaterialTheme.typography.titleMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(stringResource(R.string.hosts_window_until, clockTime(window.until), leftText(now, window.until)),
                    style = MaterialTheme.typography.bodyMedium.tabular, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        if (window.domainAllow != null) Note(stringResource(R.string.hosts_window_domain, window.domainAllow))
        if (canManage) {
            // The reason a button is disabled sits right above it: offline first, then the covering fleet window.
            if (!online) AccessOfflineNote(Modifier.align(Alignment.End))
            else if (window.fleetCovered) Note(stringResource(R.string.hosts_window_fleet_covered), Modifier.align(Alignment.End).testTag("window-covered:${window.hostId}"))
            FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(Space.s2, Alignment.End), verticalArrangement = Arrangement.spacedBy(Space.s1)) {
                TextButton(onExtend, Modifier.heightIn(min = Size.TouchMin).testTag("extend-window:${window.hostId}"), enabled = online && !busy) {
                    if (extending == HostAction.Running) Progress() else Text(stringResource(R.string.hosts_window_extend))
                }
                OutlinedButton(onEnd, Modifier.heightIn(min = Size.TouchMin).testTag("end-window:${window.hostId}"), enabled = online && !busy && !window.fleetCovered, border = outlinedButtonBorder(online && !busy && !window.fleetCovered)) {
                    if (ending == HostAction.Running) Progress() else Text(stringResource(R.string.hosts_window_end))
                }
            }
            if (failure != null) ErrorLine(stringResource(R.string.hosts_window_failed, hostsErrorText(failure)), Modifier.testTag("window-error:${window.hostId}"))
        }
    }
}

@Composable
fun FleetWindowRow(until: Long, now: Long, online: Boolean, canManage: Boolean, busy: Boolean, onEnd: () -> Unit, modifier: Modifier = Modifier) {
    AccessCard(modifier.testTag("fleet-window")) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
            AccessGlyph()
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(Space.half)) {
                Text(stringResource(R.string.hosts_fleet_title), style = MaterialTheme.typography.titleMedium)
                Text(stringResource(R.string.hosts_window_until, clockTime(until), leftText(now, until)), style = MaterialTheme.typography.bodyMedium.tabular,
                    color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        Note(stringResource(R.string.hosts_fleet_body))
        if (canManage) {
            if (!online) AccessOfflineNote(Modifier.align(Alignment.End))
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                OutlinedButton(
                    onEnd, Modifier.heightIn(min = Size.TouchMin).testTag("end-fleet-window"), enabled = online && !busy, border = outlinedButtonBorder(online && !busy),
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error),
                ) { Text(stringResource(R.string.hosts_fleet_end)) }
            }
        }
    }
}

/** Shown at the disabled actions while the link is down: the rows stay, their actions wait. */
@Composable
fun AccessOfflineNote(modifier: Modifier = Modifier) {
    Row(modifier.testTag("access-offline"), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
        Icon(AppIcons.CloudOff, null, Modifier.size(Size.IconInline), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(stringResource(R.string.hosts_window_offline), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
private fun AccessCard(modifier: Modifier = Modifier, onClick: (() -> Unit)? = null, content: @Composable ColumnScope.() -> Unit) {
    val body: @Composable () -> Unit = {
        Column(Modifier.fillMaxWidth().padding(horizontal = Space.s4, vertical = Space.s3), verticalArrangement = Arrangement.spacedBy(Space.s2)) { content() }
    }
    if (onClick != null) Surface(onClick = onClick, modifier = modifier.fillMaxWidth(), shape = AppShape.Card,
        color = MaterialTheme.colorScheme.surfaceContainerLow) { body() }
    else Surface(modifier.fillMaxWidth(), shape = AppShape.Card, color = MaterialTheme.colorScheme.surfaceContainerLow) { body() }
}

@Composable
private fun AccessGlyph() {
    // An open window closes by itself: a neutral lock, never a warning (operator rule C1).
    val colors = StatusTone.Neutral.colors()
    Surface(Modifier.size(Size.AvatarRow), shape = AppShape.Pill, color = colors.container, contentColor = colors.onContainer) {
        Box(contentAlignment = Alignment.Center) { Icon(AppIcons.Lock, null, Modifier.size(Size.IconSmall)) }
    }
}

@Composable
private fun Note(text: String, modifier: Modifier = Modifier) {
    Text(text, modifier, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
fun ErrorLine(text: String, modifier: Modifier = Modifier) {
    Row(modifier.semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite }, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
        Icon(AppIcons.Error, null, Modifier.size(Size.IconInline), tint = MaterialTheme.colorScheme.error)
        Text(text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error)
    }
}

@Composable
private fun Progress() = CircularProgressIndicator(Modifier.size(Size.IconSmall), strokeWidth = 2.dp)

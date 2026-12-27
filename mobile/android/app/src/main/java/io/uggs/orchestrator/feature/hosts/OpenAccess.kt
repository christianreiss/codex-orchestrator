package io.uggs.orchestrator.feature.hosts

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.QuietButton
import io.uggs.orchestrator.ui.components.glyphSize
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space

/*
 * Open access on Hosts. A window of one host is no section and no card: its row says "Open access until 14:20" and its
 * page has End and Extend. Only the window of all hosts belongs to none of them, so it has a line of its own above the list.
 */

/** "Open access for all hosts until 14:20" with its open lock, and the button that ends it (after a confirmation). */
@Composable
fun FleetWindowRow(until: Long, online: Boolean, canManage: Boolean, busy: Boolean, onEnd: () -> Unit, modifier: Modifier = Modifier) {
    Row(modifier.fillMaxWidth().padding(horizontal = Layout.gutter, vertical = Space.s1).testTag("fleet-window"), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        LineBox(MaterialTheme.typography.bodyMedium) { Icon(AppIcons.LockOpen, null, Modifier.size(glyphSize(Size.IconInline)), tint = MaterialTheme.colorScheme.onSurfaceVariant) }
        Column {
            Text(stringResource(R.string.hosts_access_fleet_until, clockTime(until)), Modifier.testTag("fleet-window-text"), style = MaterialTheme.typography.bodyMedium)
            if (canManage) {
                if (!online) AccessOfflineNote()
                QuietButton(onEnd, Modifier.testTag("end-fleet-window"), enabled = online && !busy, danger = true, flush = true) { Text(stringResource(R.string.hosts_fleet_end)) }
            }
        }
    }
}

/** Shown at the disabled actions while the link is down: what is known stays, its actions wait. */
@Composable
fun AccessOfflineNote(modifier: Modifier = Modifier) {
    Row(modifier.testTag("access-offline"), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
        Icon(AppIcons.CloudOff, null, Modifier.size(Size.IconInline), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(stringResource(R.string.hosts_window_offline), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/** What came of an action, at its place until the next attempt. */
@Composable
fun ErrorLine(text: String, modifier: Modifier = Modifier) {
    Row(modifier.semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite }, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
        LineBox(MaterialTheme.typography.bodySmall) { Icon(AppIcons.Error, null, Modifier.size(glyphSize(Size.IconInline)), tint = MaterialTheme.colorScheme.error) }
        Text(text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
    }
}

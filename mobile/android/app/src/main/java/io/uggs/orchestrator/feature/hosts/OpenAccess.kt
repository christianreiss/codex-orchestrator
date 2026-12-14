package io.uggs.orchestrator.feature.hosts

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import io.uggs.orchestrator.R
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import androidx.compose.foundation.layout.Column

/*
 * Open access on Hosts (slop review A-3, decision D-R3). A per-host window is no section and no card: the host row says
 * "Open access · until 14:20" in muted words, and End and Extend +1 h live in the host detail. Only the fleet window,
 * which belongs to no single host, has a line of its own above the list, with the confirmed "End access for all hosts".
 */

/** "Open access for all hosts · until 14:20" in muted words, with the button that ends it (after a confirmation). */
@Composable
fun FleetWindowRow(until: Long, online: Boolean, canManage: Boolean, busy: Boolean, onEnd: () -> Unit, modifier: Modifier = Modifier) {
    Column(modifier.testTag("fleet-window")) {
        Text(
            stringResource(R.string.hosts_access_fleet_until, clockTime(until)), Modifier.testTag("fleet-window-text"),
            style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        if (canManage) {
            if (!online) AccessOfflineNote()
            TextButton(
                onEnd, Modifier.heightIn(min = Size.TouchMin).testTag("end-fleet-window"), enabled = online && !busy,
                colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error),
            ) { Text(stringResource(R.string.hosts_fleet_end)) }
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
fun ErrorLine(text: String, modifier: Modifier = Modifier) {
    Row(modifier.semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite }, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
        Icon(AppIcons.Error, null, Modifier.size(Size.IconInline), tint = MaterialTheme.colorScheme.error)
        Text(text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error)
    }
}

package io.uggs.orchestrator.feature.inbox

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.ListItem
import androidx.compose.material3.ListItemDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.Room
import io.uggs.orchestrator.core.model.RoomPushMode
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppSheet
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space

/** What the long-press sheet acts on; resolved from the current Inbox state every composition. */
sealed interface QuickTarget {
    data class Agent(val agent: AgentSession, val unread: Int, val followed: Boolean, val canStop: Boolean) : QuickTarget
    data class RoomTarget(val room: Room, val unread: Int, val mode: RoomPushMode?, val modesSupported: Boolean) : QuickTarget
}

/**
 * The long-press quick sheet (PLAN §1.4 Gestures): Open, Mark read, Notifications (direct: follow on/off;
 * room: the three server modes), Open host, Stop (own daemon sessions; the caller confirms).
 */
@Composable
fun InboxQuickSheet(
    target: QuickTarget,
    title: String,
    canOpenHost: Boolean,
    onDismiss: () -> Unit,
    onOpen: () -> Unit,
    onMarkRead: () -> Unit,
    onFollow: (Boolean) -> Unit,
    onRoomMode: (RoomPushMode) -> Unit,
    onOpenHost: () -> Unit,
    onStop: () -> Unit,
) {
    AppSheet(onDismiss, Modifier.testTag("sheet-inbox-quick")) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState())) {
            Text(
                title, Modifier.padding(horizontal = Space.s6, vertical = Space.s2).semantics { heading() },
                style = MaterialTheme.typography.titleMedium, maxLines = 3, overflow = TextOverflow.Ellipsis,
            )
            SheetAction(AppIcons.Chevron, stringResource(R.string.inbox_open), "quick-open", onOpen)
            val unread = when (target) { is QuickTarget.Agent -> target.unread; is QuickTarget.RoomTarget -> target.unread }
            if (unread > 0) SheetAction(AppIcons.DoubleCheck, stringResource(R.string.inbox_quick_mark_read), "quick-mark-read", onMarkRead)
            when (target) {
                is QuickTarget.Agent -> {
                    HorizontalDivider(Modifier.padding(vertical = Space.s1), color = MaterialTheme.colorScheme.outlineVariant)
                    ListItem(
                        headlineContent = { Text(stringResource(R.string.inbox_quick_follow)) },
                        supportingContent = { Text(stringResource(R.string.inbox_quick_follow_body)) },
                        leadingContent = { Icon(if (target.followed) AppIcons.Notifications else AppIcons.NotificationsOff, null) },
                        trailingContent = { Switch(checked = target.followed, onCheckedChange = null) },
                        modifier = Modifier.testTag("quick-follow").heightIn(min = Size.TouchMin)
                            .toggleable(target.followed, role = Role.Switch, onValueChange = onFollow),
                        colors = ListItemDefaults.colors(containerColor = Color.Transparent),
                    )
                    if (target.agent.hostId != null && canOpenHost) {
                        HorizontalDivider(Modifier.padding(vertical = Space.s1), color = MaterialTheme.colorScheme.outlineVariant)
                        SheetAction(AppIcons.Hosts, stringResource(R.string.inbox_quick_open_host), "quick-open-host", onOpenHost)
                    }
                    if (target.canStop) SheetAction(AppIcons.Close, stringResource(R.string.inbox_quick_stop), "quick-stop", onStop, destructive = true)
                }
                is QuickTarget.RoomTarget -> if (target.modesSupported) {
                    HorizontalDivider(Modifier.padding(vertical = Space.s1), color = MaterialTheme.colorScheme.outlineVariant)
                    Text(
                        stringResource(R.string.inbox_quick_notifications), Modifier.padding(horizontal = Space.s6, vertical = Space.s2),
                        style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Column(Modifier.selectableGroup()) {
                        RoomPushMode.entries.forEach { mode ->
                            val selected = (target.mode ?: RoomPushMode.Default) == mode
                            ListItem(
                                headlineContent = { Text(stringResource(modeLabel(mode))) },
                                leadingContent = { RadioButton(selected = selected, onClick = null) },
                                modifier = Modifier.testTag("quick-mode:${mode.wire}").heightIn(min = Size.TouchMin)
                                    .selectable(selected, role = Role.RadioButton) { onRoomMode(mode) },
                                colors = ListItemDefaults.colors(containerColor = Color.Transparent),
                            )
                        }
                    }
                }
            }
        }
    }
}

private fun modeLabel(mode: RoomPushMode): Int = when (mode) {
    RoomPushMode.Follow -> R.string.inbox_mode_follow
    RoomPushMode.Default -> R.string.inbox_mode_default
    RoomPushMode.Mute -> R.string.inbox_mode_mute
}

@Composable
private fun SheetAction(icon: ImageVector, label: String, tag: String, onClick: () -> Unit, destructive: Boolean = false) {
    val color = if (destructive) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface
    ListItem(
        headlineContent = { Text(label, color = color) },
        leadingContent = { Icon(icon, null, tint = color) },
        modifier = Modifier.testTag(tag).heightIn(min = Size.TouchMin).clickable(role = Role.Button, onClick = onClick),
        colors = ListItemDefaults.colors(containerColor = Color.Transparent),
    )
}

package io.uggs.orchestrator.feature.hosts

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.model.HostStatusCode
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.glyphSize
import io.uggs.orchestrator.ui.components.EngineLogo
import io.uggs.orchestrator.ui.components.InboxRow
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space

/**
 * One host (`HostRow`): short name in semibold, the domain muted below, the status glyph + word
 * with its one reason or the free slots, engine logos, the running count, and the access chip ("Access
 * until 14:20", or "Access requested" which opens the approval sheet). The trailing "Start" exists only
 * when the host can start and this device may start; a reason is text, never a dead button.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun HostRow(
    row: HostRowModel,
    now: Long,
    canStart: Boolean,
    online: Boolean,
    selected: Boolean,
    onOpen: () -> Unit,
    onStart: () -> Unit,
    onReview: ((Long) -> Unit)?,
    modifier: Modifier = Modifier,
) {
    val status = hostRowStatusLabel(row)
    val detail = rowDetail(row, now)
    val large = Layout.largeText
    val startable = canStart && row.startable
    InboxRow(
        title = row.shortName,
        avatar = { HostAvatar() },
        modifier = modifier.testTag("host:${row.id}"),
        selected = selected,
        emphasized = false,
        stateDescription = listOfNotNull(status, detail).joinToString(", "),
        onClick = onOpen,
        // The button sits trailing; the offline reason is a sentence, so it takes its own line below (never squeezed beside the title).
        trailing = if (startable && !large && online) { { StartButton(row, online, selected, onStart) } } else null,
        supporting = {
            Column(verticalArrangement = Arrangement.spacedBy(Space.s1)) {
                if (row.domain != null) Text(row.domain, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = if (large) 3 else 1, overflow = TextOverflow.Ellipsis)
                val engines = row.engines.map(Engine::of)
                val access = row.access?.takeIf { it.open && it.until != null }
                val running = row.running?.takeIf { it > 0 }
                val review = row.requestId != null && onReview != null
                val otherEngine = stringResource(R.string.hosts_engine_other)
                val logos: @Composable () -> Unit = {
                    Row(Modifier.clearAndSetSemantics { contentDescription = engines.joinToString { it.label.ifEmpty { otherEngine } } },
                        horizontalArrangement = Arrangement.spacedBy(Space.s1)) {
                        engines.forEach { EngineLogo(it, size = Size.EngineLogoSmall) }
                    }
                }
                // Logos alone never take a line of their own: they close the status line (AN7 R1-22).
                val logosOnStatusLine = engines.isNotEmpty() && running == null && access == null && !review
                FlowRow(horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s1), itemVerticalAlignment = Alignment.CenterVertically) {
                    RowStatus(status, detail, hostRowStatusTone(row), hostRowStatusIcon(row), selected)
                    if (logosOnStatusLine) logos()
                }
                if (!logosOnStatusLine && (engines.isNotEmpty() || running != null || access != null || review)) {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s1), itemVerticalAlignment = Alignment.CenterVertically) {
                        if (engines.isNotEmpty()) logos()
                        running?.let { Text(runningText(it), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
                        if (review) RequestChip(row.id) { onReview!!(row.requestId!!) }
                        else if (access != null) AccessChip(stringResource(R.string.hosts_access_until, clockTime(access.until!!)))
                    }
                }
                if (startable && (large || !online)) StartButton(row, online, selected, onStart)
            }
        },
    )
}

/** The free capacity or the one reason, whichever tells more ("2 of 4 free", "Access window closed"); offline, since when. */
@Composable
private fun rowDetail(row: HostRowModel, now: Long): String? = when {
    row.status == HostStatusCode.Offline && row.lastSeenAt != null -> stringResource(R.string.hosts_last_seen, agoText(now, row.lastSeenAt))
    row.notInstalled -> stringResource(R.string.hosts_install_next)
    row.status == HostStatusCode.Offline && !row.daemon -> stringResource(R.string.hosts_never_seen)
    row.status == HostStatusCode.NoRemoteStart && !row.daemon -> stringResource(R.string.hosts_reason_no_daemon)
    row.reason != null && row.status != HostStatusCode.Ready -> hostReasonText(row.reason)
    row.slots != null -> stringResource(R.string.hosts_slots, row.slots.free, row.slots.total)
    else -> null
}

/**
 * The row's status: glyph, then "Word · detail" as one sentence, the separator the Inbox uses (AN7 R1-22). A selected
 * row is tinted secondaryContainer, where the tone colours drop under 4.5:1: there the word takes the row's on-colour
 * and only the glyph keeps the tone (still glyph + word).
 */
@Composable
private fun RowStatus(label: String, detail: String?, tone: StatusTone, icon: ImageVector?, selected: Boolean) {
    val large = Layout.largeText
    val word = if (selected) MaterialTheme.colorScheme.onSecondaryContainer else tone.colors().foreground
    Row(verticalAlignment = if (large) Alignment.Top else Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s1)) {
        // The glyph scales with the text and is centred on the first line, also when the status wraps (FR-33).
        val line = with(LocalDensity.current) { MaterialTheme.typography.bodyMedium.lineHeight.toDp() }
        if (icon != null) Box(Modifier.height(line), contentAlignment = Alignment.Center) {
            Icon(icon, null, Modifier.size(glyphSize(Size.IconInline)), tint = tone.colors().foreground)
        }
        Text(
            buildAnnotatedString {
                withStyle(MaterialTheme.typography.labelLarge.toSpanStyle().copy(color = word)) { append(label) }
                if (detail != null) append(" · $detail")
            },
            style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
            maxLines = if (large) 4 else 1, overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun StartButton(row: HostRowModel, online: Boolean, selected: Boolean, onStart: () -> Unit) {
    if (online) {
        // A selected row is tinted secondaryContainer, the tonal button's own colour: it switches to a surface tone there.
        val colors = if (selected) ButtonDefaults.filledTonalButtonColors(containerColor = MaterialTheme.colorScheme.surface, contentColor = MaterialTheme.colorScheme.primary)
            else ButtonDefaults.filledTonalButtonColors()
        FilledTonalButton(onStart, Modifier.heightIn(min = Size.TouchMin).testTag("start-host:${row.id}"), colors = colors) { Text(stringResource(R.string.hosts_start)) }
    } else {
        Text(stringResource(R.string.hosts_start_reconnect), Modifier.testTag("start-host-offline:${row.id}"),
            style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/** The host's 40 dp avatar: the server glyph on one neutral container, never a status hue (the status is the word beside it). */
@Composable
fun HostAvatar(modifier: Modifier = Modifier) {
    val colors = StatusTone.Neutral.colors()
    Box(modifier.size(Size.AvatarRow).background(colors.container, CircleShape), contentAlignment = Alignment.Center) {
        Icon(AppIcons.Hosts, null, Modifier.size(Size.AvatarGlyph), tint = colors.onContainer)
    }
}

@Composable
private fun AccessChip(label: String) {
    // An open access window closes by itself: plain information, neutral (operator rule C1).
    val colors = StatusTone.Neutral.colors()
    Surface(Modifier.clearAndSetSemantics { contentDescription = label }, shape = AppShape.Chip, color = colors.container, contentColor = colors.onContainer) {
        Row(Modifier.heightIn(min = Size.ChipCompact).padding(horizontal = Space.s2, vertical = Space.half), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s1)) {
            Icon(AppIcons.Lock, null, Modifier.size(glyphSize(Size.Glyph)))
            Text(label, style = MaterialTheme.typography.labelMedium, maxLines = 1)
        }
    }
}

/** "Access requested": a 48 dp target that opens the approval sheet (the decision UI is the sheet). */
@Composable
private fun RequestChip(hostId: Long, onClick: () -> Unit) {
    val colors = StatusTone.Attention.colors()
    val label = stringResource(R.string.hosts_access_requested)
    Surface(
        onClick = onClick,
        modifier = Modifier.minimumInteractiveComponentSize().testTag("access-requested:$hostId").semantics { role = Role.Button; contentDescription = label },
        shape = AppShape.Chip, color = colors.container, contentColor = colors.onContainer,
    ) {
        Row(Modifier.heightIn(min = Size.Chip).padding(horizontal = Space.s3), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s1)) {
            Icon(AppIcons.Shield, null, Modifier.size(glyphSize(Size.IconInline)))
            Text(label, style = MaterialTheme.typography.labelLarge, maxLines = 1)
        }
    }
}

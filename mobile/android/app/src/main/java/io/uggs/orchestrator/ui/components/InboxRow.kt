package io.uggs.orchestrator.ui.components

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Badge
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.tabular

/** From this font scale on, rows stack their metadata under the title and let the title wrap. */
const val LARGE_TEXT_SCALE = 1.3f

/**
 * The shared row frame of the Agents list and Search: the face, the name with its host beside it and the time at the right,
 * and below it one line of what is going on. No line and no box around it; the press and the selection are a rounded area
 * 12 dp beyond the text. At large text the name wraps and host and time get their own line, so identities stay complete.
 *
 * [supporting] is what stands under the name, [below] what the row offers (answers, buttons): its own full width, so a
 * button never wraps because a badge stands beside it. [stateDescription] carries what colour and badges say.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun InboxRow(
    title: String,
    /** The launch name at the start of [title]: kept at title strength, the task after it muted (R1-47). */
    titleLead: String? = null,
    avatar: @Composable () -> Unit,
    modifier: Modifier = Modifier,
    host: String? = null,
    time: String? = null,
    unread: Int = 0,
    selected: Boolean = false,
    stateDescription: String? = null,
    onClick: (() -> Unit)? = null,
    onLongClick: (() -> Unit)? = null,
    /** What the long press offers, read by TalkBack ("More actions"); required with [onLongClick] to be discoverable. */
    onLongClickLabel: String? = null,
    trailing: (@Composable RowScope.() -> Unit)? = null,
    below: (@Composable ColumnScope.() -> Unit)? = null,
    supporting: (@Composable ColumnScope.() -> Unit)? = null,
) {
    val large = LocalDensity.current.fontScale >= LARGE_TEXT_SCALE
    val colors = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    // Click, long click and the state description sit on one node (the Surface's own chain), so TalkBack focuses a
    // single row that says its title, its state and both actions. The clip keeps the ripple inside the rounded area.
    val clickable = if (onClick != null || onLongClick != null) {
        Modifier.clip(AppShape.Control).combinedClickable(onClick = { onClick?.invoke() }, onLongClick = onLongClick, onLongClickLabel = onLongClickLabel)
    } else Modifier
    Surface(
        modifier.fillMaxWidth().then(clickable).semantics(mergeDescendants = true) {
            if (stateDescription != null) this.stateDescription = stateDescription
            // The conversation open in the detail pane is announced as selected, not only tinted.
            if (selected) this.selected = true
        },
        shape = AppShape.Control,
        color = if (selected) colors.secondaryContainer else colors.surface,
        contentColor = colors.onSurface,
    ) {
        // The face stands beside the name it identifies, also in a tall row.
        Row(Modifier.heightIn(min = 56.dp).padding(horizontal = Space.s3, vertical = Space.s2), horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
            CompositionLocalProvider(LocalAvatarGround provides if (selected) colors.secondaryContainer else Color.Unspecified) { avatar() }
            Column(Modifier.weight(1f).align(Alignment.CenterVertically), verticalArrangement = Arrangement.spacedBy(Space.half)) {
                Row(horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                    Row(Modifier.weight(1f).alignByBaseline(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            titleText(title, titleLead, colors.onSurfaceVariant), Modifier.weight(1f, fill = false).alignByBaseline(),
                            style = type.titleSmall, fontWeight = if (unread > 0) FontWeight.Bold else FontWeight.SemiBold,
                            maxLines = if (large) 3 else if (host == null) 2 else 1, overflow = TextOverflow.Ellipsis,
                        )
                        if (host != null && !large) RowMeta(host, Modifier.alignByBaseline())
                    }
                    if (time != null && !large) RowTime(time, Modifier.alignByBaseline())
                    if (large && unread > 0) UnreadBadge(unread, Modifier.alignByBaseline())
                }
                if (large && (host != null || time != null)) Row(horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                    if (host != null) RowMeta(host, Modifier.weight(1f, fill = false).alignByBaseline())
                    if (time != null) RowTime(time, Modifier.alignByBaseline())
                }
                if (supporting != null) Row(horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(Space.half)) { supporting() }
                    if (!large && unread > 0) UnreadBadge(unread)
                } else if (!large && unread > 0) UnreadBadge(unread)
                if (below != null) Column(Modifier.padding(top = Space.s2, bottom = Space.s1), verticalArrangement = Arrangement.spacedBy(Space.s2)) { below() }
            }
            trailing?.invoke(this)
        }
    }
}

/** Where an agent runs: the short host name beside its own, muted. */
@Composable
private fun RowMeta(text: String, modifier: Modifier = Modifier) {
    Text(text, modifier, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
}

@Composable
private fun RowTime(time: String, modifier: Modifier = Modifier) {
    Text(time, modifier, style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Normal).tabular, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
}

/** The unread count badge (primary). Its meaning is in the row's state description, so TalkBack does not read the bare number too. */
@Composable
fun UnreadBadge(count: Int, modifier: Modifier = Modifier) {
    Badge(modifier.clearAndSetSemantics {}, containerColor = MaterialTheme.colorScheme.primary, contentColor = MaterialTheme.colorScheme.onPrimary) {
        Text(if (count > 99) "99+" else count.toString(), style = MaterialTheme.typography.labelMedium.tabular)
    }
}

/** The muted second line of a row (one line at normal text, two at large text). */
@Composable
fun RowSupportingText(text: String, modifier: Modifier = Modifier, maxLines: Int = if (LocalDensity.current.fontScale >= LARGE_TEXT_SCALE) 3 else 2) {
    Text(text, modifier, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = maxLines, overflow = TextOverflow.Ellipsis)
}

/** `Name · Task` with the task (and its separator) muted and at normal weight; plain when [lead] does not start [title]. */
private fun titleText(title: String, lead: String?, muted: Color): AnnotatedString {
    if (lead.isNullOrEmpty() || title.length <= lead.length || !title.startsWith(lead)) return AnnotatedString(title)
    return buildAnnotatedString {
        append(lead)
        withStyle(SpanStyle(color = muted, fontWeight = FontWeight.Normal)) { append(title.substring(lead.length)) }
    }
}

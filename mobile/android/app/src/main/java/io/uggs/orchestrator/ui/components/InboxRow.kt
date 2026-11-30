package io.uggs.orchestrator.ui.components

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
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
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.tabular

/** From this font scale on, rows stack their metadata under the title and let the title wrap. */
const val LARGE_TEXT_SCALE = 1.3f

/**
 * The shared row frame of the Inbox, Search and Hosts lists (PLAN §1.4 row anatomy; agents and rooms look
 * identical). Min height 64 dp, grows with its content. The title wraps to two lines (three at large text)
 * and host chip and time move to their own line, so identities stay complete.
 *
 * [supporting] is the second line (question, working timer, "You: …", last preview), owned by the feature.
 * [stateDescription] carries what colour and badges say (e.g. "2 unread replies").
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
    emphasized: Boolean = unread > 0,
    stateDescription: String? = null,
    onClick: (() -> Unit)? = null,
    onLongClick: (() -> Unit)? = null,
    /** What the long press offers, read by TalkBack ("More actions"); required with [onLongClick] to be discoverable. */
    onLongClickLabel: String? = null,
    trailing: (@Composable RowScope.() -> Unit)? = null,
    supporting: (@Composable () -> Unit)? = null,
) {
    val large = LocalDensity.current.fontScale >= LARGE_TEXT_SCALE
    val colors = MaterialTheme.colorScheme
    // Click, long click and the state description sit on one node (the Surface's own chain), so TalkBack focuses a
    // single row that says its title, its state and both actions. The clip keeps the ripple inside the card shape.
    val clickable = if (onClick != null || onLongClick != null) {
        Modifier.clip(AppShape.Card).combinedClickable(onClick = { onClick?.invoke() }, onLongClick = onLongClick, onLongClickLabel = onLongClickLabel)
    } else Modifier
    Surface(
        modifier.fillMaxWidth().then(clickable).semantics(mergeDescendants = true) {
            if (stateDescription != null) this.stateDescription = stateDescription
            // The conversation open in the detail pane is announced as selected, not only tinted.
            if (selected) this.selected = true
        },
        shape = AppShape.Card,
        color = if (selected) colors.secondaryContainer else colors.surface,
        contentColor = if (selected) colors.onSecondaryContainer else colors.onSurface,
    ) {
        Row(
            Modifier.heightIn(min = Size.RowMin).padding(horizontal = Space.s3, vertical = Space.s2),
            verticalAlignment = if (large) Alignment.Top else Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(Space.s3),
        ) {
            // Top-aligned: in tall rows (question, buttons) the avatar stays beside the name it identifies.
            Box(Modifier.align(Alignment.Top)) { avatar() }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                // Chip, time and badge sit on the title's first baseline, so the right-hand column keeps one scan line
                // whether the title wraps or not.
                Row(verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                    Text(
                        titleText(title, titleLead, colors.onSurfaceVariant),
                        Modifier.weight(1f, fill = !large || time == null).alignByBaseline(),
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = if (emphasized) FontWeight.Bold else FontWeight.SemiBold,
                        // Two lines at normal text: launch name and task are the identity and must not be cut short.
                        maxLines = if (large) 3 else 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (!large) {
                        if (host != null) HostChip(host, Modifier.alignByBaseline())
                        if (time != null) RowTime(time, unread > 0, Modifier.alignByBaseline())
                    }
                    if (unread > 0) UnreadBadge(unread, Modifier.alignByBaseline())
                }
                if (large && (host != null || time != null)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                        if (host != null) HostChip(host)
                        if (time != null) RowTime(time, unread > 0)
                    }
                }
                supporting?.invoke()
            }
            trailing?.invoke(this)
        }
    }
}

@Composable
private fun RowTime(time: String, unread: Boolean, modifier: Modifier = Modifier) {
    // Primary only next to unread replies: on a Needs-you row the signal is amber, and a working row already has ring and timer.
    Text(
        time, modifier,
        style = MaterialTheme.typography.labelMedium.tabular,
        color = if (unread) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
        maxLines = 1,
    )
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
    Text(text, modifier, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = maxLines, overflow = TextOverflow.Ellipsis)
}

/** `Name · Task` with the task (and its separator) muted and at normal weight; plain when [lead] does not start [title]. */
private fun titleText(title: String, lead: String?, muted: Color): AnnotatedString {
    if (lead.isNullOrEmpty() || title.length <= lead.length || !title.startsWith(lead)) return AnnotatedString(title)
    return buildAnnotatedString {
        append(lead)
        withStyle(SpanStyle(color = muted, fontWeight = FontWeight.Normal)) { append(title.substring(lead.length)) }
    }
}

package io.uggs.orchestrator.ui.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.positionInParent
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space

/*
 * The buttons of the app. One filled button per screen, sheet or waiting item ([PrimaryButton], in a page's bar
 * [HeadButton]); everything beside it is outlined or plain text. [MoreLink] leads from a part of a page to the page that
 * owns it. Screens never use Material's buttons directly: their pill shape and tonal fills are not ours.
 */

private val FilledPadding = PaddingValues(horizontal = 18.dp, vertical = 10.dp)
/** What a text button keeps around its label. */
internal val QUIET_INSET = 12.dp
private val QuietPadding = PaddingValues(horizontal = QUIET_INSET, vertical = 10.dp)

/** The one filled button. [danger]: it deletes or ends something. */
@Composable
fun PrimaryButton(onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true, danger: Boolean = false, content: @Composable RowScope.() -> Unit) {
    val colors = MaterialTheme.colorScheme
    Button(
        onClick, modifier.heightIn(min = Size.Control), enabled, shape = AppShape.Control, elevation = null, contentPadding = FilledPadding,
        colors = ButtonDefaults.buttonColors(
            containerColor = if (danger) colors.error else colors.primary, contentColor = if (danger) colors.onError else colors.onPrimary,
            disabledContainerColor = colors.surfaceContainerHigh, disabledContentColor = colors.onSurfaceVariant.copy(alpha = 0.7f),
        ),
        content = { Label(TextAlign.Center) { content() } },
    )
}

/** Every other button with an edge: an answer, a second choice, "Check again". */
@Composable
fun SecondaryButton(onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true, danger: Boolean = false, content: @Composable RowScope.() -> Unit) {
    val colors = MaterialTheme.colorScheme
    OutlinedButton(
        onClick, modifier.heightIn(min = Size.Control), enabled, shape = AppShape.Control, contentPadding = FilledPadding,
        border = BorderStroke(1.dp, if (enabled) AppTheme.status.buttonEdge else colors.outlineVariant),
        colors = ButtonDefaults.outlinedButtonColors(
            containerColor = AppTheme.status.control, contentColor = if (danger) colors.error else colors.onSurface,
            disabledContainerColor = AppTheme.status.control, disabledContentColor = colors.onSurfaceVariant.copy(alpha = 0.7f),
        ),
        content = { Label(TextAlign.Center) { content() } },
    )
}

/**
 * Plain text: cancel, discard, "Other duration…". [muted] for what nobody has to press. [flush]: where it opens a line,
 * alone under a text or wrapped below other buttons, its label starts where theirs do and only the press area reaches further out.
 */
@Composable
fun QuietButton(
    onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true, danger: Boolean = false, muted: Boolean = false, flush: Boolean = false,
    content: @Composable RowScope.() -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    TextButton(
        onClick, (if (flush) Modifier.flushAtLineStart() else Modifier).then(modifier).heightIn(min = Size.Control), enabled, shape = AppShape.Control, contentPadding = QuietPadding,
        colors = ButtonDefaults.textButtonColors(
            contentColor = when { danger -> colors.error; muted -> colors.onSurfaceVariant; else -> colors.primary },
            disabledContentColor = colors.onSurfaceVariant.copy(alpha = 0.7f),
        ),
        content = { Label(if (flush) TextAlign.Start else TextAlign.Center) { content() } },
    )
}

/**
 * A page's main action, at the right of its title: filled, as on the console, and on a phone the glyph alone. [label] is
 * what TalkBack reads.
 */
@Composable
fun HeadButton(label: String, icon: ImageVector, onClick: () -> Unit, modifier: Modifier = Modifier) {
    val colors = MaterialTheme.colorScheme
    Button(
        // The bar keeps 4 dp at its end; with the rest of the gutter the button ends where the page's panels do.
        onClick, Modifier.padding(end = Layout.gutter - Space.s1).then(modifier).heightIn(min = Size.Control), shape = AppShape.Control, elevation = null,
        contentPadding = PaddingValues(horizontal = 14.dp), colors = ButtonDefaults.buttonColors(containerColor = colors.primary, contentColor = colors.onPrimary),
    ) { Icon(icon, label, Modifier.size(20.dp)) }
}

/** "All accounts ›": from a part of a page to the page that owns it. It ends where the panel below it ends. */
@Composable
fun MoreLink(label: String, onClick: () -> Unit, modifier: Modifier = Modifier) {
    Row(
        modifier.clip(AppShape.Control).clickable(role = Role.Button, onClick = onClick).heightIn(min = Size.Control).padding(start = Space.s3),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s1),
    ) {
        Text(label, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Icon(AppIcons.Chevron, null, Modifier.size(glyphSize(Size.IconInline)), tint = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/** A label that takes two lines (large text) stands centered in its button; where the button opens a line, it starts there. */
@Composable
private fun Label(align: TextAlign, content: @Composable () -> Unit) =
    CompositionLocalProvider(LocalTextStyle provides LocalTextStyle.current.copy(textAlign = align), content = content)

private fun Modifier.flushAtLineStart(): Modifier = layout { measurable, constraints ->
    val button = measurable.measure(constraints)
    layout(button.width, button.height) {
        // Beside another button it keeps its place; only the row knows whether it wrapped.
        val opensLine = coordinates?.let { it.positionInParent().x < 1f } ?: true
        button.placeRelative(if (opensLine) -QUIET_INSET.roundToPx() else 0, 0)
    }
}

/** Between two lines of wrapped buttons. Their touch areas keep them apart; at large text a button fills its own. */
@Composable
@ReadOnlyComposable
internal fun buttonLineGap(): Dp = if (Layout.largeText) Space.s2 else Space.s1

/** For a text button at the end of a line that may wrap: its label ends with the line, or starts with the one it opens. */
internal fun Modifier.flushAtLineEdge(): Modifier = layout { measurable, constraints ->
    val button = measurable.measure(constraints)
    layout(button.width, button.height) {
        val opensLine = coordinates?.let { it.positionInParent().x < 1f } ?: false
        button.placeRelative(if (opensLine) -QUIET_INSET.roundToPx() else QUIET_INSET.roundToPx(), 0)
    }
}

/**
 * The edge of a field: `outline` keeps the 3:1 non-text floor on every surface step (ContrastTest), because nothing else says
 * where to tap. A button's edge is quieter ([AppTheme] `buttonEdge`): its label says what it is.
 */
@Composable
@ReadOnlyComposable
fun controlEdge(enabled: Boolean = true): BorderStroke =
    BorderStroke(1.dp, if (enabled) MaterialTheme.colorScheme.outline else MaterialTheme.colorScheme.outlineVariant)

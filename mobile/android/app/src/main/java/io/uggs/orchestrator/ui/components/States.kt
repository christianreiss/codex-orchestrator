package io.uggs.orchestrator.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space

/** A label and an action for empty and error states. */
data class StateAction(val label: String, val onClick: () -> Unit)

/**
 * A full empty state ("No agent is online"): a tonal glyph disc, a title, an explanation and up to two
 * actions. Centred, width-limited, scrollable at large text.
 */
@Composable
fun EmptyState(
    title: String,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    body: String? = null,
    tone: StatusTone = StatusTone.Info,
    primary: StateAction? = null,
    secondary: StateAction? = null,
) {
    Box(modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(Space.s6), contentAlignment = Alignment.Center) {
        Column(Modifier.widthIn(max = 420.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(Space.s3)) {
            if (icon != null) {
                val colors = tone.colors()
                Box(Modifier.size(72.dp).background(colors.container, CircleShape), contentAlignment = Alignment.Center) {
                    Icon(icon, null, Modifier.size(32.dp), tint = colors.onContainer)
                }
                Box(Modifier.heightIn(min = Space.s1))
            }
            Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge, textAlign = TextAlign.Center)
            if (body != null) Text(body, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
            if (primary != null || secondary != null) Box(Modifier.heightIn(min = Space.s2))
            if (primary != null) Button(primary.onClick, Modifier.heightIn(min = Size.TouchMin)) { Text(primary.label) }
            if (secondary != null) TextButton(secondary.onClick, Modifier.heightIn(min = Size.TouchMin)) { Text(secondary.label) }
        }
    }
}

/** A full error state with Retry: used when a screen has nothing to show because its load failed. */
@Composable
fun ErrorState(title: String, modifier: Modifier = Modifier, body: String? = null, onRetry: (() -> Unit)? = null, secondary: StateAction? = null) {
    EmptyState(
        title, modifier, icon = AppIcons.Error, body = body, tone = StatusTone.Error,
        primary = onRetry?.let { StateAction(stringResource(R.string.action_retry), it) }, secondary = secondary,
    )
}

/**
 * A per-scope notice ("Couldn't load rooms · Retry") that never hides other content (PLAN §1.4): the one inset,
 * tone-coloured card for scoped problems (Inbox read errors, Search errors and limits). [asOf] adds "showing data
 * from 14:02" when older data stays visible. At large text Retry goes under the words, as in [LinkBanner], so the
 * sentence keeps whole words.
 */
@Composable
fun InlineError(message: String, modifier: Modifier = Modifier, asOf: String? = null, tone: StatusTone = StatusTone.Error, onRetry: (() -> Unit)? = null) {
    val colors = tone.colors()
    val glyph = tone.defaultIcon() ?: AppIcons.About
    val stacked = Layout.largeText
    Surface(modifier.fillMaxWidth().widthIn(max = MaxWidth.List), shape = AppShape.Card, color = colors.container, contentColor = colors.onContainer) {
        Column(Modifier.padding(start = Space.s3, end = Space.s1)) {
            Row(Modifier.heightIn(min = Size.TouchMin), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                Icon(glyph, null, Modifier.size(Size.IconSmall), tint = colors.onContainer)
                Column(Modifier.weight(1f).padding(vertical = Space.s2).padding(end = if (stacked) Space.s2 else 0.dp)) {
                    Text(message, style = MaterialTheme.typography.bodyMedium)
                    if (asOf != null) Text(asOf, style = MaterialTheme.typography.bodySmall)
                }
                if (onRetry != null && !stacked) RetryButton(onRetry, colors.onContainer)
            }
            if (onRetry != null && stacked) Box(Modifier.align(Alignment.End)) { RetryButton(onRetry, colors.onContainer) }
        }
    }
}

@Composable
private fun RetryButton(onRetry: () -> Unit, color: androidx.compose.ui.graphics.Color) {
    TextButton(onRetry, Modifier.heightIn(min = Size.TouchMin)) { Text(stringResource(R.string.action_retry), color = color, maxLines = 1, softWrap = false) }
}

/** The stub of a destination whose feature package has not landed yet ("Coming in this build"). */
@Composable
fun ComingSoon(modifier: Modifier = Modifier, icon: ImageVector? = null) {
    EmptyState(
        stringResource(R.string.coming_in_this_build), modifier.testTag("coming-soon"), icon = icon,
        body = stringResource(R.string.coming_in_this_build_body), tone = StatusTone.Info,
    )
}

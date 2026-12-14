package io.uggs.orchestrator.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.Space

/**
 * The one status vocabulary of the app: every state is a glyph + a word + a tone. Screens
 * pick a tone; the colours come only from here.
 */
enum class StatusTone { Ok, Attention, Warning, Error, Idle, Working, Info, Neutral }

@Immutable
data class ToneColors(val foreground: Color, val container: Color, val onContainer: Color)

@Composable
fun StatusTone.colors(): ToneColors {
    val s = AppTheme.status
    val c = MaterialTheme.colorScheme
    return when (this) {
        StatusTone.Ok -> ToneColors(s.ok, s.okContainer, s.onOkContainer)
        StatusTone.Attention -> ToneColors(s.attention, s.attentionContainer, s.onAttentionContainer)
        StatusTone.Warning -> ToneColors(s.warning, s.warningContainer, s.onWarningContainer)
        StatusTone.Error -> ToneColors(s.error, s.errorContainer, s.onErrorContainer)
        StatusTone.Idle -> ToneColors(s.idle, c.surfaceContainerHighest, c.onSurfaceVariant)
        StatusTone.Working -> ToneColors(c.primary, c.primaryContainer, c.onPrimaryContainer)
        // Info is the quiet tone: in dark the primary container reads as loud as an error chip.
        StatusTone.Info -> ToneColors(c.primary, c.secondaryContainer, c.onSecondaryContainer)
        StatusTone.Neutral -> ToneColors(c.onSurfaceVariant, c.surfaceContainerHigh, c.onSurfaceVariant)
    }
}

/** The default glyph of a tone, for chips that have no more specific one. */
fun StatusTone.defaultIcon(): ImageVector? = when (this) {
    StatusTone.Ok -> AppIcons.Ok
    StatusTone.Attention -> AppIcons.Attention
    StatusTone.Warning -> AppIcons.Warning
    StatusTone.Error -> AppIcons.Error
    StatusTone.Idle -> AppIcons.Sleeping
    StatusTone.Working -> AppIcons.Clock
    StatusTone.Info, StatusTone.Neutral -> null
}

/** A filled status chip: glyph + word on the tone's container (8 dp corners). Not clickable. */
@Composable
fun StatusChip(label: String, tone: StatusTone, modifier: Modifier = Modifier, icon: ImageVector? = tone.defaultIcon(), maxLines: Int = 1) {
    val colors = tone.colors()
    Surface(modifier.clearAndSetSemantics { contentDescription = label }, shape = AppShape.Chip, color = colors.container, contentColor = colors.onContainer) {
        Row(
            Modifier.heightIn(min = 24.dp).padding(horizontal = Space.s2, vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(Space.s1),
        ) {
            if (icon != null) Icon(icon, null, Modifier.size(glyphSize(14.dp)), tint = colors.onContainer)
            Text(label, style = MaterialTheme.typography.labelMedium, maxLines = maxLines, overflow = TextOverflow.Ellipsis)
        }
    }
}

/** An unboxed status for rows and headers: tone-coloured glyph + word in the row's text colour. */
@Composable
fun StatusWord(label: String, tone: StatusTone, modifier: Modifier = Modifier, icon: ImageVector? = tone.defaultIcon(), maxLines: Int = 1) {
    val colors = tone.colors()
    Row(modifier.clearAndSetSemantics { contentDescription = label }, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s1)) {
        if (icon != null) Icon(icon, null, Modifier.size(glyphSize(16.dp)), tint = colors.foreground)
        Text(label, style = MaterialTheme.typography.labelLarge, color = colors.foreground, maxLines = maxLines, overflow = TextOverflow.Ellipsis)
    }
}

/** The muted host short-name chip of a row ("build-02"). */
@Composable
fun HostChip(name: String, modifier: Modifier = Modifier) {
    Surface(modifier, shape = AppShape.Chip, color = MaterialTheme.colorScheme.surfaceContainerHigh, contentColor = MaterialTheme.colorScheme.onSurfaceVariant) {
        Text(name, Modifier.padding(horizontal = 6.dp, vertical = 1.dp), style = MaterialTheme.typography.labelMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

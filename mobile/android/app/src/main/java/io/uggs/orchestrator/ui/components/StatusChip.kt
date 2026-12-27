package io.uggs.orchestrator.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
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
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.Space

/**
 * The one status vocabulary of the app: every state is a word and a tone, with a glyph where it deviates. Screens pick a
 * tone; the colours come only from here. What needs nobody (Neutral, Idle, Info) has no colour. Warning is the same amber
 * as Attention: something a person should look at.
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
        StatusTone.Attention, StatusTone.Warning -> ToneColors(s.attention, s.attentionContainer, s.onAttentionContainer)
        StatusTone.Error -> ToneColors(s.error, s.errorContainer, s.onErrorContainer)
        StatusTone.Working -> ToneColors(s.ok, s.okContainer, s.onOkContainer)
        StatusTone.Idle, StatusTone.Info, StatusTone.Neutral -> ToneColors(c.onSurfaceVariant, c.surfaceContainer, c.onSurfaceVariant)
    }
}

/** The glyph of a tone where nothing more specific is known. */
fun StatusTone.defaultIcon(): ImageVector? = when (this) {
    StatusTone.Ok -> AppIcons.Ok
    StatusTone.Attention -> AppIcons.Attention
    StatusTone.Warning -> AppIcons.Warning
    StatusTone.Error -> AppIcons.Error
    StatusTone.Idle -> AppIcons.Sleeping
    StatusTone.Working -> AppIcons.Clock
    StatusTone.Info, StatusTone.Neutral -> null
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

package io.uggs.orchestrator.ui.components

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.Motion
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.rememberAnimationsEnabled

/** The glyphs of the delivery vocabulary (PLAN §1.6). AN2 maps each state to one glyph and a word. */
enum class DeliveryGlyph { Clock, ClockOffline, Alert, Check, Arrow, DoubleCheck, DoubleCheckFilled, Ring, Reply, Undo, Cross }

/** Muted for the normal ladder, [Read] in primary, [Error] for failed/not sent. */
enum class DeliveryTone { Muted, Read, Error }

private fun DeliveryGlyph.icon(): ImageVector? = when (this) {
    DeliveryGlyph.Clock -> AppIcons.Clock
    DeliveryGlyph.ClockOffline -> AppIcons.CloudOff
    DeliveryGlyph.Alert -> AppIcons.Error
    DeliveryGlyph.Check -> AppIcons.Check
    DeliveryGlyph.Arrow -> AppIcons.Sending
    DeliveryGlyph.DoubleCheck, DeliveryGlyph.DoubleCheckFilled -> AppIcons.DoubleCheck
    DeliveryGlyph.Reply -> AppIcons.Replied
    DeliveryGlyph.Undo -> AppIcons.Withdrawn
    DeliveryGlyph.Cross -> AppIcons.Close
    DeliveryGlyph.Ring -> null
}

/**
 * A delivery state under an own message: glyph + [word] (12 sp) when [showWord], glyph only otherwise. The
 * word is the node's description when shown and its state description when only the glyph is, so TalkBack
 * says it once, also on glyph-only messages. The glyph
 * crossfades when the state changes; Working shows a small spinning ring (static when animations are off).
 * [style] sets the word in another text style (the Inbox row's body size); the glyph then grows with that
 * style's font size, so it keeps pace with the system font scale.
 */
@Composable
fun DeliveryLabel(glyph: DeliveryGlyph, word: String, modifier: Modifier = Modifier, showWord: Boolean = true, tone: DeliveryTone = DeliveryTone.Muted, style: TextStyle? = null) {
    val color = when (tone) {
        DeliveryTone.Muted -> MaterialTheme.colorScheme.onSurfaceVariant
        DeliveryTone.Read -> MaterialTheme.colorScheme.primary
        DeliveryTone.Error -> AppTheme.status.error
    }
    // 14 dp beside the 12 sp label; beside a larger style, the font size scaled by the same ratio (sp, so it follows the font scale).
    val glyphSize = style?.let { with(LocalDensity.current) { (it.fontSize * GLYPH_TO_FONT).toDp() } } ?: 14.dp
    Row(
        // One word per node (TalkBack said it twice): a visible word is the description, a glyph alone carries it as state.
        modifier.clearAndSetSemantics { if (showWord) contentDescription = word else stateDescription = word },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Space.s1),
    ) {
        AnimatedContent(glyph, transitionSpec = { fadeIn(tween(Motion.CROSSFADE_MS)) togetherWith fadeOut(tween(Motion.CROSSFADE_MS)) }, label = "delivery") { shown ->
            DeliveryIcon(shown, color, glyphSize)
        }
        if (showWord) Text(word, style = style ?: MaterialTheme.typography.labelMedium, color = color, maxLines = 2)
    }
}

private const val GLYPH_TO_FONT = 14f / 12f

@Composable
private fun DeliveryIcon(glyph: DeliveryGlyph, color: Color, size: Dp = 14.dp) {
    val icon = glyph.icon()
    if (icon != null) Icon(icon, null, Modifier.size(size), tint = color)
    else Box(Modifier.size(size), contentAlignment = Alignment.Center) {
        if (rememberAnimationsEnabled()) CircularProgressIndicator(Modifier.size(size * 11f / 14f), color = color, strokeWidth = 1.5.dp)
        else CircularProgressIndicator(progress = { 0.75f }, modifier = Modifier.size(size * 11f / 14f), color = color, strokeWidth = 1.5.dp)
    }
}

package io.uggs.orchestrator.ui.components

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.Motion
import io.uggs.orchestrator.ui.theme.rememberAnimationsEnabled

/** The state of one thing as a small mark, the console's `StatusDot`. */
enum class DotState {
    /** A dot in a soft ring: at work right now. */
    Working,
    /** Filled: there. */
    On,
    /** Hollow: not there, or asleep. */
    Off,
    /** Amber: waits for the operator. */
    Attention,
    Failed,
}

/** How far the ring of [DotState.Working] stands beyond the dot, as a factor of its size. */
private const val RING = 1.9f
private const val RING_ALPHA = 0.28f
private const val RINGS = 3

/**
 * The words beside it carry the meaning, so the mark is decorative. Work in progress sends out three rings and then keeps
 * one still: it says "alive" without asking for attention for ever. With animations off the still ring shows at once.
 */
@Composable
fun StatusDot(state: DotState, modifier: Modifier = Modifier, size: Dp = 8.dp) {
    val status = AppTheme.status
    val hollow = MaterialTheme.colorScheme.outline
    val color = when (state) {
        DotState.Working, DotState.On -> status.live
        DotState.Attention -> status.attentionMark
        DotState.Failed -> status.error
        DotState.Off -> hollow
    }
    // A ring grows from the dot's edge to RING and fades out; the last one stays.
    val growth = remember { Animatable(1f) }
    var fading by remember { mutableFloatStateOf(0f) }
    val animations = rememberAnimationsEnabled()
    if (state == DotState.Working) LaunchedEffect(animations) {
        if (animations) {
            fading = 1f
            repeat(RINGS) { growth.snapTo(0f); growth.animateTo(1f, tween(Motion.PULSE_MS, easing = Motion.EmphasizedDecelerate)) }
            fading = 0f
            growth.snapTo(0f)
            growth.animateTo(1f, tween(Motion.CROSSFADE_MS))
        }
    }
    Canvas(modifier.size(size)) {
        val radius = this.size.minDimension / 2
        when (state) {
            DotState.Off -> { val line = radius * 0.4f; drawCircle(color, radius - line / 2, style = Stroke(line)) }
            DotState.Working -> {
                val reach = growth.value
                val alpha = if (fading > 0f) RING_ALPHA * 2 * (1f - reach) else RING_ALPHA
                drawCircle(color.copy(alpha = alpha), radius * (1f + (RING - 1f) * reach))
                drawCircle(color, radius)
            }
            else -> drawCircle(color, radius)
        }
    }
}

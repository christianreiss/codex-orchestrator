package io.uggs.orchestrator.ui.components

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.size
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size as GeoSize
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.Motion
import kotlin.math.cos
import kotlin.math.sin

/**
 * One arc of a ring gauge. [fraction] null = no reading: a dashed, empty track, never 0 %. [level] picks the colour
 * by consequence (the console's `quota_colour`, the same rule as [UsageBar]); [muted] draws an old reading faded.
 */
data class RingArc(val fraction: Float?, val level: UsageLevel, val muted: Boolean = false)

/** The smallest fill of a non-zero reading (1.5 % of the circle), so 1 % is not mistaken for "no reading". */
const val RING_MIN_FRACTION = 0.015f

/** The font scale above which a ring gives way to the linear bars: the numeral no longer fits the hole. */
const val RING_MAX_FONT_SCALE = 1.3f

/** Sweep of an arc in degrees (0 = nothing drawn). Pure, for the unit test. */
fun ringSweep(fraction: Float?): Float {
    val f = fraction?.coerceIn(0f, 1f) ?: return 0f
    return if (f > 0f) f.coerceAtLeast(RING_MIN_FRACTION) * 360f else 0f
}

/**
 * Where an even pace would stand now, as a fraction of the ring: the used percentage minus the server's `pace_mark`
 * (points ahead of the linear pace, negative = behind). Pure, for the unit test.
 */
fun paceTickFraction(usedPercent: Double, paceMark: Double): Float = ((usedPercent - paceMark) / 100.0).toFloat().coerceIn(0f, 1f)

@Composable
private fun UsageLevel.ringFill(accent: Color): Color = when (this) {
    UsageLevel.Ok -> accent
    UsageLevel.Warning -> AppTheme.status.warning
    UsageLevel.Danger -> AppTheme.status.error
    UsageLevel.Unknown -> Color.Transparent
}

/** Grows from 0 to [target] when the ring first appears and follows every later change (static when animations are off). */
@Composable
private fun animatedFraction(target: Float, delayMs: Int): State<Float> {
    val anim = remember { Animatable(0f) }
    LaunchedEffect(target) { anim.animateTo(target, tween(Motion.BAR_MS, delayMs, Motion.EmphasizedDecelerate)) }
    return anim.asState()
}

/**
 * A ring gauge: [outer] around [inner] (an account's long window around its short one), starting at twelve o'clock.
 * The track is `surfaceContainerHighest`: the engine colour reaches 3:1 on it in both themes (`ContrastTest`),
 * `outlineVariant` (the bar's track) does not for the light Grok and the dark Claude persona. [paceTick] marks where an
 * even pace would stand on the outer ring. The picture is decorative: its words and values live in the text beside it.
 */
@Composable
fun UsageRing(
    outer: RingArc,
    accent: Color,
    size: Dp,
    modifier: Modifier = Modifier,
    inner: RingArc? = null,
    paceTick: Float? = null,
    center: @Composable BoxScope.() -> Unit = {},
) {
    val track = MaterialTheme.colorScheme.surfaceContainerHighest
    val dash = MaterialTheme.colorScheme.outline
    val tickColor = MaterialTheme.colorScheme.onSurface
    val outerFill = outer.level.ringFill(accent).let { if (outer.muted) it.copy(alpha = 0.45f) else it }
    val innerFill = inner?.level?.ringFill(accent)?.let { if (inner.muted) it.copy(alpha = 0.45f) else it }
    val outerSweep by animatedFraction(ringSweep(outer.fraction), 0)
    val innerSweep by animatedFraction(ringSweep(inner?.fraction), 90)
    Box(modifier.size(size).clearAndSetSemantics {}, contentAlignment = Alignment.Center) {
        Canvas(Modifier.size(size)) {
            val stroke = this.size.minDimension * 0.1f
            val gap = stroke * 0.4f
            drawRing(this.size.minDimension - stroke, stroke, outer.fraction == null, outerSweep, outerFill, track, dash)
            if (inner != null) {
                val diameter = this.size.minDimension - 2 * (stroke + gap) - stroke
                drawRing(diameter, stroke, inner.fraction == null, innerSweep, innerFill ?: Color.Transparent, track, dash)
            }
            if (paceTick != null && outer.fraction != null) {
                val radius = (this.size.minDimension - stroke) / 2f
                val angle = Math.toRadians(-90.0 + 360.0 * paceTick)
                val c = Offset(this.size.width / 2f, this.size.height / 2f)
                val reach = stroke * 0.8f
                drawLine(
                    tickColor,
                    Offset(c.x + ((radius - reach) * cos(angle)).toFloat(), c.y + ((radius - reach) * sin(angle)).toFloat()),
                    Offset(c.x + ((radius + reach) * cos(angle)).toFloat(), c.y + ((radius + reach) * sin(angle)).toFloat()),
                    strokeWidth = 2.dp.toPx(), cap = StrokeCap.Round,
                )
            }
        }
        center()
    }
}

private fun DrawScope.drawRing(diameter: Float, stroke: Float, noReading: Boolean, sweep: Float, fill: Color, track: Color, dash: Color) {
    val offset = (this.size.minDimension - diameter) / 2f
    val topLeft = Offset(offset, offset)
    val box = GeoSize(diameter, diameter)
    if (noReading) {
        drawArc(dash, 0f, 360f, false, topLeft, box, style = Stroke(stroke * 0.3f, pathEffect = PathEffect.dashPathEffect(floatArrayOf(stroke * 0.5f, stroke * 0.7f))))
        return
    }
    drawArc(track, 0f, 360f, false, topLeft, box, style = Stroke(stroke))
    if (sweep > 0f) drawArc(fill, -90f, sweep, false, topLeft, box, style = Stroke(stroke, cap = StrokeCap.Round))
}

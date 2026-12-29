package io.uggs.orchestrator.ui.components

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size as GeoSize
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.Motion
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.tabular

/** The server's usage `level` (console thresholds 80/95). [Unknown]: no reading, no fill. */
enum class UsageLevel { Ok, Warning, Danger, Unknown }

@Composable
private fun UsageLevel.fill(): Color = when (this) {
    UsageLevel.Ok -> MaterialTheme.colorScheme.primary
    UsageLevel.Warning -> AppTheme.status.attentionMark
    UsageLevel.Danger -> AppTheme.status.error
    UsageLevel.Unknown -> Color.Transparent
}

/** A non-zero reading always shows a sliver, so 1 % is not mistaken for "no reading". */
const val BAR_MIN_FRACTION = 0.015f

/** The filled part of a bar for a reading. Pure, for the unit test. */
fun barFill(fraction: Float?): Float {
    val f = fraction?.coerceIn(0f, 1f) ?: return 0f
    return if (f > 0f) f.coerceAtLeast(BAR_MIN_FRACTION) else 0f
}

/**
 * How full a limit is: a thin bar in the action colour, amber or red only when the level has a consequence. [fraction] null =
 * no reading: a dashed, empty track, so it never reads as 0 %. [elapsed] draws the tick of the time passed in the period: used
 * less than that, and it lasts. [muted] draws an old reading faded. The picture is decorative: [UsageMeter] speaks for it.
 */
@Composable
fun UsageBar(fraction: Float?, level: UsageLevel, modifier: Modifier = Modifier, muted: Boolean = false, elapsed: Float? = null, thickness: Dp = Size.UsageBar) {
    val fill by animateFloatAsState(barFill(fraction), tween(Motion.BAR_MS, easing = Motion.EmphasizedDecelerate), label = "usage")
    val colors = MaterialTheme.colorScheme
    val track = colors.onSurfaceVariant.copy(alpha = 0.16f)
    val dash = colors.outline
    val color = level.fill().let { if (muted) it.copy(alpha = 0.45f) else it }
    val tick = colors.onSurface
    val ground = AppTheme.status.card
    Canvas(modifier.fillMaxWidth().height(thickness + TICK_REACH * 2)) {
        val reach = TICK_REACH.toPx()
        val thick = size.height - reach * 2
        val round = CornerRadius(thick / 2)
        if (fraction == null) {
            val line = 1.dp.toPx()
            drawRoundRect(dash, Offset(line / 2, reach + line / 2), GeoSize(size.width - line, thick - line), round, style = Stroke(line, pathEffect = PathEffect.dashPathEffect(floatArrayOf(4.dp.toPx(), 3.dp.toPx()))))
            return@Canvas
        }
        drawRoundRect(track, Offset(0f, reach), GeoSize(size.width, thick), round)
        if (fill > 0f) drawRoundRect(color, Offset(0f, reach), GeoSize((size.width * fill).coerceAtLeast(thick), thick), round)
        val width = 2.dp.toPx()
        if (elapsed != null && size.width > width) {
            val gap = 1.dp.toPx()
            val x = (size.width * elapsed.coerceIn(0f, 1f)).coerceIn(width / 2, size.width - width / 2)
            // The ring in the ground's colour keeps the tick readable on the fill as well as on the track.
            drawRoundRect(ground, Offset(x - width / 2 - gap, 0f), GeoSize(width + gap * 2, size.height), CornerRadius(width))
            drawRoundRect(tick, Offset(x - width / 2, 0f), GeoSize(width, size.height), CornerRadius(width / 2))
        }
    }
}

/**
 * How near the next reset is: a small ring that fills like a clock and is full when the quota comes back. Always in the action
 * colour, because a reset is good news and never a warning. Decorative: the time left stands beside it.
 */
@Composable
fun ResetRing(progress: Float, modifier: Modifier = Modifier) {
    val track = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.24f)
    val color = MaterialTheme.colorScheme.primary
    Canvas(modifier.size(Size.ResetRing)) {
        val line = 2.5.dp.toPx()
        val box = GeoSize(size.width - line, size.height - line)
        val at = Offset(line / 2, line / 2)
        drawArc(track, 0f, 360f, false, at, box, style = Stroke(line))
        drawArc(color, -90f, 360f * progress.coerceIn(0f, 1f), false, at, box, style = Stroke(line, cap = StrokeCap.Round))
    }
}

/** How far the tick stands out of the bar on both sides. */
private val TICK_REACH = 3.dp

/**
 * One window of a limit ("5-hour 42 %      resets in 1 h 20 m"): its name and the number that matters in front, when it comes
 * back at the other end, the bar below. What does not fit beside the percentage goes below it (large text). [description] is
 * the spoken sentence; the visuals are cleared from semantics.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun UsageMeter(
    label: String,
    percent: String,
    fraction: Float?,
    level: UsageLevel,
    modifier: Modifier = Modifier,
    reset: String? = null,
    description: String = listOfNotNull(label, percent, reset).joinToString(", "),
    muted: Boolean = false,
    elapsed: Float? = null,
) {
    val colors = MaterialTheme.colorScheme
    Column(
        modifier.clearAndSetSemantics {
            contentDescription = description
            if (fraction != null) progressBarRangeInfo = ProgressBarRangeInfo(fraction.coerceIn(0f, 1f), 0f..1f)
        },
        verticalArrangement = Arrangement.spacedBy(Space.half),
    ) {
        FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, itemVerticalAlignment = Alignment.Bottom) {
            // The inset keeps the two apart where they just fit on one line; below it, the reset goes to the next.
            Row(Modifier.alignByBaseline().padding(end = Space.s3), horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                Text(label, Modifier.alignByBaseline(), style = MaterialTheme.typography.labelMedium, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(
                    percent, Modifier.alignByBaseline(), style = MaterialTheme.typography.titleSmall.tabular, maxLines = 1,
                    color = when { muted -> colors.onSurfaceVariant; level == UsageLevel.Danger -> AppTheme.status.error; else -> colors.onSurface },
                )
            }
            if (reset != null) Text(reset, Modifier.alignByBaseline(), style = MaterialTheme.typography.labelMedium.tabular, color = colors.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        UsageBar(fraction, level, muted = muted, elapsed = elapsed)
    }
}

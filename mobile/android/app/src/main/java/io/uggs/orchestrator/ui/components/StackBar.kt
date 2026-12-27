package io.uggs.orchestrator.ui.components

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size as GeoSize
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space

/** One part of a whole: how many, in which colour. */
@Immutable
data class Share(val count: Int, val color: Color)

/** The widths of [counts] in [width], with [gap] between the parts. A part that is there keeps [least], however small its share. Pure, for the unit test. */
fun shareWidths(counts: List<Int>, width: Float, gap: Float, least: Float): List<Float> {
    val there = counts.map { it.coerceAtLeast(0) }
    val total = there.sum()
    val parts = there.count { it > 0 }
    if (total == 0 || width <= 0f) return there.map { 0f }
    val room = (width - gap * (parts - 1)).coerceAtLeast(0f)
    val floor = minOf(least, room / parts)
    val raised = there.map { if (it == 0) 0f else (room * it / total).coerceAtLeast(floor) }
    // What the small parts gained is taken from the others by their size.
    val over = raised.sum() - room
    val spare = raised.sumOf { (it - floor).coerceAtLeast(0f).toDouble() }.toFloat()
    return if (over <= 0f || spare <= 0f) raised else raised.map { if (it > floor) it - over * (it - floor) / spare else it }
}

/** How a whole divides ("4 of 8 working"): the words beside and below it say the same, so the picture is decorative. */
@Composable
fun StackBar(shares: List<Share>, modifier: Modifier = Modifier) {
    val track = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.16f)
    Canvas(modifier.fillMaxWidth().height(Size.UsageBar)) {
        val widths = shareWidths(shares.map { it.count }, size.width, 2.dp.toPx(), size.height)
        val outline = Path().apply { addRoundRect(RoundRect(0f, 0f, size.width, size.height, CornerRadius(size.height / 2))) }
        clipPath(outline) {
            if (widths.all { it == 0f }) drawRect(track)
            var x = 0f
            widths.forEachIndexed { index, width ->
                if (width <= 0f) return@forEachIndexed
                drawRect(shares[index].color, Offset(x, 0f), GeoSize(width, size.height))
                x += width + 2.dp.toPx()
            }
        }
    }
}

/** What a part of a [StackBar] means: its colour as a dot and the words ("2 offline"). */
@Composable
fun ShareLabel(text: String, color: Color, modifier: Modifier = Modifier, ink: Color = MaterialTheme.colorScheme.onSurfaceVariant) {
    Row(modifier, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s1 + Space.half)) {
        Box(Modifier.size(6.dp).background(color, CircleShape))
        Text(text, style = MaterialTheme.typography.labelMedium, color = ink)
    }
}

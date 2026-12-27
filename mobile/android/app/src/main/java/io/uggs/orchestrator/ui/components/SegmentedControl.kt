package io.uggs.orchestrator.ui.components

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size as GeoSize
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.Motion
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space

/**
 * One choice of a [SegmentedControl]. [count] is a quiet number behind the label (unread messages in Rooms); [says] is what
 * a screen reader adds to a short label ("8 hours" for "8 h").
 */
data class Segment(val label: String, val tag: String? = null, val icon: ImageVector? = null, val count: Int? = null, val says: String? = null)

/**
 * Two to four views of the same thing, one of them on: a grey track whose raised thumb slides to the choice, as on the
 * console. [role] is Tab when it switches the content below, RadioButton when it sets a value.
 */
@Composable
fun SegmentedControl(segments: List<Segment>, selected: Int, onSelect: (Int) -> Unit, modifier: Modifier = Modifier, role: Role = Role.Tab, enabled: Boolean = true) {
    val colors = MaterialTheme.colorScheme
    val thumb = AppTheme.status.raised
    val edge = colors.outlineVariant
    val position by animateFloatAsState(selected.toFloat(), tween(Motion.SLIDE_MS, easing = Motion.EmphasizedDecelerate), label = "segment")
    Box(modifier.clip(AppShape.Control).background(colors.surfaceContainer).padding(TRACK)) {
        Row(
            Modifier.fillMaxWidth().selectableGroup().drawBehind {
                val width = size.width / segments.size
                val corner = CornerRadius(9.dp.toPx())
                val at = Offset(width * position, 0f)
                val area = GeoSize(width, size.height)
                drawRoundRect(thumb, at, area, corner)
                drawRoundRect(edge, at, area, corner, style = Stroke(1.dp.toPx()))
            },
        ) {
            segments.forEachIndexed { index, segment ->
                val on = index == selected
                Row(
                    Modifier.weight(1f).heightIn(min = Size.TouchMin - TRACK * 2).clip(AppShape.Chip)
                        .selectable(on, interactionSource = remember { MutableInteractionSource() }, indication = ripple(), enabled = enabled, role = role) { onSelect(index) }
                        .then(segment.tag?.let { Modifier.testTag(it) } ?: Modifier).semantics { segment.says?.let { stateDescription = it } }.padding(horizontal = Space.s2),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                ) {
                    val ink = if (on && enabled) colors.onSurface else colors.onSurfaceVariant
                    if (segment.icon != null) Icon(segment.icon, null, Modifier.size(Size.IconSmall), tint = ink)
                    // One line at every font scale: the label grows up to 1.3x, the track keeps its shape.
                    Text(segment.label, style = MaterialTheme.typography.labelLarge, fontSize = cappedSp(LABEL_SP), fontWeight = if (on) FontWeight.SemiBold else FontWeight.Medium, color = ink,
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (segment.count != null) Text(segment.count.toString(), style = MaterialTheme.typography.labelMedium, fontSize = cappedSp(COUNT_SP), color = colors.onSurfaceVariant, maxLines = 1)
                }
            }
        }
    }
}

private val TRACK = 3.dp
private const val LABEL_SP = 15f
private const val COUNT_SP = 13f

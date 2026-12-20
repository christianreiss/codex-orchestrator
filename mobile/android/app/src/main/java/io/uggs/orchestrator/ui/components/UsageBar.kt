package io.uggs.orchestrator.ui.components

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.isSpecified
import androidx.compose.ui.graphics.takeOrElse
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.Motion
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.tabular

/** The server's usage `level` (console thresholds 80/95). [Unknown]: no reading, no fill. */
enum class UsageLevel { Ok, Warning, Danger, Unknown }

@Composable
private fun UsageLevel.fill(accent: Color): Color = when (this) {
    UsageLevel.Ok -> accent.takeOrElse { MaterialTheme.colorScheme.primary }
    UsageLevel.Warning -> AppTheme.status.warning
    UsageLevel.Danger -> AppTheme.status.error
    UsageLevel.Unknown -> Color.Transparent
}

/**
 * An 8 dp usage bar. [fraction] null = no reading: an outlined, empty track, so it never reads as 0 %. The
 * track is `outlineVariant`, one step darker than the row, so the bar keeps its scale. [muted] draws an old
 * (stale) reading in a faded fill. The fill animates with `animateFloatAsState` (static when animations are
 * off, because Compose scales finite animations).
 */
@Composable
fun UsageBar(fraction: Float?, level: UsageLevel, modifier: Modifier = Modifier, muted: Boolean = false, accent: Color = Color.Unspecified) {
    val target = fraction?.coerceIn(0f, 1f) ?: 0f
    val animated by animateFloatAsState(target, tween(Motion.BAR_MS, easing = Motion.EmphasizedDecelerate), label = "usage")
    // The engine colour reaches 3:1 on `surfaceContainerHighest` in both themes (ContrastTest), not on `outlineVariant`.
    val track = if (accent.isSpecified) MaterialTheme.colorScheme.surfaceContainerHighest else MaterialTheme.colorScheme.outlineVariant
    val bar = modifier.fillMaxWidth().height(Size.UsageBar).clip(AppShape.Pill)
    if (fraction == null) {
        Box(bar.border(1.dp, track, AppShape.Pill))
        return
    }
    Box(bar.background(track)) {
        if (level != UsageLevel.Unknown) {
            val fill = level.fill(accent).let { if (muted) it.copy(alpha = 0.45f) else it }
            // A non-zero reading always shows a sliver, so 1 % is not mistaken for "no reading".
            Box(Modifier.fillMaxHeight().fillMaxWidth(if (target > 0f) animated.coerceAtLeast(0.015f) else 0f).clip(AppShape.Pill).background(fill))
        }
    }
}

/**
 * One labelled window ("5h · 42 % · in 1 h 20 m"): label left, percentage (titleSmall, tabular) and reset
 * right, the bar below. [resetBelow] moves the reset under the bar (large font scales), so the label is never
 * cut to "5 S…". [muted] fades an old reading. [description] is the spoken sentence; the visuals are cleared
 * from semantics.
 */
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
    resetBelow: Boolean = false,
    accent: Color = Color.Unspecified,
) {
    Column(
        modifier.clearAndSetSemantics {
            contentDescription = description
            if (fraction != null) progressBarRangeInfo = ProgressBarRangeInfo(fraction.coerceIn(0f, 1f), 0f..1f)
        },
        verticalArrangement = Arrangement.spacedBy(Space.s1),
    ) {
        val percentColor = when {
            muted -> MaterialTheme.colorScheme.onSurfaceVariant
            level == UsageLevel.Danger -> AppTheme.status.error
            else -> MaterialTheme.colorScheme.onSurface
        }
        Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
            Text(label, Modifier.weight(1f), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (reset != null && !resetBelow) Text(reset, style = MaterialTheme.typography.labelMedium.tabular, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
            Text(percent, style = MaterialTheme.typography.titleSmall.tabular, color = percentColor)
        }
        UsageBar(fraction, level, muted = muted, accent = accent)
        if (reset != null && resetBelow) Text(reset, style = MaterialTheme.typography.labelMedium.tabular, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

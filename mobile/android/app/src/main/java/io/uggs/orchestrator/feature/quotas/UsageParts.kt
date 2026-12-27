package io.uggs.orchestrator.feature.quotas

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.time.RelativeTime
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.components.glyphSize
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.tabular

/* What Overview's usage panel and the Accounts page draw alike. */

/** What the tick on a bar means, once below the bars. */
@Composable
internal fun Legend(modifier: Modifier = Modifier) {
    Row(modifier, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s1 + Space.half)) {
        Box(Modifier.size(width = 2.dp, height = glyphSize(Space.s3)).background(MaterialTheme.colorScheme.onSurface, AppShape.Pill))
        Text(stringResource(R.string.overview_legend), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/** The finest print of a page: a bar's name, what explains a figure. */
@Composable
internal fun Caption(text: String, modifier: Modifier = Modifier) {
    Text(text, modifier, style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Normal), color = MaterialTheme.colorScheme.onSurfaceVariant)
}

/** One short line that asks for somebody: its glyph and its words in the tone's colour. */
@Composable
internal fun Mark(text: String, tone: StatusTone, modifier: Modifier = Modifier) {
    val color = tone.colors().foreground
    Row(modifier.padding(top = Space.half), horizontalArrangement = Arrangement.spacedBy(Space.s1)) {
        Icon(if (tone == StatusTone.Error) AppIcons.Error else AppIcons.Attention, null, Modifier.padding(top = 1.dp).size(glyphSize(14.dp)), tint = color)
        Text(text, style = MaterialTheme.typography.labelMedium, color = color)
    }
}

/** A name, its value in ink, and what explains it. */
@Composable
internal fun Figure(label: String, value: String?, modifier: Modifier = Modifier, warns: Boolean = false, more: @Composable () -> Unit = {}) {
    Column(modifier) {
        Caption(label)
        Text(
            value ?: stringResource(R.string.overview_not_reported), style = if (value == null) MaterialTheme.typography.bodySmall else MaterialTheme.typography.titleSmall.tabular,
            color = when { value == null -> MaterialTheme.colorScheme.onSurfaceVariant; warns -> StatusTone.Attention.colors().foreground; else -> MaterialTheme.colorScheme.onSurface },
        )
        more()
    }
}

/** Two cells in equal columns, or below each other where the text is large. */
@Composable
internal fun Halves(both: Boolean, first: @Composable () -> Unit, second: @Composable () -> Unit) {
    if (both && !Layout.largeText) Row(horizontalArrangement = Arrangement.spacedBy(Space.s6)) {
        Box(Modifier.weight(1f)) { first() }
        Box(Modifier.weight(1f)) { second() }
    } else Column(verticalArrangement = Arrangement.spacedBy(Space.s3)) {
        first()
        if (both) second()
    }
}

/** An engine's quota in words: "No account has room", "Runs out before the reset". */
@Composable
internal fun quotaWordText(word: QuotaWord): String = stringResource(when (word) {
    QuotaWord.NoRoom -> R.string.overview_no_room
    QuotaWord.AtLimit -> R.string.overview_at_limit
    QuotaWord.RunsOut -> R.string.overview_runs_out
    QuotaWord.Near -> R.string.quotas_pool_near_quota
})

/** The figure behind the pace word: "all accounts full in 1 d 9 h". */
@Composable
internal fun paceDetailText(detail: PaceDetail, now: Long): String = when (detail) {
    is PaceDetail.Full -> {
        val soon = detail.at <= now + 60_000
        val time = durationText(RelativeTime.between(now, detail.at))
        when {
            detail.pooled -> if (soon) stringResource(R.string.overview_pool_full_now) else stringResource(R.string.overview_pool_full_in, time)
            else -> if (soon) stringResource(R.string.overview_full_now) else stringResource(R.string.overview_full_in, time)
        }
    }
    is PaceDetail.Unused -> stringResource(if (detail.pooled) R.string.overview_pool_unused else R.string.overview_unused, percentText(detail.points.toDouble()))
    PaceDetail.ResetsFirst -> stringResource(R.string.overview_resets_first)
}

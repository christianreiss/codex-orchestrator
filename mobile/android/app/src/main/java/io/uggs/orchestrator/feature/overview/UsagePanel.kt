package io.uggs.orchestrator.feature.overview

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.model.PaceVerdict
import io.uggs.orchestrator.core.time.RelativeTime
import io.uggs.orchestrator.domain.WindowLabel
import io.uggs.orchestrator.feature.quotas.durationText
import io.uggs.orchestrator.feature.quotas.Caption
import io.uggs.orchestrator.feature.quotas.Coverage
import io.uggs.orchestrator.feature.quotas.EngineUsage
import io.uggs.orchestrator.feature.quotas.Figure
import io.uggs.orchestrator.feature.quotas.Halves
import io.uggs.orchestrator.feature.quotas.Legend
import io.uggs.orchestrator.feature.quotas.Mark
import io.uggs.orchestrator.feature.quotas.NoUsage
import io.uggs.orchestrator.feature.quotas.PoolWindow
import io.uggs.orchestrator.feature.quotas.SignInState
import io.uggs.orchestrator.feature.quotas.coverage
import io.uggs.orchestrator.feature.quotas.paceDetailText
import io.uggs.orchestrator.feature.quotas.quotaWordText
import io.uggs.orchestrator.feature.quotas.ageText
import io.uggs.orchestrator.feature.quotas.engineName
import io.uggs.orchestrator.feature.quotas.paceLabel
import io.uggs.orchestrator.feature.quotas.percentText
import io.uggs.orchestrator.feature.quotas.windowLabelText
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.EngineLogo
import io.uggs.orchestrator.ui.components.InlineError
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.Panel
import io.uggs.orchestrator.ui.components.RowDivider
import io.uggs.orchestrator.ui.components.SkeletonRow
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.UsageBar
import io.uggs.orchestrator.ui.components.UsageLevel
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.tabular

/*
 * Usage per engine, as on the console: two bars, when quota comes back, whether it lasts. Bars keep the action colour; only
 * a limit that is reached before the reset turns them amber.
 */

@Composable
internal fun UsagePanel(part: Part<List<EngineUsage>>, now: Long, onEngine: (String) -> Unit, onRetry: () -> Unit, modifier: Modifier = Modifier) {
    when (part) {
        Part.Hidden -> Unit
        Part.Loading -> Panel(modifier.testTag("usage-loading")) { repeat(2) { if (it > 0) RowDivider(); SkeletonRow(Modifier.padding(horizontal = Space.s4)) } }
        is Part.Failed -> InlineError(stringResource(R.string.overview_usage_failed), modifier.testTag("usage-failed"), onRetry = onRetry)
        is Part.Ready -> Column(modifier, verticalArrangement = Arrangement.spacedBy(Space.s2)) {
            if (part.stale) InlineError(stringResource(R.string.overview_usage_failed), Modifier.testTag("usage-stale"), onRetry = onRetry)
            if (part.value.isEmpty()) Text(stringResource(R.string.overview_no_accounts), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            else {
                Panel(Modifier.testTag("usage")) {
                    BoxWithConstraints {
                        val shape = when {
                            Layout.largeText || maxWidth < LINE_WIDTH -> RowShape.Stack
                            maxWidth < TABLE_WIDTH -> RowShape.Line
                            else -> RowShape.Table
                        }
                        Column {
                            part.value.forEachIndexed { index, usage ->
                                if (index > 0) RowDivider()
                                EngineRow(usage, now, shape, Modifier.testTag("usage-engine:${usage.engine}")) { onEngine(usage.engine) }
                            }
                        }
                    }
                }
                if (part.value.any { it.short?.elapsed != null || it.long?.elapsed != null }) Legend(Modifier.padding(start = Space.s4))
            }
        }
    }
}

/** How an engine stands on the panel: its parts below each other, its four figures on one line below its name, or all of it on one line. */
private enum class RowShape { Stack, Line, Table }

private val LINE_WIDTH = 520.dp
private val TABLE_WIDTH = 760.dp

@Composable
private fun EngineRow(usage: EngineUsage, now: Long, shape: RowShape, modifier: Modifier, onClick: () -> Unit) {
    val frame = modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onClick).padding(horizontal = Space.s4, vertical = 14.dp)
    when (shape) {
        RowShape.Table -> Row(frame, horizontalArrangement = Arrangement.spacedBy(Space.s6)) {
            EngineHead(usage, Modifier.width(150.dp))
            Windows(usage, now, Modifier.weight(2.4f))
            Facts(usage, now, Modifier.weight(2f))
        }
        RowShape.Line -> Column(frame, verticalArrangement = Arrangement.spacedBy(Space.s3)) {
            EngineHead(usage, Modifier.fillMaxWidth())
            Row(horizontalArrangement = Arrangement.spacedBy(Space.s4)) {
                Windows(usage, now, Modifier.weight(1f))
                Facts(usage, now, Modifier.weight(1f))
            }
        }
        RowShape.Stack -> Column(frame, verticalArrangement = Arrangement.spacedBy(Space.s3)) {
            EngineHead(usage, Modifier.fillMaxWidth())
            Windows(usage, now, Modifier.fillMaxWidth())
            Facts(usage, now, Modifier.fillMaxWidth())
        }
    }
}

@Composable
private fun EngineHead(usage: EngineUsage, modifier: Modifier) {
    Row(modifier, horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
        EngineLogo(Engine.of(usage.engine), size = Size.EngineLogoRow)
        Column {
            Text(engineName(usage.engine), style = MaterialTheme.typography.titleSmall)
            Caption(
                if (usage.accounts == 0) stringResource(R.string.overview_no_accounts)
                else pluralStringResource(R.plurals.overview_accounts, usage.accounts, usage.accounts) + " · " + pluralStringResource(R.plurals.quotas_sessions_count, usage.sessions, usage.sessions),
            )
            when (val problem = usage.signIn) {
                is SignInState.Attention -> Mark(pluralStringResource(R.plurals.quotas_pool_logins_attention, problem.count, problem.count), StatusTone.Error)
                is SignInState.Unchecked -> Mark(pluralStringResource(R.plurals.quotas_pool_logins_unchecked, problem.count, problem.count), StatusTone.Attention)
                SignInState.NoUsable -> Mark(stringResource(R.string.quotas_pool_no_usable), StatusTone.Attention)
                null -> Unit
            }
        }
    }
}

/** Both windows side by side; an engine with one of them gives it the whole width. */
@Composable
private fun Windows(usage: EngineUsage, now: Long, modifier: Modifier) {
    val windows = listOfNotNull(usage.short, usage.long)
    Column(modifier, verticalArrangement = Arrangement.spacedBy(Space.s1)) {
        if (windows.isEmpty()) {
            if (usage.accounts > 0) Text(
                when (usage.noUsage) {
                    NoUsage.NoUsableAccount -> stringResource(R.string.quotas_pool_no_usable)
                    NoUsage.NotReported -> stringResource(R.string.overview_none_unsupported)
                    NoUsage.SinceReset -> stringResource(R.string.overview_none_since_reset)
                    else -> stringResource(R.string.overview_none_yet)
                }, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            return@Column
        }
        Halves(windows.size > 1, first = { WindowCell(windows[0], usage, last = windows.size == 1) }, second = { WindowCell(windows[1], usage, last = true) })
    }
}

@Composable
private fun WindowCell(window: PoolWindow, usage: EngineUsage, last: Boolean) {
    Column {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
            // An estimated window keeps the short name of the others; that it is an estimate stands below its bar.
            val estimated = (window.label as? WindowLabel.Emulated)?.hours
            Caption(windowLabelText(if (estimated != null) WindowLabel.Hours(estimated) else window.label), Modifier.weight(1f).alignByBaseline())
            Text(percentText(window.percent), Modifier.alignByBaseline(), style = MaterialTheme.typography.titleSmall.tabular)
        }
        UsageBar((window.percent / 100).toFloat(), if (usage.word?.warns == true) UsageLevel.Warning else UsageLevel.Ok, Modifier.padding(bottom = Space.half), elapsed = window.elapsed, muted = usage.stale != null)
        if ((window.label as? WindowLabel.Emulated)?.hours != null) Caption(stringResource(R.string.overview_estimated))
        when (val read = coverage(window)) {
            is Coverage.Average -> {
                Caption(if (read.reporting == read.of) stringResource(R.string.overview_average, read.of) else stringResource(R.string.overview_average_partly, read.reporting, read.of))
                read.highest?.let { (name, percent) -> Caption(stringResource(R.string.overview_highest, percentText(percent.toDouble()), name)) }
            }
            is Coverage.OneRead -> Caption(stringResource(R.string.overview_one_read, read.of))
            null -> Unit
        }
        if (last) {
            if (usage.extra.isNotEmpty()) Caption(usage.extra.map { stringResource(R.string.overview_window, windowLabelText(it.label), percentText(it.percent)) }.joinToString(" · "))
            usage.word?.let { word ->
                val text = quotaWordText(word)
                if (word.warns) Mark(text, StatusTone.Attention) else Caption(text)
            }
            usage.stale?.let { Caption(stringResource(R.string.overview_stale, ageText(it))) }
        }
    }
}

/** When quota comes back, and whether it lasts until then. */
@Composable
private fun Facts(usage: EngineUsage, now: Long, modifier: Modifier) {
    if (usage.reset == null && usage.pace == null) return
    Box(modifier) {
        Halves(
            both = true,
            first = {
                Figure(stringResource(R.string.overview_next_reset), usage.reset?.let { stringResource(R.string.quotas_reset_in, durationText(RelativeTime.between(now, it.at))) }) {
                    usage.reset?.let { reset ->
                        if (reset.short) Caption(stringResource(R.string.overview_short_window))
                        reset.account?.let { Caption(stringResource(R.string.overview_only, it)) }
                    }
                }
            },
            second = {
                val pace = usage.pace
                val hot = pace?.verdict == PaceVerdict.TooHot
                Figure(stringResource(R.string.overview_pace), pace?.takeIf { it.verdict != PaceVerdict.NoData && it.verdict != PaceVerdict.Unknown }?.let { stringResource(paceLabel(it.verdict)) }, warns = hot) {
                    pace?.detail?.let { Caption(paceDetailText(it, now)) }
                    pace?.action?.let { Caption(it) }
                }
            },
        )
    }
}

package io.uggs.orchestrator.feature.quotas

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.model.Account
import io.uggs.orchestrator.core.model.EngineAccounts
import io.uggs.orchestrator.core.model.PaceVerdict
import io.uggs.orchestrator.core.model.PoolCode
import io.uggs.orchestrator.ui.components.defaultIcon
import io.uggs.orchestrator.domain.PoolLine
import io.uggs.orchestrator.domain.WindowLabel
import io.uggs.orchestrator.domain.engineHasRoom
import io.uggs.orchestrator.domain.paceTone
import io.uggs.orchestrator.domain.poolLine
import io.uggs.orchestrator.domain.poolTone
import io.uggs.orchestrator.domain.roomNow
import io.uggs.orchestrator.domain.windowLabel
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.EngineLogo
import io.uggs.orchestrator.ui.components.RING_MAX_FONT_SCALE
import io.uggs.orchestrator.ui.components.RingArc
import io.uggs.orchestrator.ui.components.StatusChip
import io.uggs.orchestrator.ui.components.StatusWord
import io.uggs.orchestrator.ui.components.UsageLevel
import io.uggs.orchestrator.ui.components.UsageRing
import io.uggs.orchestrator.ui.components.color
import io.uggs.orchestrator.ui.components.glyphSize
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.Palette
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.tabular

/** The engine's product name ("Kimi Code"); an engine this app does not know keeps the server's id. */
fun engineName(engine: String): String = Engine.of(engine).label.ifEmpty { engine }

/** One engine: header with pool badge, pace chip and the pool line, then its accounts in server order. */
@Composable
fun EngineBlock(engine: EngineAccounts, now: Long, onAccount: (Account) -> Unit, modifier: Modifier = Modifier) {
    Surface(modifier.fillMaxWidth().testTag("engine:${engine.engine}"), shape = AppShape.Card, color = MaterialTheme.colorScheme.surfaceContainerLow) {
        // A full account whose engine still has another with room is the pool working: its bar stays calm.
        val calm = engineHasRoom(engine)
        val accent = Engine.of(engine.engine).color()
        Column {
            EngineHeader(engine, accent)
            engine.accounts.forEach { account ->
                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                AccountQuotaRow(account, now, onClick = { onAccount(account) }, calm = calm, accent = accent)
            }
        }
    }
}

/**
 * The header: the engine's tint, the pool ring when the engine has several accounts and a pool reading (the average
 * of the pool line's window, in the calm engine colour: a full pool is the pool working, never a status), then the
 * name, pool chip, pace and the pool line. Large text drops the ring.
 */
@Composable
private fun EngineHeader(engine: EngineAccounts, accent: Color) {
    val line = poolLine(engine, stringResource(R.string.quotas_account_unnamed))
    val percent = line?.percent?.takeIf { engine.accounts.size > 1 && LocalDensity.current.fontScale <= RING_MAX_FONT_SCALE }
    // The same tint as the engine's avatar: the logo's contrast on it is part of ContrastTest.
    val tint = Modifier.fillMaxWidth().background(accent.copy(alpha = Palette.ENGINE_TINT_ALPHA)).padding(start = Space.s4, end = Space.s4, top = Space.s4, bottom = Space.s3)
    if (percent == null) {
        EngineHeaderText(engine, tint)
        return
    }
    Row(tint, horizontalArrangement = Arrangement.spacedBy(Space.s4), verticalAlignment = Alignment.CenterVertically) {
        UsageRing(RingArc((percent / 100).toFloat(), UsageLevel.Ok), accent, glyphSize(Size.RingPool), Modifier.testTag("pool-ring:${engine.engine}")) {
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Text(percentText(percent), style = MaterialTheme.typography.titleMedium.tabular, maxLines = 1, softWrap = false)
                Text(stringResource(R.string.quotas_pool_ring_label), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, softWrap = false)
            }
        }
        EngineHeaderText(engine, Modifier.weight(1f))
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun EngineHeaderText(engine: EngineAccounts, modifier: Modifier) {
    val kind = Engine.of(engine.engine)
    Column(modifier, verticalArrangement = Arrangement.spacedBy(Space.s2)) {
        FlowRow(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(Space.s2),
            verticalArrangement = Arrangement.spacedBy(Space.s2),
            itemVerticalAlignment = Alignment.CenterVertically,
        ) {
            // The name keeps its full width: when name and pool chip do not fit on one line, the chip wraps below
            // (font scale 2.0 on a phone) instead of the name being cut to "Kimi C…".
            val name = engineName(engine.engine)
            val nameStyle = MaterialTheme.typography.titleMedium
            val measurer = rememberTextMeasurer()
            val nameWidth = with(LocalDensity.current) { measurer.measure(name, nameStyle, maxLines = 1).size.width.toDp() }
            Row(Modifier.weight(1f).widthIn(min = Size.Icon + Space.s2 + nameWidth + 1.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                EngineLogo(kind, size = Size.Icon, tint = kind.color())
                Text(name, Modifier.semantics { heading() }, style = nameStyle, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            val pool = engine.pool
            // A pool that is fine says nothing: the sign-in is "Sign-in OK" in plain text on each account row, and a
            // green mark per engine under "Nothing needs you" would claim success nobody asked for (operator rule C1).
            if (pool != null && pool.code != PoolCode.Ok) {
                StatusChip(poolText(pool.code, pool.count), poolTone(pool.code).status(), Modifier.testTag("pool:${engine.engine}"), maxLines = CHIP_MAX_LINES)
            }
        }
        val pace = engine.pace
        val room = roomNow(engine)
        if (pace != null) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s1), itemVerticalAlignment = Alignment.CenterVertically) {
                val word = stringResource(paceLabel(pace.verdict))
                // The pace is a forecast that the next reset settles: plain words, never a warning chip (operator rule C1).
                // Only Too hot (D-17) takes the warning tone and its `!` glyph; Tight and the rest are plain words.
                val paceStatus = paceTone(pace.verdict).status()
                StatusWord(stringResource(R.string.quotas_pace_a11y, word), paceStatus, Modifier.testTag("pace:${engine.engine}"),
                    icon = if (pace.verdict == PaceVerdict.TooHot) paceStatus.defaultIcon() else AppIcons.Quotas, maxLines = CHIP_MAX_LINES)
                if (room != null) Text(
                    stringResource(R.string.quotas_room_now, room.first, room.second), Modifier.testTag("room-now:${engine.engine}"),
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            // Too hot carries the server's action (D-17); Tight and the rest say nothing more.
            if (pace.verdict == PaceVerdict.TooHot) pace.action?.takeIf { it.isNotBlank() }?.let { action ->
                Text(action, Modifier.testTag("pace-action:${engine.engine}"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurface)
            }
        }
        poolLine(engine, stringResource(R.string.quotas_account_unnamed))?.let { line -> poolLineText(line, engine) }?.takeIf { it.isNotBlank() }?.let { text ->
            Text(text, Modifier.testTag("pool-line:${engine.engine}"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

/** "Weekly 60% avg · least used alpha 15% · 2 of 3 usable" (console `poolUsageText` plus the usable count). */
@Composable
private fun poolLineText(line: PoolLine, engine: EngineAccounts): String {
    val code = engine.pool?.code
    val parts = mutableListOf<String>()
    val percent = line.percent
    val average = when {
        line.window == "weekly" && percent != null -> stringResource(R.string.quotas_line_weekly, percentText(percent))
        // The short window is named by its own label ("5 h", "Emulated 8 h"), never a fixed "5-hour".
        line.window == "short" && percent != null -> {
            val short = engine.accounts.firstNotNullOfOrNull { account -> account.windows.firstOrNull { it.slot == "short" } }
            val label = short?.let { windowLabelText(windowLabel(it)) } ?: windowLabelText(WindowLabel.Hours(5))
            stringResource(R.string.quotas_line_short, label, percentText(percent))
        }
        line.window == null && line.of > 0 -> stringResource(R.string.quotas_line_none)
        else -> null
    }
    if (average != null) parts += if (line.reporting in 1 until line.of) stringResource(R.string.quotas_line_partial, average, line.reporting, line.of) else average
    if (line.leastUsedName != null) parts += stringResource(R.string.quotas_line_least_used, line.leastUsedName, line.leastUsedPercent?.let { percentText(it) } ?: stringResource(R.string.quotas_no_reading))
    if (line.unreadSinceReset.isNotEmpty()) parts += stringResource(R.string.quotas_line_unread_reset, line.unreadSinceReset.joinToString(", "))
    if (line.neverRead.isNotEmpty()) parts += stringResource(R.string.quotas_line_never_read, line.neverRead.joinToString(", "))
    // "N of M usable" says nothing new when every account is usable and the pool is fine.
    if (line.accounts > 1 && (line.usable < line.accounts || code != PoolCode.Ok)) parts += stringResource(R.string.quotas_line_usable, line.usable, line.accounts)
    return parts.joinToString(" · ")
}

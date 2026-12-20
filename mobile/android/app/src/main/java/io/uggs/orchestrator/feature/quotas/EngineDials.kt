package io.uggs.orchestrator.feature.quotas

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.model.AccountsSnapshot
import io.uggs.orchestrator.core.model.EngineAccounts
import io.uggs.orchestrator.domain.enginePercent
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.EngineLogo
import io.uggs.orchestrator.ui.components.RING_MAX_FONT_SCALE
import io.uggs.orchestrator.ui.components.RingArc
import io.uggs.orchestrator.ui.components.UsageLevel
import io.uggs.orchestrator.ui.components.UsageRing
import io.uggs.orchestrator.ui.components.color
import io.uggs.orchestrator.ui.components.glyphSize
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.tabular

/** The dials need at least two engines to say more than the one engine block below them, and text small enough for the rings. */
fun showEngineDials(snapshot: AccountsSnapshot, fontScale: Float): Boolean = snapshot.engines.size >= 2 && fontScale <= RING_MAX_FONT_SCALE

/**
 * One small ring per engine: the engine's logo inside, how full it is under it. A glance across the fleet; a tap
 * scrolls to the engine's block. Always the calm engine colour: what needs the operator is the strip above.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun EngineDialRow(snapshot: AccountsSnapshot, now: Long, onEngine: (String) -> Unit, modifier: Modifier = Modifier) {
    Surface(modifier.fillMaxWidth().testTag("quotas-dials"), shape = AppShape.Card, color = MaterialTheme.colorScheme.surfaceContainerLow) {
        FlowRow(
            Modifier.fillMaxWidth().padding(vertical = Space.s2, horizontal = Space.s2),
            horizontalArrangement = Arrangement.spacedBy(Space.s6, Alignment.CenterHorizontally), verticalArrangement = Arrangement.spacedBy(Space.s1),
        ) {
            snapshot.engines.forEach { EngineDial(it, now) { onEngine(it.engine) } }
        }
    }
}

@Composable
private fun EngineDial(engine: EngineAccounts, now: Long, onClick: () -> Unit) {
    val kind = Engine.of(engine.engine)
    val percent = enginePercent(engine, now)
    val percentText = percent?.let { percentText(it) } ?: stringResource(R.string.quotas_no_reading)
    val spoken = stringResource(R.string.quotas_dial_a11y, engineName(engine.engine), percent?.let { percentText(it) } ?: stringResource(R.string.quotas_no_reading_a11y))
    val show = stringResource(R.string.quotas_summary_show)
    Column(
        Modifier.widthIn(min = Size.TouchMin + Space.s4).heightIn(min = Size.TouchMin).testTag("dial:${engine.engine}")
            .clickable(onClickLabel = show, role = Role.Button, onClick = onClick)
            .padding(vertical = Space.s1)
            .semantics { contentDescription = spoken },
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(Space.half),
    ) {
        UsageRing(RingArc(percent?.let { (it / 100).toFloat() }, UsageLevel.Ok), kind.color(), glyphSize(Size.RingMini)) {
            EngineLogo(kind, size = Size.IconInline, tint = kind.color(), glyph = false)
        }
        Text(percentText, Modifier.clearAndSetSemantics {}, style = MaterialTheme.typography.labelMedium.tabular, maxLines = 1)
    }
}

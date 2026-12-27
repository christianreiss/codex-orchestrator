package io.uggs.orchestrator.feature.inbox

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.domain.AgentState
import io.uggs.orchestrator.domain.compactSummary
import io.uggs.orchestrator.domain.workingSince
import io.uggs.orchestrator.ui.components.DotState
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.EngineLogo
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.StatusDot
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space

/**
 * An agent in a panel of another page (who works on Overview, who is on a host): its engine, its name, what it said last,
 * and at the right how it is: since when it works, "Needs you", or one muted word. The row opens its chat; [trailing] is
 * what else can be done here, [below] what came of it. At large text the state stands under the name.
 */
@Composable
internal fun AgentPanelRow(
    agent: AgentSession,
    state: AgentState,
    needsYou: Boolean,
    now: Long,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    host: String? = null,
    trailing: (@Composable () -> Unit)? = null,
    below: (@Composable () -> Unit)? = null,
) {
    val engine = Engine.of(agent.engine)
    val line = compactSummary(agent.preview?.summary, 160) ?: agent.taskTitle?.takeIf { it.isNotBlank() }
    val large = Layout.largeText
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Column(Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onClick).then(modifier)) {
        Row(
            Modifier.heightIn(min = 56.dp).padding(start = Space.s4, end = if (trailing == null) Space.s4 else Space.s1, top = Space.s2 + Space.half, bottom = Space.s2 + Space.half),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3),
        ) {
            EngineLogo(engine, size = Size.EngineLogoSmall, contentDescription = engine.label.ifBlank { null })
            Column(Modifier.weight(1f)) {
                Row(horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                    Text(agentNameText(agent), Modifier.weight(1f, fill = false).alignByBaseline(), style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (host != null) Text(host, Modifier.alignByBaseline(), style = MaterialTheme.typography.bodySmall, color = muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                if (line != null) Text(line, style = MaterialTheme.typography.bodySmall, color = muted, maxLines = if (large) 2 else 1, overflow = TextOverflow.Ellipsis)
                if (large) AgentPanelState(agent, state, needsYou, now)
            }
            if (!large) AgentPanelState(agent, state, needsYou, now)
            trailing?.invoke()
        }
        below?.invoke()
    }
}

@Composable
private fun AgentPanelState(agent: AgentSession, state: AgentState, needsYou: Boolean, now: Long) {
    val plain = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Normal)
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    when {
        needsYou -> Text(stringResource(R.string.inbox_section_needs_you), style = MaterialTheme.typography.labelMedium, color = StatusTone.Attention.colors().foreground, maxLines = 1)
        state == AgentState.Working -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
            workingSince(agent)?.let { Text(durationText(now - it), style = plain, color = muted, maxLines = 1) }
            StatusDot(DotState.Working)
        }
        else -> Text(
            stringResource(when (state) { AgentState.Busy -> R.string.inbox_word_busy; AgentState.Sleeping -> R.string.inbox_word_sleeping; else -> R.string.inbox_state_ready }),
            style = plain, color = muted, maxLines = 1,
        )
    }
}

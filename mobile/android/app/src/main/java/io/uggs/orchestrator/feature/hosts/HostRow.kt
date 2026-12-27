package io.uggs.orchestrator.feature.hosts

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.model.HostStatusCode
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.EngineLogo
import io.uggs.orchestrator.ui.components.HostName
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.SecondaryButton
import io.uggs.orchestrator.ui.components.StatusDot
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space

/**
 * One host, as on the console: whether it is there as a dot, its full name, the marks of its engines, and one line of how
 * it is: open access, what is wrong, when it was last there. The normal case says nothing else. A host that needs you says
 * so in amber and brings its button; the whole row opens its page. [grouped]: the band above says Online or Offline.
 */
@Composable
fun HostRow(row: HostRowModel, now: Long, grouped: Boolean, selected: Boolean, onOpen: () -> Unit, onReview: ((Long) -> Unit)?, modifier: Modifier = Modifier) {
    val word = hostWord(row)
    val facts = hostFacts(row, now, word.takeIf { !grouped })
    val open = row.access?.let { it.open && it.until != null } == true
    Row(
        modifier.fillMaxWidth().padding(horizontal = Space.s1, vertical = Space.half).clip(AppShape.Control).background(if (selected) MaterialTheme.colorScheme.secondaryContainer else Color.Transparent)
            .clickable(role = Role.Button, onClick = onOpen).testTag("host:${row.id}")
            .semantics { stateDescription = word; if (selected) this.selected = true }
            .heightIn(min = Size.RowMin).padding(horizontal = Layout.gutter - Space.s1, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        LineBox(MaterialTheme.typography.bodyMedium) { StatusDot(hostDot(row)) }
        Column(Modifier.weight(1f).align(Alignment.CenterVertically), verticalArrangement = Arrangement.spacedBy(Space.half)) {
            Row(horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
                HostName(row.name, Modifier.weight(1f))
                if (row.engines.isNotEmpty()) LineBox(MaterialTheme.typography.bodyMedium) { EngineMarks(row.engines) }
            }
            if (facts.isNotEmpty()) Text(
                facts, if (open) Modifier.testTag("access-open:${row.id}") else Modifier,
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            if (row.requestId != null && onReview != null) SecondaryButton({ onReview(row.requestId) }, Modifier.padding(top = Space.s2).testTag("access-requested:${row.id}")) {
                Text(stringResource(R.string.hosts_review))
            }
        }
    }
}

/** What stands beside the first line of a text of [style], centred on that line however tall it is. */
@Composable
internal fun LineBox(style: TextStyle, modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    val line = with(LocalDensity.current) { style.lineHeight.toDp() }
    Box(modifier.height(line), contentAlignment = Alignment.Center) { content() }
}

/** The engines a host has, as their marks; TalkBack reads their names. */
@Composable
private fun EngineMarks(engines: List<String>) {
    val other = stringResource(R.string.hosts_engine_other)
    val known = engines.map(Engine::of)
    Row(
        Modifier.clearAndSetSemantics { contentDescription = known.joinToString { it.label.ifEmpty { other } } },
        horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically,
    ) { known.forEach { EngineLogo(it, size = Size.EngineLogoSmall) } }
}

/** The line under a host's name. What a person has to act on is amber, what is broken red, everything else muted. */
@Composable
private fun hostFacts(row: HostRowModel, now: Long, word: String?): AnnotatedString {
    val amber = SpanStyle(color = StatusTone.Attention.colors().foreground, fontWeight = FontWeight.Medium)
    val red = SpanStyle(color = StatusTone.Error.colors().foreground, fontWeight = FontWeight.Medium)
    val parts = listOfNotNull(
        when {
            row.notInstalled -> stringResource(R.string.hosts_status_not_installed) to amber
            word != null -> word to null
            else -> null
        },
        if (row.requestId != null) stringResource(R.string.hosts_request_waiting) to amber else null,
        if (row.notInstalled) stringResource(R.string.hosts_install_next) to null else null,
        row.access?.takeIf { it.open && it.until != null && row.requestId == null }?.let { stringResource(R.string.hosts_access_until, clockTime(it.until!!)) to null },
        if (row.status == HostStatusCode.Problem) (row.reason?.let { hostReasonText(it) } ?: stringResource(R.string.hosts_status_problem)) to red else null,
        if (row.status == HostStatusCode.SettingUp) stringResource(R.string.hosts_status_setting_up) to null else null,
        when {
            row.lastSeenAt != null -> agoText(now, row.lastSeenAt) to null
            row.offline -> stringResource(R.string.hosts_never_seen) to null
            else -> null
        },
    )
    return buildAnnotatedString {
        parts.forEachIndexed { index, (text, ink) ->
            if (index > 0) append(" · ")
            if (ink == null) append(text) else withStyle(ink) { append(text) }
        }
    }
}

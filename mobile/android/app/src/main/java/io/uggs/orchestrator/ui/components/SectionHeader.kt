package io.uggs.orchestrator.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.sectionHeader
import io.uggs.orchestrator.ui.theme.tabular

/**
 * A list section header ("Needs you 3"): labelMedium with +0.5 tracking, sentence case, and an opaque page
 * background so it works as a sticky header. [tone] colours the title (Needs you uses Attention).
 */
@Composable
fun SectionHeader(title: String, modifier: Modifier = Modifier, count: Int? = null, tone: StatusTone = StatusTone.Neutral, countLabel: String? = null, action: (@Composable () -> Unit)? = null) {
    val color = if (tone == StatusTone.Neutral) MaterialTheme.colorScheme.onSurfaceVariant else tone.colors().foreground
    Surface(modifier.fillMaxWidth().semantics { heading() }, color = MaterialTheme.colorScheme.surface) {
        Row(
            Modifier.heightIn(min = 36.dp).padding(start = Space.s4, end = Space.s2, top = Space.s3, bottom = Space.s1),
            horizontalArrangement = Arrangement.spacedBy(Space.s2),
        ) {
            // Title, count and a trailing word share the first baseline, so a status word with its glyph never sits
            // off the title's line (the "Nothing needs you" beside the first section of Chats).
            Text(title, Modifier.weight(1f, fill = false).alignByBaseline(), style = MaterialTheme.typography.sectionHeader, color = color)
            if (count != null || countLabel != null) Text(countLabel ?: count.toString(), Modifier.alignByBaseline(), style = MaterialTheme.typography.sectionHeader.tabular, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (action != null) { Row(Modifier.weight(1f).alignByBaseline(), horizontalArrangement = Arrangement.End) { action() } }
        }
    }
}

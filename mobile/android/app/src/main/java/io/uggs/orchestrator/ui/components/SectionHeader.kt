package io.uggs.orchestrator.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.sectionHeader
import io.uggs.orchestrator.ui.theme.tabular

/**
 * The head of a group of rows ("Needs you 3"): quiet, sentence case, on an opaque page background so it also works as a
 * sticky header. [tone] colours the title (Needs you uses Attention).
 */
@Composable
fun SectionHeader(title: String, modifier: Modifier = Modifier, count: Int? = null, tone: StatusTone = StatusTone.Neutral, countLabel: String? = null) {
    val color = if (tone == StatusTone.Neutral) MaterialTheme.colorScheme.onSurfaceVariant else tone.colors().foreground
    Surface(modifier.fillMaxWidth().semantics { heading() }, color = MaterialTheme.colorScheme.surface) {
        Row(
            Modifier.heightIn(min = 36.dp).padding(start = Layout.gutter, end = Layout.gutter, top = Space.s4, bottom = Space.s1),
            horizontalArrangement = Arrangement.spacedBy(Space.s2),
        ) {
            Text(title, Modifier.weight(1f, fill = false).alignByBaseline(), style = MaterialTheme.typography.sectionHeader, color = color)
            if (count != null || countLabel != null) Text(countLabel ?: count.toString(), Modifier.alignByBaseline(), style = MaterialTheme.typography.sectionHeader.tabular, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

/**
 * The band above a group of a table ("Offline 2"), as on the console: it spans the rows, and its words stand where the rows
 * begin. [SectionHeader] heads the parts of a list instead.
 */
@Composable
fun GroupBand(title: String, count: Int, modifier: Modifier = Modifier) {
    Box(
        modifier.fillMaxWidth().padding(horizontal = Space.s1).clip(AppShape.Chip).background(MaterialTheme.colorScheme.surfaceContainer).heightIn(min = 34.dp)
            .padding(horizontal = Layout.gutter - Space.s1, vertical = Space.s1).semantics(mergeDescendants = true) { heading() },
        contentAlignment = Alignment.CenterStart,
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
            Text(title, Modifier.alignByBaseline(), style = MaterialTheme.typography.sectionHeader, color = MaterialTheme.colorScheme.onSurface)
            Text(count.toString(), Modifier.alignByBaseline(), style = MaterialTheme.typography.sectionHeader.copy(fontWeight = FontWeight.Normal).tabular, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

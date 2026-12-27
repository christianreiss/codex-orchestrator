package io.uggs.orchestrator.ui.components

import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.collapse
import androidx.compose.ui.semantics.expand
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space

/** What is rarely needed waits behind one quiet line. [summary] says what is set in there while it is closed. */
@Composable
fun Disclosure(label: String, open: Boolean, onToggle: () -> Unit, modifier: Modifier = Modifier, summary: String? = null) {
    QuietButton(onToggle, modifier.semantics { if (open) collapse { onToggle(); true } else expand { onToggle(); true } }, muted = true, flush = true) {
        Icon(if (open) AppIcons.ArrowDown else AppIcons.Chevron, null, Modifier.padding(end = Space.s1).size(Size.IconInline))
        Text(label, maxLines = 1)
        if (summary != null && !open) Text(summary, Modifier.weight(1f, fill = false).padding(start = Space.s2), style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

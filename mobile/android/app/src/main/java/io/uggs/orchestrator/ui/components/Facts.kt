package io.uggs.orchestrator.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.ui.theme.Space

/** What something is, as the console lists it: one [Fact] per line, a hairline over each and one below the last. */
@Composable
fun FactList(modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) {
    Column(modifier.fillMaxWidth()) {
        content()
        RowDivider()
    }
}

/** One fact: its name at the left in muted ink, its [value] at the right. At large text the value stands under its name. */
@Composable
fun Fact(label: String, modifier: Modifier = Modifier, value: @Composable ColumnScope.() -> Unit) {
    val name = @Composable { place: Modifier -> Text(label, place, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant) }
    Column(modifier.fillMaxWidth().semantics(mergeDescendants = true) {}) {
        RowDivider()
        if (Layout.largeText) Column(Modifier.padding(vertical = Space.s3), verticalArrangement = Arrangement.spacedBy(Space.s1)) {
            name(Modifier)
            value()
        } else Row(Modifier.padding(vertical = 10.dp), horizontalArrangement = Arrangement.spacedBy(Space.s4)) {
            name(Modifier.weight(2f))
            Column(Modifier.weight(3f), verticalArrangement = Arrangement.spacedBy(Space.half), content = value)
        }
    }
}

/** The value of a [Fact]. */
@Composable
fun FactValue(text: String, modifier: Modifier = Modifier) = Text(text, modifier, style = MaterialTheme.typography.bodyMedium)

/** What explains the value of a [Fact]. */
@Composable
fun FactNote(text: String, modifier: Modifier = Modifier) =
    Text(text, modifier, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)

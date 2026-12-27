package io.uggs.orchestrator.ui.components

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.text
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import io.uggs.orchestrator.ui.theme.monospace

/**
 * A machine by its full name, in the console's monospace. A name too long for its line breaks after a dot, never inside a
 * word; TalkBack and the tests get the name as it is written.
 */
@Composable
fun HostName(name: String, modifier: Modifier = Modifier, style: TextStyle = MaterialTheme.typography.bodyMedium, color: Color = Color.Unspecified, maxLines: Int = 3) {
    Text(
        name.replace(".", ".\u200B"), modifier.clearAndSetSemantics { text = AnnotatedString(name) },
        style = style.monospace.copy(fontWeight = FontWeight.Medium), color = color, maxLines = maxLines, overflow = TextOverflow.Ellipsis,
    )
}

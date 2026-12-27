package io.uggs.orchestrator.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space

/**
 * What stands in the way on a page: what it is, one sentence about it ([text]) and the buttons that settle it ([actions]).
 * Only for something a person has to act on; what settles by itself is a muted line, never a coloured box.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun Notice(title: String, tone: StatusTone, modifier: Modifier = Modifier, text: String? = null, actions: (@Composable () -> Unit)? = null) {
    val colors = tone.colors()
    Surface(modifier.fillMaxWidth(), shape = AppShape.Panel, color = colors.container, contentColor = colors.onContainer) {
        Row(Modifier.padding(horizontal = Space.s4, vertical = Space.s3 + Space.half), horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
            tone.defaultIcon()?.let { Icon(it, null, Modifier.padding(top = Space.half / 2).size(glyphSize(Size.IconSmall)), tint = colors.foreground) }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(Space.s1)) {
                Text(title, style = MaterialTheme.typography.titleSmall)
                if (text != null) Text(text, Modifier.testTag("notice-text"), style = MaterialTheme.typography.bodyMedium)
                if (actions != null) FlowRow(
                    Modifier.padding(top = Space.s2), horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s2),
                ) { actions() }
            }
        }
    }
}

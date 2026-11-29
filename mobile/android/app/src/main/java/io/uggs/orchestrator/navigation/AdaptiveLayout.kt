package io.uggs.orchestrator.navigation

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.width
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.Dp
import io.uggs.orchestrator.ui.theme.MaxWidth

/** The list pane's width at [total] window width: a third of it, clamped to 340–420 dp (PLAN §1.7). */
fun listPaneWidth(total: Dp): Dp = (total / 3).coerceIn(MaxWidth.PaneListMin, MaxWidth.PaneListMax)

/**
 * The list + detail layout of an Expanded window (Inbox + conversation, Hosts list + detail). Each pane has
 * its own top bar; the detail pane shows what the route says ([detail]), never a selection of its own.
 */
@Composable
fun ListDetail(list: @Composable () -> Unit, detail: @Composable () -> Unit, modifier: Modifier = Modifier) {
    BoxWithConstraints(modifier.fillMaxSize()) {
        val listWidth = listPaneWidth(maxWidth)
        Row(Modifier.fillMaxSize()) {
            Box(Modifier.width(listWidth).fillMaxHeight().testTag("pane-list")) { list() }
            VerticalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            Box(Modifier.weight(1f).fillMaxHeight().testTag("pane-detail")) { detail() }
        }
    }
}

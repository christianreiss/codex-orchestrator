package io.uggs.orchestrator.ui.components

import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.ui.theme.Space

/**
 * A sheet that asks for something: its title and its buttons stand still, what lies between them scrolls, and all of it
 * stands above the soft keyboard. [footer] holds the buttons, the one that acts last.
 */
@Composable
fun FormSheet(
    title: String,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
    scroll: ScrollState = rememberScrollState(),
    footer: (@Composable () -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    AppSheet(onDismiss, modifier) {
        BoxWithConstraints(Modifier.fillMaxWidth().imePadding()) {
            // A phone on its side with the keyboard up has no height for a fixed row; the buttons then scroll with the form.
            val fixed = maxHeight >= FIXED_FOOTER_FROM
            Column {
                SheetTitle(title, onDismiss)
                Column(Modifier.fillMaxWidth().weight(1f, fill = false).verticalScroll(scroll).padding(vertical = Space.s4)) {
                    Column(Modifier.fillMaxWidth().padding(horizontal = Space.s6), verticalArrangement = Arrangement.spacedBy(Space.s5), content = content)
                    if (footer != null && !fixed) SheetFooter(footer)
                }
                if (footer != null && fixed) { RowDivider(); SheetFooter(footer) }
            }
        }
    }
}

/** The buttons of a sheet, at its right end. They wrap at large text, so every label stays whole. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SheetFooter(buttons: @Composable () -> Unit) {
    FlowRow(Modifier.fillMaxWidth().padding(horizontal = Space.s5).padding(top = Space.s3), horizontalArrangement = Arrangement.spacedBy(Space.s2, Alignment.End), verticalArrangement = Arrangement.spacedBy(buttonLineGap())) { buttons() }
}

/** The height of a sheet from which its buttons stand still below the form. */
private val FIXED_FOOTER_FROM = 340.dp

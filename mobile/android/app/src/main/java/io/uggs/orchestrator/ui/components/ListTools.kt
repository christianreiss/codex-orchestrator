package io.uggs.orchestrator.ui.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedIconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.tabular

/** One thing a list is narrowed to, with its way back. [label] is the choice itself ("Rooms"), [clearLabel] what TalkBack reads. */
@Immutable
data class Narrowed(val label: String, val clearLabel: String, val tag: String, val onClear: () -> Unit)

/**
 * Search and filter above a list, as on the console: the field always stands there, the filter is one button beside it, and
 * what it narrows stands below as chips that take it back. [menu] gets the call that closes it.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ListTools(
    query: String,
    onQuery: (String) -> Unit,
    placeholder: String,
    tag: String,
    modifier: Modifier = Modifier,
    filterLabel: String? = null,
    narrowed: List<Narrowed> = emptyList(),
    menu: (@Composable ColumnScope.(close: () -> Unit) -> Unit)? = null,
) {
    val focus = LocalFocusManager.current
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Column(modifier.fillMaxWidth()) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            AppField(
                query, onQuery, label = null, modifier = Modifier.weight(1f).testTag(tag), placeholder = placeholder, singleLine = true,
                leading = { Icon(AppIcons.Search, null, Modifier.padding(start = Space.s3, end = Space.s1).size(Size.IconSmall), tint = muted) },
                trailing = if (query.isEmpty()) null else ({
                    IconButton({ onQuery("") }, Modifier.size(Size.Control).testTag("$tag-clear")) { Icon(AppIcons.Close, stringResource(R.string.search_clear), Modifier.size(Size.IconSmall), tint = muted) }
                }),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search), keyboardActions = KeyboardActions(onSearch = { focus.clearFocus() }),
            )
            if (menu != null && filterLabel != null) {
                var open by rememberSaveable { mutableStateOf(false) }
                Box(Modifier.padding(start = Space.s2)) {
                    OutlinedIconButton(
                        { focus.clearFocus(); open = true }, Modifier.size(Size.TouchMin).testTag("$tag-filter"), shape = AppShape.Control,
                        border = BorderStroke(1.dp, if (narrowed.isEmpty()) AppTheme.status.buttonEdge else MaterialTheme.colorScheme.primary),
                    ) {
                        Icon(AppIcons.Filter, filterLabel, Modifier.size(20.dp), tint = if (narrowed.isEmpty()) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.primary)
                    }
                    AppMenu(open, { open = false }) { menu { open = false } }
                }
            }
        }
        if (narrowed.isNotEmpty()) FlowRow(Modifier.padding(top = Space.s2), horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s1)) {
            narrowed.forEach { choice -> NarrowedChip(choice) }
        }
    }
}

@Composable
private fun NarrowedChip(choice: Narrowed) {
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.clip(AppShape.Pill).background(colors.secondaryContainer).clickable(role = Role.Button, onClick = choice.onClear).testTag(choice.tag)
            .clearAndSetSemantics { contentDescription = choice.clearLabel; role = Role.Button; onClick { choice.onClear(); true } }
            .heightIn(min = 36.dp).padding(start = Space.s3, end = Space.s2),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s1),
    ) {
        Text(choice.label, style = MaterialTheme.typography.labelLarge, color = colors.onSecondaryContainer)
        Icon(AppIcons.Close, null, Modifier.size(Size.IconInline), tint = colors.onSecondaryContainer)
    }
}

/** The name of a group of choices in a menu. */
@Composable
fun MenuHeading(text: String) {
    Text(text, Modifier.padding(horizontal = Space.s3, vertical = Space.s2).semantics { heading() }, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

/** One of several choices in a menu; the chosen one has the tick. [count]: how many it would show. */
@Composable
fun MenuChoice(label: String, selected: Boolean, onClick: () -> Unit, modifier: Modifier = Modifier, count: Int? = null) {
    val tick = @Composable { Icon(AppIcons.Check, null, Modifier.size(Size.IconSmall), tint = MaterialTheme.colorScheme.primary) }
    DropdownMenuItem(
        text = { Text(label) }, onClick = onClick,
        modifier = modifier.widthIn(min = 200.dp).semantics { this.selected = selected; role = Role.RadioButton },
        trailingIcon = when {
            // The numbers stand in one column, with or without the tick.
            count != null -> ({
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                    Text(count.toString(), style = MaterialTheme.typography.bodySmall.tabular, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Box(Modifier.size(Size.IconSmall)) { if (selected) tick() }
                }
            })
            selected -> tick
            else -> null
        },
    )
}

/** Nothing to list: one sentence and the way on, in the list's own flow. */
@Composable
fun ListEmpty(text: String, modifier: Modifier = Modifier, action: (@Composable () -> Unit)? = null) {
    Column(
        modifier.fillMaxWidth().padding(horizontal = Layout.gutter, vertical = Space.s7),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(Space.s3),
    ) {
        Text(text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
        action?.invoke()
    }
}

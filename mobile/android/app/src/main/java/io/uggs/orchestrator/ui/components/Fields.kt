package io.uggs.orchestrator.ui.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExposedDropdownMenuAnchorType
import androidx.compose.material3.ExposedDropdownMenuBox
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.error
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space

/**
 * A text field: its label above it, the edge of a button around it, one quiet line under it. Label and line lie inside the
 * field's own node, so a screen reader hears them with it and a tap on them lands in the field. [error] takes the place of
 * [hint] and turns the edge red.
 */
@Composable
fun AppField(
    value: String,
    onValueChange: (String) -> Unit,
    label: String?,
    modifier: Modifier = Modifier,
    hint: String? = null,
    error: String? = null,
    hintTag: String? = null,
    placeholder: String? = null,
    enabled: Boolean = true,
    readOnly: Boolean = false,
    singleLine: Boolean = false,
    minLines: Int = 1,
    maxLines: Int = if (singleLine) 1 else Int.MAX_VALUE,
    textStyle: TextStyle = MaterialTheme.typography.bodyLarge,
    visualTransformation: VisualTransformation = VisualTransformation.None,
    keyboardOptions: KeyboardOptions = KeyboardOptions.Default,
    keyboardActions: KeyboardActions = KeyboardActions.Default,
    leading: (@Composable () -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
) {
    val colors = MaterialTheme.colorScheme
    val interaction = remember { MutableInteractionSource() }
    val focused by interaction.collectIsFocusedAsState()
    val ink = if (enabled) colors.onSurface else colors.onSurfaceVariant
    val edge = when {
        error != null -> colors.error
        focused -> colors.primary
        enabled -> colors.outline
        else -> colors.outlineVariant
    }
    BasicTextField(
        value = value, onValueChange = onValueChange,
        modifier = modifier.semantics { if (error != null) error(error) },
        enabled = enabled, readOnly = readOnly, singleLine = singleLine, minLines = minLines, maxLines = maxLines,
        textStyle = textStyle.copy(color = ink), cursorBrush = SolidColor(if (error != null) colors.error else colors.primary),
        visualTransformation = visualTransformation, keyboardOptions = keyboardOptions, keyboardActions = keyboardActions,
        interactionSource = interaction,
        decorationBox = { field ->
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                if (label != null) Text(label, style = MaterialTheme.typography.labelLarge, color = colors.onSurface)
                Row(
                    Modifier.fillMaxWidth().heightIn(min = Size.TouchMin).background(if (enabled) AppTheme.status.control else colors.surfaceContainer, AppShape.Control)
                        .border(BorderStroke(if (focused) 2.dp else 1.dp, edge), AppShape.Control),
                    verticalAlignment = if (singleLine || maxLines == 1) Alignment.CenterVertically else Alignment.Top,
                ) {
                    leading?.invoke()
                    Box(Modifier.weight(1f).padding(start = if (leading == null) 14.dp else Space.s1, end = if (trailing == null) 14.dp else Space.s1, top = Space.s3, bottom = Space.s3)) {
                        if (value.isEmpty() && placeholder != null) Text(placeholder, style = textStyle, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        field()
                    }
                    trailing?.invoke()
                }
                (error ?: hint)?.let { line ->
                    Text(line, if (hintTag != null) Modifier.testTag(hintTag) else Modifier, style = MaterialTheme.typography.bodySmall,
                        color = if (error != null) colors.error else colors.onSurfaceVariant)
                }
            }
        },
    )
}

/** A field that opens its choices in a menu, like the console's select: closed, it reads as the chosen one. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun <T> SelectField(
    label: String,
    options: List<T>,
    selected: T?,
    text: @Composable (T) -> String,
    onPick: (T) -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    optionTag: (T) -> String = { "" },
    leading: (@Composable (T) -> Unit)? = null,
    note: (T) -> String? = { null },
) {
    var expanded by remember { mutableStateOf(false) }
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    ExposedDropdownMenuBox(expanded = expanded && enabled, onExpandedChange = { if (enabled) expanded = it }) {
        AppField(
            value = selected?.let { text(it) }.orEmpty(), onValueChange = {}, label = label, readOnly = true, enabled = enabled, singleLine = true,
            leading = if (leading == null || selected == null) null else ({ Box(Modifier.padding(start = 14.dp, end = Space.s1)) { leading(selected) } }),
            trailing = { Icon(if (expanded) AppIcons.ArrowUp else AppIcons.ArrowDown, null, Modifier.padding(end = Space.s3).size(Size.IconSmall), tint = muted) },
            modifier = modifier.fillMaxWidth().menuAnchor(ExposedDropdownMenuAnchorType.PrimaryNotEditable, enabled),
        )
        ExposedDropdownMenu(
            expanded = expanded && enabled, onDismissRequest = { expanded = false }, shape = AppShape.Control, containerColor = AppTheme.status.control,
            tonalElevation = 0.dp, border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        ) {
            options.forEach { option ->
                DropdownMenuItem(
                    text = {
                        Column {
                            Text(text(option), style = MaterialTheme.typography.bodyLarge, maxLines = 2, overflow = TextOverflow.Ellipsis)
                            note(option)?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = muted) }
                        }
                    },
                    onClick = { expanded = false; onPick(option) },
                    leadingIcon = leading?.let { { it(option) } },
                    trailingIcon = if (option == selected) ({ Icon(AppIcons.Check, null, Modifier.size(Size.IconSmall), tint = MaterialTheme.colorScheme.primary) }) else null,
                    modifier = Modifier.heightIn(min = Size.TouchMin).testTag(optionTag(option)).semantics { this.selected = option == selected },
                    contentPadding = ExposedDropdownMenuDefaults.ItemContentPadding,
                )
            }
        }
    }
}

/**
 * One of a few choices that stand side by side and wrap (an engine, a folder used before). The chosen one has the pine edge,
 * twice as strong, on a tint.
 */
@Composable
fun OptionChip(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    style: TextStyle = MaterialTheme.typography.labelLarge,
    leading: (@Composable () -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
) {
    val colors = MaterialTheme.colorScheme
    Surface(
        selected = selected, onClick = onClick, enabled = enabled,
        modifier = modifier.semantics { role = Role.RadioButton },
        shape = AppShape.Control,
        color = if (selected) colors.secondaryContainer else AppTheme.status.control,
        contentColor = if (enabled) colors.onSurface else colors.onSurfaceVariant,
        border = BorderStroke(if (selected) 2.dp else 1.dp, if (!enabled) colors.outlineVariant else if (selected) colors.primary else colors.outline),
    ) {
        Row(
            Modifier.heightIn(min = Size.Control).padding(start = 14.dp, end = if (trailing == null) 14.dp else 0.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2),
        ) {
            leading?.invoke()
            Text(label, Modifier.weight(1f, fill = false), style = style, maxLines = 1, overflow = TextOverflow.Ellipsis)
            trailing?.invoke()
        }
    }
}

/**
 * The app's menu: a white sheet with a hairline and the corners of a button, not Material's grey card. Its rows read as
 * text: Material sets them in `labelLarge`, which here is the weight of a button.
 */
@Composable
fun AppMenu(expanded: Boolean, onDismiss: () -> Unit, modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) {
    DropdownMenu(
        expanded, onDismiss, modifier, shape = AppShape.Control, containerColor = AppTheme.status.control, tonalElevation = 0.dp, shadowElevation = 6.dp,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        val type = MaterialTheme.typography
        MaterialTheme(typography = type.copy(labelLarge = type.bodyMedium)) { content() }
    }
}

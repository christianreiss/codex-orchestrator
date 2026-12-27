package io.uggs.orchestrator.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.SheetState
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space

/**
 * A confirmation for destructive or security-relevant actions (sign out, stop, end conference, end access
 * for all hosts). [destructive] makes the confirm button the red one. [error] keeps a failed
 * attempt's reason inside the dialog (it stays open). While [busy], the confirm button shows a spinner and
 * [busyLabel] ("Stopping…"), so the dialog never just greys out and looks hung (AN7 R1-20).
 */
@Composable
fun ConfirmDialog(
    title: String,
    body: String,
    confirmLabel: String,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
    destructive: Boolean = false,
    busy: Boolean = false,
    error: String? = null,
    busyLabel: String = stringResource(R.string.action_working),
    /** Disables the confirm button without showing progress (a form that is not valid yet). */
    confirmEnabled: Boolean = true,
    /** More content under [body] (a form); the dialog scrolls when it is taller than the screen. */
    extra: (@Composable ColumnScope.() -> Unit)? = null,
) {
    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = { Text(title, style = MaterialTheme.typography.titleLarge) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                if (body.isNotEmpty()) Text(body, style = MaterialTheme.typography.bodyMedium)
                extra?.invoke(this)
                if (error != null) Text(error, Modifier.padding(top = Space.s3), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error)
            }
        },
        confirmButton = {
            DialogButtons(
                cancel = { QuietButton(onDismiss, enabled = !busy, muted = true) { Text(stringResource(R.string.action_cancel)) } },
                action = {
                    PrimaryButton(onConfirm, Modifier.testTag("confirm-dialog-confirm"), enabled = !busy && confirmEnabled, danger = destructive) {
                        if (busy) {
                            // Busy is disabled for input, not greyed out: the progress word stays readable (4.5:1).
                            CircularProgressIndicator(Modifier.size(Size.IconSmall), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            Text(busyLabel, Modifier.padding(start = Space.s2), color = MaterialTheme.colorScheme.onSurfaceVariant)
                        } else Text(confirmLabel)
                    }
                },
            )
        },
        shape = AppShape.Panel,
        containerColor = MaterialTheme.colorScheme.surface,
        titleContentColor = MaterialTheme.colorScheme.onSurface,
        textContentColor = MaterialTheme.colorScheme.onSurfaceVariant,
        tonalElevation = 0.dp,
    )
}

/**
 * Cancel and the action side by side, or the action above Cancel where they do not fit. Material's own row lays
 * Cancel over the action once its label takes two lines (large text, a long German verb).
 */
@Composable
private fun DialogButtons(cancel: @Composable () -> Unit, action: @Composable () -> Unit) {
    Layout(listOf(cancel, action)) { (cancels, actions), constraints ->
        val loose = constraints.copy(minWidth = 0, minHeight = 0)
        val second = cancels.first().measure(loose)
        val first = actions.first().measure(loose)
        val gap = Space.s2.roundToPx()
        val line = second.width + gap + first.width
        if (line <= constraints.maxWidth) {
            val height = maxOf(first.height, second.height)
            layout(line, height) {
                second.placeRelative(0, (height - second.height) / 2)
                first.placeRelative(second.width + gap, (height - first.height) / 2)
            }
        } else {
            val width = maxOf(first.width, second.width)
            layout(width, first.height + gap + second.height) {
                first.placeRelative(width - first.width, 0)
                second.placeRelative(width - second.width, first.height + gap)
            }
        }
    }
}

/**
 * The app's bottom sheet: a page of its own with 24 dp top corners, content limited to 640 dp, padded above the navigation bar.
 * Feature sheets (approval, start, account detail, host detail on phones) are built on it.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AppSheet(
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
    state: SheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    content: @Composable ColumnScope.() -> Unit,
) {
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        modifier = modifier,
        sheetState = state,
        shape = AppShape.Sheet,
        containerColor = MaterialTheme.colorScheme.surface,
        tonalElevation = 0.dp,
        sheetMaxWidth = MaxWidth.Form,
    ) {
        Column(Modifier.fillMaxWidth().widthIn(max = MaxWidth.Form).navigationBarsPadding().padding(bottom = Space.s4), content = content)
    }
}

/** The head of a sheet: what it shows, whose it is ([subtitle]), and the way out. */
@Composable
fun SheetTitle(title: String, onDismiss: () -> Unit, modifier: Modifier = Modifier, subtitle: String? = null) {
    Row(modifier.fillMaxWidth().padding(start = Space.s6, end = Space.s3)) {
        Column(Modifier.weight(1f).padding(top = Space.s3), verticalArrangement = Arrangement.spacedBy(Space.half)) {
            Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge)
            if (subtitle != null) Text(subtitle, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        IconButton(onDismiss, Modifier.testTag("sheet-close")) { Icon(AppIcons.Close, stringResource(R.string.action_close), Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant) }
    }
}

package io.uggs.orchestrator.ui.components

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.SheetState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space

/**
 * A confirmation for destructive or security-relevant actions (sign out, stop, end conference, end access
 * for all hosts). [destructive] colours the confirm button with the error role. [error] keeps a failed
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
        title = { Text(title) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                if (body.isNotEmpty()) Text(body, style = MaterialTheme.typography.bodyMedium)
                extra?.invoke(this)
                if (error != null) Text(error, Modifier.padding(top = Space.s3), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error)
            }
        },
        confirmButton = {
            TextButton(onConfirm, Modifier.testTag("confirm-dialog-confirm"), enabled = !busy && confirmEnabled,
                // Busy is disabled for input, not greyed out: the progress word stays readable (4.5:1).
                colors = ButtonDefaults.textButtonColors(
                    contentColor = if (destructive) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary,
                    disabledContentColor = if (busy) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface.copy(alpha = 0.38f),
                )) {
                if (busy) {
                    CircularProgressIndicator(Modifier.size(Size.IconSmall), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.primary)
                    Text(busyLabel, Modifier.padding(start = Space.s2), color = MaterialTheme.colorScheme.onSurfaceVariant)
                } else Text(confirmLabel)
            }
        },
        dismissButton = { TextButton(onDismiss, enabled = !busy) { Text(stringResource(R.string.action_cancel)) } },
    )
}

/**
 * The app's bottom sheet: 28 dp top corners, content limited to 640 dp, padded above the navigation bar.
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
        containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
        sheetMaxWidth = MaxWidth.Form,
    ) {
        Column(Modifier.fillMaxWidth().widthIn(max = MaxWidth.Form).navigationBarsPadding().padding(bottom = Space.s4), content = content)
    }
}

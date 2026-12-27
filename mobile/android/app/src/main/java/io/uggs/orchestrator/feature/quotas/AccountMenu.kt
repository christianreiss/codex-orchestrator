package io.uggs.orchestrator.feature.quotas

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.model.Account
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppMenu
import io.uggs.orchestrator.ui.components.QuietButton
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space

/**
 * What can be done with an account, the same list in its row and in its sheet. Without the right to change accounts it only
 * leads to the console. While one of the account's actions runs the button turns and waits.
 */
@Composable
internal fun AccountMenu(engine: String, account: Account, state: QuotasUiState, actions: AccountActions, tag: String, onConsole: () -> Unit, modifier: Modifier = Modifier) {
    var open by rememberSaveable(account.id) { mutableStateOf(false) }
    val busy = state.busy(account.id)
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Box(modifier) {
        IconButton({ open = true }, Modifier.size(Size.TouchMin).testTag(tag), enabled = !busy) {
            if (busy) CircularProgressIndicator(Modifier.size(Size.IconSmall), color = muted, strokeWidth = 2.dp)
            else Icon(AppIcons.More, stringResource(R.string.quotas_menu, accountNameText(account)), Modifier.size(20.dp), tint = muted)
        }
        AppMenu(open, { open = false }) {
            val entry = @Composable { label: Int, itemTag: String, run: () -> Unit ->
                DropdownMenuItem({ Text(stringResource(label)) }, { open = false; run() }, Modifier.widthIn(min = 200.dp).testTag(itemTag))
            }
            if (state.canManage) {
                val draining = account.drain?.let { it.phase != "ended" } == true
                if (account.drainMaxPercent != null) entry(if (draining) R.string.quotas_action_drain_change else R.string.quotas_action_drain, "act-drain") { actions.openDialog(AccountDialogKind.Drain, engine, account.id) }
                if (draining) entry(R.string.quotas_action_drain_stop, "act-stop-drain") { actions.openDialog(AccountDialogKind.StopDrain, engine, account.id) }
                entry(R.string.quotas_action_limits, "act-limits") { actions.openDialog(AccountDialogKind.Limits, engine, account.id) }
                entry(R.string.quotas_action_verify, "act-verify") { actions.verify(account.id) }
                when (account.state) {
                    "enabled" -> entry(R.string.quotas_action_pause, "act-pause") { actions.openDialog(AccountDialogKind.Pause, engine, account.id) }
                    "paused" -> entry(R.string.quotas_action_resume, "act-resume") { actions.resume(account.id) }
                }
                HorizontalDivider(Modifier.padding(vertical = Space.s1), color = MaterialTheme.colorScheme.outlineVariant)
            }
            DropdownMenuItem(
                { Text(stringResource(R.string.quotas_open_console)) }, { open = false; onConsole() }, Modifier.widthIn(min = 200.dp).testTag("open-console"),
                trailingIcon = { Icon(AppIcons.OpenExternal, null, Modifier.size(Size.IconInline), tint = muted) },
            )
        }
    }
}

/** A failed Resume or Verify (they have no dialog of their own) stays with its account until the next attempt or "Dismiss". */
@Composable
internal fun ActionFailures(account: Account, state: QuotasUiState, actions: AccountActions, modifier: Modifier = Modifier) {
    listOf("resume", "verify").forEach { verb ->
        val failed = state.actions["$verb:${account.id}"] as? AccountAction.Failed ?: return@forEach
        Row(modifier.fillMaxWidth().testTag("act-failed:$verb"), verticalAlignment = Alignment.CenterVertically) {
            Text(stringResource(R.string.quotas_action_failed, accountActionErrorText(failed.error)), Modifier.weight(1f), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
            QuietButton({ actions.dismissFailure("$verb:${account.id}") }, muted = true) { Text(stringResource(R.string.quotas_action_dismiss)) }
        }
    }
}

/** A check of the sign-in is running. */
internal fun QuotasUiState.verifying(account: Long): Boolean = actions["verify:$account"] == AccountAction.Running

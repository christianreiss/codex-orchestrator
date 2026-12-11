package io.uggs.orchestrator.feature.quotas

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Slider
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.model.Account
import io.uggs.orchestrator.core.model.AccountsSnapshot
import io.uggs.orchestrator.core.model.QuotaPolicy
import io.uggs.orchestrator.core.model.QuotaPolicyResponse
import io.uggs.orchestrator.domain.findAccount
import io.uggs.orchestrator.feature.hosts.FleetDialogState
import io.uggs.orchestrator.ui.components.ConfirmDialog
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import kotlin.math.roundToInt

/** What the account sheet and its dialogs can ask for; the screen passes the view model's methods. */
class AccountActions(
    val openDialog: (AccountDialogKind, String, Long) -> Unit = { _, _, _ -> },
    val closeDialog: () -> Unit = {},
    val startDrain: (Long, Int, Boolean) -> Unit = { _, _, _ -> },
    val stopDrain: (Long) -> Unit = {},
    val pause: (Long) -> Unit = {},
    val resume: (Long) -> Unit = {},
    val verify: (Long) -> Unit = {},
    val saveLimits: (Long, Int?, PolicyChange?) -> Unit = { _, _, _ -> },
    val retryLimits: () -> Unit = {},
    val dismissFailure: (String) -> Unit = {},
) {
    companion object {
        val None = AccountActions()
        fun of(vm: QuotasViewModel) = AccountActions(vm::openDialog, vm::closeDialog, vm::startDrain, vm::stopDrain, vm::pause, vm::resume, vm::verify, vm::saveLimits, vm::retryLimits, vm::dismissFailure)
    }
}

/** The open account dialog of [state], for the account it names (it closes when the account is gone). */
@Composable
fun AccountDialogHost(dialog: AccountDialog, snapshot: AccountsSnapshot, actions: AccountActions) {
    val account = findAccount(snapshot, dialog.engine, dialog.account.toString())?.second
    if (account == null) { androidx.compose.runtime.LaunchedEffect(dialog) { actions.closeDialog() }; return }
    when (dialog.kind) {
        AccountDialogKind.Drain -> DrainDialog(account, dialog.progress, actions)
        AccountDialogKind.StopDrain -> ConfirmDialog(
            title = stringResource(R.string.quotas_drain_stop_title), body = stringResource(R.string.quotas_drain_stop_body),
            confirmLabel = stringResource(R.string.quotas_action_drain_stop), onConfirm = { actions.stopDrain(account.id) }, onDismiss = actions.closeDialog,
            busy = dialog.progress.busy, error = dialog.progress.error?.let { accountActionErrorText(it) },
        )
        AccountDialogKind.Pause -> {
            val sessions = account.sessions
            val where = buildList {
                addAll(sessions?.hosts.orEmpty())
                if (sessions?.runner == true) add(stringResource(R.string.quotas_sessions_runner))
            }
            val count = sessions?.count ?: 0
            ConfirmDialog(
                title = stringResource(R.string.quotas_pause_title),
                body = if (count == 0) stringResource(R.string.quotas_pause_none)
                else pluralStringResource(R.plurals.quotas_pause_on, count, count, where.joinToString(", ").ifEmpty { stringResource(R.string.quotas_host_unknown) }),
                confirmLabel = stringResource(R.string.quotas_pause_confirm), onConfirm = { actions.pause(account.id) }, onDismiss = actions.closeDialog,
                destructive = true, busy = dialog.progress.busy, error = dialog.progress.error?.let { accountActionErrorText(it) },
                busyLabel = stringResource(R.string.quotas_action_pausing),
            )
        }
        AccountDialogKind.Limits -> LimitsDialog(account, dialog, actions)
    }
}

@Composable
private fun DrainDialog(account: Account, progress: FleetDialogState, actions: AccountActions) {
    val drainMax = account.drainMaxPercent ?: return
    val overdriveMax = account.drainOverdriveMaxPercent
    val existing = account.drain?.takeIf { it.phase != "ended" }
    var overdrive by rememberSaveable { mutableStateOf(existing?.overdrive == true && overdriveMax != null) }
    val max = if (overdrive && overdriveMax != null) maxOf(overdriveMax, drainMax) else drainMax
    val min = account.drainMinPercent.coerceAtMost(max)
    var target by rememberSaveable { mutableIntStateOf((existing?.targetPercent ?: drainMax).coerceIn(min, max)) }
    val shown = target.coerceIn(min, max)
    val targetText = stringResource(R.string.quotas_drain_target, stringResource(R.string.quotas_percent, shown))
    ConfirmDialog(
        title = stringResource(if (existing != null) R.string.quotas_drain_change_title else R.string.quotas_drain_title),
        body = stringResource(R.string.quotas_drain_body),
        confirmLabel = stringResource(if (existing != null) R.string.quotas_drain_save else R.string.quotas_drain_start),
        onConfirm = { actions.startDrain(account.id, shown, overdrive) }, onDismiss = actions.closeDialog,
        busy = progress.busy, error = progress.error?.let { accountActionErrorText(it) },
        busyLabel = stringResource(R.string.quotas_action_starting),
        extra = {
            Text(targetText, Modifier.padding(top = Space.s4).testTag("drain-target"), style = MaterialTheme.typography.titleSmall)
            if (min < max) Slider(
                value = shown.toFloat(), onValueChange = { target = it.roundToInt() }, valueRange = min.toFloat()..max.toFloat(),
                enabled = !progress.busy, modifier = Modifier.fillMaxWidth().testTag("drain-slider").semantics { contentDescription = targetText },
            )
            if (overdriveMax != null) SwitchRow(
                stringResource(R.string.quotas_drain_overdrive), overdrive, !progress.busy, "drain-overdrive",
                hint = stringResource(R.string.quotas_drain_overdrive_hint, stringResource(R.string.quotas_percent, overdriveMax)),
            ) { overdrive = it; if (!it) target = target.coerceAtMost(drainMax) }
            Text(stringResource(R.string.quotas_drain_ends_other), Modifier.padding(top = Space.s3), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        },
    )
}

@Composable
private fun LimitsDialog(account: Account, dialog: AccountDialog, actions: AccountActions) {
    val title = stringResource(R.string.quotas_limits_title)
    when (val load = dialog.limits) {
        is LimitsLoad.Loaded -> LimitsForm(account, load.policy, dialog.progress, actions)
        is LimitsLoad.Failed -> ConfirmDialog(
            title, stringResource(R.string.quotas_limits_load_failed, stringResource(accountActionErrorRes(load.error))),
            confirmLabel = stringResource(R.string.action_retry), onConfirm = actions.retryLimits, onDismiss = actions.closeDialog,
        )
        else -> ConfirmDialog(
            title, stringResource(R.string.quotas_limits_loading), confirmLabel = stringResource(R.string.quotas_action_save),
            onConfirm = {}, onDismiss = actions.closeDialog, confirmEnabled = false,
        )
    }
}

@Composable
private fun LimitsForm(account: Account, policy: QuotaPolicyResponse, progress: FleetDialogState, actions: AccountActions) {
    val start = policy.override ?: policy.effective
    var reserve by rememberSaveable { mutableStateOf(account.reserveConfiguredPercent.toString()) }
    var useDefaults by rememberSaveable { mutableStateOf(policy.override == null) }
    var unlimited by rememberSaveable { mutableStateOf(start.unlimited) }
    var shortWarn by rememberSaveable { mutableStateOf(start.shortWarnPercent?.toString().orEmpty()) }
    var longWarn by rememberSaveable { mutableStateOf(start.longWarnPercent?.toString().orEmpty()) }
    var shortResume by rememberSaveable { mutableStateOf(start.shortAutoResume) }
    var longResume by rememberSaveable { mutableStateOf(start.longAutoResume) }

    val reserveValue = reserve.toIntOrNull()?.takeIf { it in 0..50 }
    fun warn(text: String): Pair<Boolean, Int?> = if (text.isBlank()) true to null else (text.toIntOrNull()?.takeIf { it in 1..100 }?.let { true to it } ?: (false to null))
    val shortOk = warn(shortWarn); val longOk = warn(longWarn)
    val fieldsLocked = useDefaults || progress.busy
    val valid = reserveValue != null && (useDefaults || (shortOk.first && longOk.first))

    // While the defaults are used the fields show them; the form edits a copy of the stored values otherwise.
    val shown = if (useDefaults) policy.defaults else null
    val edited = QuotaPolicy(unlimited, shortOk.second, longOk.second, shortResume, longResume)
    val change: PolicyChange? = when {
        useDefaults -> PolicyChange.UseDefaults.takeIf { policy.override != null }
        edited != policy.override -> PolicyChange.Set(edited)
        else -> null
    }
    val reserveChange = reserveValue?.takeIf { it != account.reserveConfiguredPercent }

    ConfirmDialog(
        title = stringResource(R.string.quotas_limits_title), body = "",
        confirmLabel = stringResource(R.string.quotas_action_save),
        onConfirm = { if (reserveChange == null && change == null) actions.closeDialog() else actions.saveLimits(account.id, reserveChange, change) },
        onDismiss = actions.closeDialog, busy = progress.busy, confirmEnabled = valid,
        error = progress.error?.let { accountActionErrorText(it) }, busyLabel = stringResource(R.string.quotas_action_saving),
        extra = {
            NumberField(reserve, { reserve = it }, stringResource(R.string.quotas_limits_reserve), "limits-reserve", enabled = !progress.busy,
                error = if (reserveValue == null) stringResource(R.string.quotas_limits_invalid_reserve) else null,
                hint = stringResource(R.string.quotas_limits_reserve_hint) + if (account.reserveSuspended) " " + stringResource(R.string.quotas_limits_reserve_suspended) else "")
            SwitchRow(stringResource(R.string.quotas_limits_defaults), useDefaults, !progress.busy, "limits-defaults", hint = if (useDefaults) stringResource(R.string.quotas_limits_defaults_hint) else null) { useDefaults = it }
            SwitchRow(stringResource(R.string.quotas_limits_unlimited), shown?.unlimited ?: unlimited, !fieldsLocked, "limits-unlimited") { unlimited = it }
            NumberField(shown?.shortWarnPercent?.toString() ?: shortWarn, { shortWarn = it }, stringResource(R.string.quotas_limits_short_warn), "limits-short-warn", enabled = !fieldsLocked && !unlimited,
                error = if (!useDefaults && !shortOk.first) stringResource(R.string.quotas_limits_invalid_warn) else null, hint = stringResource(R.string.quotas_limits_warn_hint))
            NumberField(shown?.longWarnPercent?.toString() ?: longWarn, { longWarn = it }, stringResource(R.string.quotas_limits_long_warn), "limits-long-warn", enabled = !fieldsLocked && !unlimited,
                error = if (!useDefaults && !longOk.first) stringResource(R.string.quotas_limits_invalid_warn) else null, hint = stringResource(R.string.quotas_limits_warn_hint))
            SwitchRow(stringResource(R.string.quotas_limits_short_resume), shown?.shortAutoResume ?: shortResume, !fieldsLocked, "limits-short-resume") { shortResume = it }
            SwitchRow(stringResource(R.string.quotas_limits_long_resume), shown?.longAutoResume ?: longResume, !fieldsLocked, "limits-long-resume") { longResume = it }
        },
    )
}

@Composable
private fun ColumnScope.NumberField(value: String, onChange: (String) -> Unit, label: String, tag: String, enabled: Boolean, error: String? = null, hint: String? = null) {
    OutlinedTextField(
        value = value, onValueChange = { onChange(it.filter(Char::isDigit).take(3)) },
        modifier = Modifier.fillMaxWidth().padding(top = Space.s3).testTag(tag),
        label = { Text(label) }, enabled = enabled, singleLine = true, isError = error != null,
        supportingText = (error ?: hint)?.let { { Text(it) } },
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
    )
}

/** A labelled switch whose whole row toggles (48 dp tall at least). */
@Composable
private fun SwitchRow(label: String, checked: Boolean, enabled: Boolean, tag: String, hint: String? = null, onChange: (Boolean) -> Unit) {
    Row(
        Modifier.fillMaxWidth().padding(top = Space.s2).heightIn(min = Size.TouchMin).testTag(tag)
            .toggleable(value = checked, enabled = enabled, role = Role.Switch, onValueChange = onChange),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3),
    ) {
        Column(Modifier.weight(1f)) {
            Text(label, style = MaterialTheme.typography.bodyMedium)
            if (hint != null) Text(hint, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Switch(checked, null, enabled = enabled)
    }
}

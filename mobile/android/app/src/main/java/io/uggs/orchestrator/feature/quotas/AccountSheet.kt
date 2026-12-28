package io.uggs.orchestrator.feature.quotas

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.model.Account
import io.uggs.orchestrator.core.model.AccountUsage
import io.uggs.orchestrator.core.model.EngineAccounts
import io.uggs.orchestrator.core.model.LoginCode
import io.uggs.orchestrator.core.model.UsageCode
import io.uggs.orchestrator.core.model.UsageWindow
import io.uggs.orchestrator.core.time.RelativeTime
import io.uggs.orchestrator.core.time.epochMillis
import io.uggs.orchestrator.domain.WindowReading
import io.uggs.orchestrator.domain.elapsedFraction
import io.uggs.orchestrator.domain.engineHasRoom
import io.uggs.orchestrator.domain.extraWindows
import io.uggs.orchestrator.domain.loginNeedsYou
import io.uggs.orchestrator.domain.loginTone
import io.uggs.orchestrator.domain.readingAge
import io.uggs.orchestrator.domain.rowWindows
import io.uggs.orchestrator.domain.windowReading
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppSheet
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.EngineLogo
import io.uggs.orchestrator.ui.components.Fact
import io.uggs.orchestrator.ui.components.FactList
import io.uggs.orchestrator.ui.components.FactNote
import io.uggs.orchestrator.ui.components.FactValue
import io.uggs.orchestrator.ui.components.Notice
import io.uggs.orchestrator.ui.components.PrimaryButton
import io.uggs.orchestrator.ui.components.SecondaryButton
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.StatusWord
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space

/**
 * The account sheet: name with its menu, a sign-in that needs a repair, the limits, what one does on the road as buttons
 * (drain, pause), then what it is doing and its sign-in. With `auth.manage` on a server that supports it (operator decision
 * 2026-12-11) the buttons drain and pause and the menu verifies and sets limits; sign-in, rename, remove and the pool's policy stay in the console. It
 * always shows the latest data of [account]. [snackbar] shows the results here, because the page's own host sits under the sheet.
 */
@Composable
fun AccountSheet(
    engine: EngineAccounts,
    account: Account,
    state: QuotasUiState,
    actions: AccountActions,
    snackbar: SnackbarHostState,
    onConsole: () -> Unit,
    onDismiss: () -> Unit,
) {
    val now = state.now
    val repair = loginNeedsYou(account)
    AppSheet(onDismiss, Modifier.testTag("account-sheet")) {
        Column(
            Modifier.weight(1f, fill = false).fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = Space.s5).padding(top = Space.s3, bottom = Space.s5),
            verticalArrangement = Arrangement.spacedBy(Space.s5),
        ) {
            SheetHead(engine, account, state, actions, onConsole, onDismiss)
            if (repair) SignInAlert(account, state, actions, onConsole)
            ActionFailures(account, state, actions)
            Limits(account, now, calm = engineHasRoom(engine))
            if (state.canManage) Actions(engine.engine, account, state, actions)
            FactList {
                Now(engine, account, now)
                SignIn(account, now, explained = repair)
            }
            ManageNote(state.manage)
        }
        SnackbarHost(snackbar)
    }
}

@Composable
private fun SheetHead(engine: EngineAccounts, account: Account, state: QuotasUiState, actions: AccountActions, onConsole: () -> Unit, onDismiss: () -> Unit) {
    // Both buttons stand on the name's first line; the glyph of the last one ends where the text does. The content's top
    // padding is larger than the offset, so the scroll area does not cut off their upper edge.
    val onLine = Modifier.offset(y = -(Space.s2 + Space.half))
    Row {
        EngineLogo(Engine.of(engine.engine), Modifier.padding(top = 2.dp), size = Size.Icon)
        Column(Modifier.weight(1f).padding(start = Space.s3), verticalArrangement = Arrangement.spacedBy(Space.half)) {
            Text(accountNameText(account), Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge)
            val email = account.email?.takeIf { it.isNotBlank() && it != accountNameText(account) }
            Text(listOfNotNull(engineName(engine.engine), email).joinToString(" · "), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        AccountMenu(engine.engine, account, state, actions, "sheet-menu", onConsole, onLine.offset(x = Space.s3))
        IconButton(onDismiss, onLine.offset(x = Space.s3).size(Size.TouchMin).testTag("sheet-close")) {
            Icon(AppIcons.Close, stringResource(R.string.action_close), Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

/** Moving work onto this account and taking it out of use: one tap from the row, never hidden in the menu. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun Actions(engine: String, account: Account, state: QuotasUiState, actions: AccountActions) {
    val enabled = !state.busy(account.id)
    val draining = account.drain?.let { it.phase != "ended" } == true
    val button = @Composable { label: Int, tag: String, run: () -> Unit -> SecondaryButton(run, Modifier.testTag(tag), enabled = enabled) { Text(stringResource(label)) } }
    FlowRow(horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
        if (draining) button(R.string.quotas_action_drain_stop, "act-stop-drain") { actions.openDialog(AccountDialogKind.StopDrain, engine, account.id) }
        if (account.drainMaxPercent != null) button(if (draining) R.string.quotas_action_drain_change else R.string.quotas_action_drain, "act-drain") { actions.openDialog(AccountDialogKind.Drain, engine, account.id) }
        when (account.state) {
            "enabled" -> button(R.string.quotas_action_pause, "act-pause") { actions.openDialog(AccountDialogKind.Pause, engine, account.id) }
            "paused" -> button(R.string.quotas_action_resume, "act-resume") { actions.resume(account.id) }
        }
    }
}

/** A sign-in only somebody can repair stands on top, with what happened and the way to repair it. */
@Composable
private fun SignInAlert(account: Account, state: QuotasUiState, actions: AccountActions, onConsole: () -> Unit) {
    val code = account.login?.code ?: LoginCode.Unknown
    val tone = loginTone(account.login).status().let { if (it == StatusTone.Neutral) StatusTone.Attention else it }
    Notice(stringResource(loginLabel(code)), tone, Modifier.testTag("sign-in-alert"), loginDetailText(account)) {
        PrimaryButton(onConsole, Modifier.testTag("sign-in-console")) { Text(stringResource(R.string.quotas_sign_in_console)) }
        if (state.canManage) SecondaryButton({ actions.verify(account.id) }, Modifier.testTag("sign-in-verify"), enabled = !state.busy(account.id)) {
            Text(stringResource(if (state.verifying(account.id)) R.string.quotas_action_verifying else R.string.quotas_action_verify))
        }
    }
}

@Composable
private fun loginDetailText(account: Account): String? {
    val code = account.login?.code ?: LoginCode.Unknown
    val host = account.login?.rejectedHost?.takeIf { it.isNotBlank() }
    return if (code == LoginCode.Rejected && host != null) stringResource(R.string.quotas_login_detail_rejected_on, host) else loginDetail(code)?.let { stringResource(it) }
}

/** Every window with its reset, how old the reading is, and a word about a full account that others cover for. */
@Composable
private fun Limits(account: Account, now: Long, calm: Boolean) {
    if (account.unlimited) { FactValue(stringResource(R.string.quotas_unlimited)); return }
    val (short, long) = rowWindows(account)
    val windows = listOfNotNull(short, long) + extraWindows(account)
    if (windows.isEmpty()) { FactNote(stringResource(noteText(account.note) ?: R.string.quotas_note_no_reading)); return }
    // Read together, said once: the age of the reading stands under the last bar unless the bars differ in it.
    val ages = windows.map { window -> readingAge(window, now)?.takeIf { windowReading(window, now) is WindowReading.Current }?.let { ageText(it) } }
    val age = ages.distinct().singleOrNull()
    Column(verticalArrangement = Arrangement.spacedBy(Space.s4)) {
        windows.forEachIndexed { index, window -> SheetWindow(account, window, now, calm, age = ages[index].takeIf { age == null }) }
        val covered = account.nearQuota && account.poolCovered
        if (covered || age != null) Column(verticalArrangement = Arrangement.spacedBy(Space.half)) {
            if (covered) FactNote(stringResource(R.string.quotas_near_covered))
            if (age != null) FactNote(stringResource(R.string.quotas_window_read_ago, age))
        }
    }
}

/** One window with its reset both ways: "Resets in 2 h · 30 Nov 2026, 12:00". */
@Composable
private fun SheetWindow(account: Account, window: UsageWindow, now: Long, calm: Boolean, age: String?) {
    val reading = windowReading(window, now)
    val reset = epochMillis(window.resetsAt)?.let { at ->
        val relative = RelativeTime.between(now, at)
        if (relative.past) null else stringResource(R.string.quotas_window_resets_at, stringResource(R.string.quotas_reset_in, durationText(relative)), fullTimeText(at))
    }
    Column(verticalArrangement = Arrangement.spacedBy(Space.half)) {
        WindowMeter(window, now, reset = reset, calm = calm, elapsed = elapsedFraction(account, window, now))
        if (reading is WindowReading.ResetPassed) FactNote(stringResource(R.string.quotas_window_last_reading, percentText(reading.lastPercent)))
        if (age != null) FactNote(stringResource(R.string.quotas_window_read_ago, age))
    }
}

/** What it is doing, on which hosts, and for a limit or a drain what that means and until when. */
@Composable
private fun Now(engine: EngineAccounts, account: Account, now: Long) {
    val usage = account.usage?.takeIf { it.code != UsageCode.Unknown }
    val count = account.sessions?.count ?: 0
    val hosts = account.sessions?.hosts.orEmpty() + if (account.sessions?.runner == true) listOf(stringResource(R.string.quotas_sessions_runner)) else emptyList()
    Fact(stringResource(R.string.quotas_sheet_now)) {
        FactValue(usage?.let { usageText(it, now, sessions = count) } ?: stringResource(R.string.quotas_idle), Modifier.testTag("usage-now"))
        when {
            hosts.isEmpty() -> Unit
            usage?.code == UsageCode.Active && count > 0 -> FactNote(hosts.joinToString(", "), Modifier.testTag("usage-hosts"))
            count > 0 -> FactNote(pluralStringResource(R.plurals.quotas_sessions_on, count, count, hosts.joinToString(", ")), Modifier.testTag("usage-hosts"))
        }
        if (usage != null && usage.code != UsageCode.Active) UsageDetail(engine, usage, now)
    }
}

@Composable
private fun ColumnScope.UsageDetail(engine: EngineAccounts, usage: AccountUsage, now: Long) {
    val target = usage.targetPercent?.let { percentText(it) } ?: stringResource(R.string.quotas_no_reading)
    val text = when (usage.code) {
        UsageCode.CooldownCeiling -> engine.ceilingPercent?.let { stringResource(R.string.quotas_usage_detail_cooldown_ceiling, percentText(it)) }
            ?: stringResource(R.string.quotas_usage_detail_cooldown_ceiling_plain)
        UsageCode.Draining -> stringResource(R.string.quotas_usage_detail_draining, target, usage.weeklyPercent?.let { percentText(it) } ?: stringResource(R.string.quotas_no_reading_a11y))
        UsageCode.DrainWaiting -> stringResource(R.string.quotas_usage_detail_drain_waiting, target)
        UsageCode.DrainQueued -> stringResource(R.string.quotas_usage_detail_drain_queued, target)
        else -> usageDetail(usage.code)?.let { stringResource(it) }
    }
    if (text != null) FactNote(text, Modifier.testTag("usage-detail"))
    epochMillis(usage.until)?.let { until ->
        val label = when (usage.code) {
            UsageCode.Draining -> R.string.quotas_time_ends
            UsageCode.DrainDone -> R.string.quotas_time_done
            UsageCode.CooldownRefused, UsageCode.CooldownCeiling -> R.string.quotas_time_resets
            else -> R.string.quotas_time_back
        }
        FactNote(stringResource(label, timeWithRelative(until, now)), Modifier.testTag("usage-until"))
    }
}

/** The sign-in: whether it works, when it was checked and how long it lasts. [explained]: the box on top says what is wrong. */
@Composable
private fun SignIn(account: Account, now: Long, explained: Boolean) {
    val login = account.login
    val code = login?.code ?: LoginCode.Unknown
    val tone = loginTone(login).status()
    Fact(stringResource(R.string.quotas_sheet_login)) {
        if (code == LoginCode.Ok || tone == StatusTone.Neutral) FactValue(stringResource(if (code == LoginCode.Ok) R.string.quotas_pool_ok else loginLabel(code)))
        else StatusWord(stringResource(loginLabel(code)), tone, maxLines = 3)
        if (!explained && code != LoginCode.Ok) loginDetailText(account)?.let { FactNote(it, Modifier.testTag("login-detail")) }
        if (login?.proofGap == true) FactNote(stringResource(R.string.quotas_proof_gap, stringResource(proofGapText(login.proofGapCode))))
        epochMillis(login?.checkedAt)?.let { FactNote(stringResource(R.string.quotas_checked_at, stringResource(R.string.quotas_ago, durationText(RelativeTime.between(now, it))))) }
        epochMillis(login?.accessExpiresAt)?.let { FactNote(stringResource(if (it <= now) R.string.quotas_access_expired else R.string.quotas_access_expires, fullTimeText(it))) }
    }
}

/** Why the menu has no actions; with the right and a connection there is nothing to say. */
@Composable
private fun ManageNote(manage: ManageState) {
    val text = when (manage) {
        ManageState.Allowed -> return
        ManageState.NoPermission -> R.string.quotas_sheet_read_only_permission
        ManageState.NoServerSupport -> R.string.quotas_sheet_read_only_server
        ManageState.Offline -> R.string.quotas_sheet_read_only_offline
    }
    FactNote(stringResource(text), Modifier.testTag("manage-note"))
}

/** "16:40 (in 1 h 20 m)" / "Thu, 4 Dec 2026, 11:00 (2 h ago)". */
@Composable
private fun timeWithRelative(epochMs: Long, now: Long): String {
    val relative = RelativeTime.between(now, epochMs)
    val words = if (relative.past) stringResource(R.string.quotas_ago, durationText(relative)) else stringResource(R.string.quotas_reset_in, durationText(relative))
    return stringResource(R.string.quotas_time_with_relative, fullTimeText(epochMs), words)
}

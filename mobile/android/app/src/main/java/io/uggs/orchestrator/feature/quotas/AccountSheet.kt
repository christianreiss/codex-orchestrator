package io.uggs.orchestrator.feature.quotas

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.dp
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.model.Account
import io.uggs.orchestrator.core.model.EngineAccounts
import io.uggs.orchestrator.core.model.LoginCode
import io.uggs.orchestrator.core.model.UsageCode
import io.uggs.orchestrator.core.model.UsageWindow
import io.uggs.orchestrator.core.time.RelativeTime
import io.uggs.orchestrator.core.time.epochMillis
import io.uggs.orchestrator.domain.engineHasRoom
import io.uggs.orchestrator.domain.WindowReading
import io.uggs.orchestrator.domain.accountName
import io.uggs.orchestrator.domain.extraWindows
import io.uggs.orchestrator.domain.readingAge
import io.uggs.orchestrator.domain.rowWindows
import io.uggs.orchestrator.domain.scopesOf
import io.uggs.orchestrator.domain.windowReading
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppSheet
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.EngineLogo
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.StatusWord
import io.uggs.orchestrator.ui.components.RING_MAX_FONT_SCALE
import io.uggs.orchestrator.ui.components.color
import io.uggs.orchestrator.ui.components.glyphSize
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space

/**
 * The account detail sheet: login sentence and proof gap, what the account is doing, sessions and
 * scopes, every window with absolute and relative reset, Kimi's month totals, the pace mark, "Open in console".
 * With `auth.manage` on a server that supports it (operator decision 2026-12-11, superseding the read-only
 * rule) it also drains, pauses, verifies and sets limits; sign-in, rename, remove, pool policy and
 * scope switches stay in the console, which the read-only note says. The sheet scrolls itself; it always shows
 * the latest data of [account]. [snackbar] shows the results here, because the screen's own host sits under
 * the sheet.
 */
@OptIn(ExperimentalLayoutApi::class)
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
    val largeText = LocalDensity.current.fontScale > 1.15f
    AppSheet(onDismiss, Modifier.testTag("account-sheet")) {
        // The details scroll; the note, the actions and "Open in console" stay pinned below them, so they are
        // never hidden under the fold of a long sheet (tablet landscape, font scale 2.0).
        Column(
            Modifier.weight(1f, fill = false).fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = Space.s6).padding(bottom = Space.s4),
            verticalArrangement = Arrangement.spacedBy(Space.s5),
        ) {
            SheetTitle(engine, account, now)
            Section(R.string.quotas_sheet_login) { LoginSection(account, now) }
            Section(R.string.quotas_sheet_usage) { UsageSection(engine, account, now) }
            Section(R.string.quotas_sheet_sessions) { SessionsSection(engine, account) }
            Section(R.string.quotas_sheet_windows) { WindowsSection(account, now, calm = engineHasRoom(engine), accent = Engine.of(engine.engine).color()) }
            account.paceMark?.let { mark -> Section(R.string.quotas_sheet_pace) { PaceMark(mark, account.paceMarkKind) } }
            // Large text: only "Open in console" stays pinned; the note and the account actions scroll with the details.
            if (largeText) { ManageNote(state.manage); if (state.canManage) AccountActionButtons(engine.engine, account, state, actions) }
        }
        HorizontalDivider()
        Column(Modifier.fillMaxWidth().padding(horizontal = Space.s6).padding(top = Space.s3), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
            SnackbarHost(snackbar)
            if (!largeText) { ManageNote(state.manage); if (state.canManage) AccountActionButtons(engine.engine, account, state, actions) }
            FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(Space.s2, Alignment.End), verticalArrangement = Arrangement.spacedBy(Space.s1), itemVerticalAlignment = Alignment.CenterVertically) {
                TextButton(onDismiss, Modifier.heightIn(min = Size.TouchMin).testTag("sheet-close")) { Text(stringResource(R.string.quotas_sheet_close)) }
                Button(onConsole, Modifier.heightIn(min = Size.TouchMin).testTag("open-console")) {
                    Icon(AppIcons.OpenExternal, null, Modifier.size(Size.IconSmall))
                    Spacer(Modifier.size(Space.s2))
                    Text(stringResource(R.string.quotas_open_console))
                }
            }
        }
    }
}

/** What stays in the console, and when the actions are missing, why. */
@Composable
private fun ManageNote(manage: ManageState) {
    val text = when (manage) {
        ManageState.Allowed -> R.string.quotas_sheet_read_only
        ManageState.NoPermission -> R.string.quotas_sheet_read_only_permission
        ManageState.NoServerSupport -> R.string.quotas_sheet_read_only_server
        ManageState.Offline -> R.string.quotas_sheet_read_only_offline
    }
    Text(stringResource(text), Modifier.testTag("manage-note"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

/** Drain, pause, verify and limits of one account; every button waits while one of its actions runs. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AccountActionButtons(engine: String, account: Account, state: QuotasUiState, actions: AccountActions) {
    val idle = !state.busy(account.id)
    val draining = account.drain?.let { it.phase != "ended" } == true
    val verifying = state.actions["verify:${account.id}"] == AccountAction.Running
    val button = Modifier.heightIn(min = Size.TouchMin)
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(Space.s1)) {
        FlowRow(Modifier.fillMaxWidth().testTag("account-actions"), horizontalArrangement = Arrangement.spacedBy(Space.s1), verticalArrangement = Arrangement.spacedBy(Space.s1), itemVerticalAlignment = Alignment.CenterVertically) {
            if (account.drainMaxPercent != null) TextButton({ actions.openDialog(AccountDialogKind.Drain, engine, account.id) }, button.testTag("act-drain"), enabled = idle) {
                Text(stringResource(if (draining) R.string.quotas_action_drain_change else R.string.quotas_action_drain))
            }
            if (draining) TextButton({ actions.openDialog(AccountDialogKind.StopDrain, engine, account.id) }, button.testTag("act-stop-drain"), enabled = idle) {
                Text(stringResource(R.string.quotas_action_drain_stop))
            }
            when (account.state) {
                "enabled" -> TextButton({ actions.openDialog(AccountDialogKind.Pause, engine, account.id) }, button.testTag("act-pause"), enabled = idle) { Text(stringResource(R.string.quotas_action_pause)) }
                "paused" -> TextButton({ actions.resume(account.id) }, button.testTag("act-resume"), enabled = idle) { Text(stringResource(R.string.quotas_action_resume)) }
            }
            TextButton({ actions.verify(account.id) }, button.testTag("act-verify"), enabled = idle) {
                if (verifying) CircularProgressIndicator(Modifier.size(Size.IconSmall), strokeWidth = 2.dp)
                Text(stringResource(if (verifying) R.string.quotas_action_verifying else R.string.quotas_action_verify), Modifier.padding(start = if (verifying) Space.s2 else 0.dp))
            }
            TextButton({ actions.openDialog(AccountDialogKind.Limits, engine, account.id) }, button.testTag("act-limits"), enabled = idle) { Text(stringResource(R.string.quotas_action_limits)) }
        }
        // A failure of an action without a dialog (Resume, Verify) stays here until the next attempt or "Dismiss".
        listOf("resume", "verify").forEach { verb ->
            val failed = state.actions["$verb:${account.id}"] as? AccountAction.Failed ?: return@forEach
            Row(Modifier.fillMaxWidth().testTag("act-failed:$verb"), verticalAlignment = Alignment.CenterVertically) {
                Text(stringResource(R.string.quotas_action_failed, accountActionErrorText(failed.error)), Modifier.weight(1f), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                TextButton({ actions.dismissFailure("$verb:${account.id}") }, button) { Text(stringResource(R.string.quotas_action_dismiss)) }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SheetTitle(engine: EngineAccounts, account: Account, now: Long) {
    val kind = Engine.of(engine.engine)
    Column(verticalArrangement = Arrangement.spacedBy(Space.s2)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
            EngineLogo(kind, size = Size.Icon, tint = kind.color())
            Text(accountNameText(account), Modifier.weight(1f).semantics { heading() }, style = MaterialTheme.typography.titleLarge)
        }
        val sub = listOfNotNull(engineName(engine.engine), account.email?.takeIf { it != accountNameText(account) }).joinToString(" · ")
        Text(sub, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s1), itemVerticalAlignment = Alignment.CenterVertically) {
            LoginStatus(account)
            account.usage?.let { UsageStatus(it, now, sessions = account.sessions?.count ?: 0) }
        }
    }
}

@Composable
private fun Section(title: Int, content: @Composable () -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(Space.s2)) {
        Text(stringResource(title), Modifier.semantics { heading() }, style = MaterialTheme.typography.titleSmall)
        content()
    }
}

@Composable
private fun Body(text: String, modifier: Modifier = Modifier) = Text(text, modifier, style = MaterialTheme.typography.bodyMedium)

@Composable
private fun Muted(text: String, modifier: Modifier = Modifier) =
    Text(text, modifier, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)

/** "16:40 (in 1 h 20 m)" / "Thu, 4 Dec 2026, 11:00 (2 h ago)". */
@Composable
private fun timeWithRelative(epochMs: Long, now: Long): String {
    val relative = RelativeTime.between(now, epochMs)
    val words = if (relative.past) stringResource(R.string.quotas_ago, durationText(relative)) else stringResource(R.string.quotas_reset_in, durationText(relative))
    return stringResource(R.string.quotas_time_with_relative, fullTimeText(epochMs), words)
}

@Composable
private fun LoginSection(account: Account, now: Long) {
    val login = account.login
    val code = login?.code ?: LoginCode.Unknown
    val rejectedHost = login?.rejectedHost?.takeIf { it.isNotBlank() }
    val detail = if (code == LoginCode.Rejected && rejectedHost != null) stringResource(R.string.quotas_login_detail_rejected_on, rejectedHost)
    else loginDetail(code)?.let { stringResource(it) }
    if (detail != null) Body(detail, Modifier.testTag("login-detail"))
    if (login?.proofGap == true) Body(stringResource(R.string.quotas_proof_gap, stringResource(proofGapText(login.proofGapCode))))
    epochMillis(login?.checkedAt)?.let { Muted(stringResource(R.string.quotas_checked_at, timeWithRelative(it, now))) }
    epochMillis(login?.accessExpiresAt)?.let {
        Muted(stringResource(if (it <= now) R.string.quotas_access_expired else R.string.quotas_access_expires, timeWithRelative(it, now)))
    }
}

@Composable
private fun UsageSection(engine: EngineAccounts, account: Account, now: Long) {
    val usage = account.usage
    if (usage == null) { Body(stringResource(R.string.quotas_usage_detail_idle)); return }
    val target = usage.targetPercent?.let { percentText(it) } ?: stringResource(R.string.quotas_no_reading)
    val text = when (usage.code) {
        UsageCode.CooldownCeiling -> engine.ceilingPercent?.let { stringResource(R.string.quotas_usage_detail_cooldown_ceiling, percentText(it)) }
            ?: stringResource(R.string.quotas_usage_detail_cooldown_ceiling_plain)
        UsageCode.Draining -> stringResource(R.string.quotas_usage_detail_draining, target, usage.weeklyPercent?.let { percentText(it) } ?: stringResource(R.string.quotas_no_reading_a11y))
        UsageCode.DrainWaiting -> stringResource(R.string.quotas_usage_detail_drain_waiting, target)
        UsageCode.DrainQueued -> stringResource(R.string.quotas_usage_detail_drain_queued, target)
        else -> usageDetail(usage.code)?.let { stringResource(it) }
    }
    if (text != null) Body(text, Modifier.testTag("usage-detail"))
    epochMillis(usage.until)?.let { until ->
        val label = when (usage.code) {
            UsageCode.Draining -> R.string.quotas_time_ends
            UsageCode.DrainDone -> R.string.quotas_time_done
            UsageCode.CooldownRefused, UsageCode.CooldownCeiling -> R.string.quotas_time_resets
            else -> R.string.quotas_time_back
        }
        Muted(stringResource(label, timeWithRelative(until, now)), Modifier.testTag("usage-until"))
    }
}

@Composable
private fun SessionsSection(engine: EngineAccounts, account: Account) {
    val sessions = account.sessions
    val where = buildList {
        addAll(sessions?.hosts.orEmpty())
        if (sessions?.runner == true) add(stringResource(R.string.quotas_sessions_runner))
    }
    val count = sessions?.count ?: 0
    if (count == 0) Body(stringResource(R.string.quotas_sessions_none))
    else if (where.isEmpty()) Body(pluralStringResource(R.plurals.quotas_sessions_count, count, count))
    else Body(pluralStringResource(R.plurals.quotas_sessions_on, count, count, where.joinToString(", ")))
    val unnamed = stringResource(R.string.quotas_account_unnamed)
    val names = engine.accounts.associate { it.id to accountName(it, unnamed) }
    scopesOf(engine, account).forEach { scope ->
        val host = scope.hostShortName ?: stringResource(R.string.quotas_host_unknown)
        val line = when {
            scope.pendingSwitchAccountId == account.id -> stringResource(R.string.quotas_scope_switching_here, host)
            scope.pendingSwitchAccountId != null -> stringResource(R.string.quotas_scope_switching_to, host, names[scope.pendingSwitchAccountId] ?: stringResource(R.string.quotas_account_other))
            else -> "$host · " + (boundReason(scope.boundReason)?.let { stringResource(it) } ?: stringResource(R.string.quotas_bound_other))
        }
        Muted(line, Modifier.testTag("scope:${scope.id}"))
    }
}

@Composable
private fun WindowsSection(account: Account, now: Long, calm: Boolean, accent: Color) {
    if (account.unlimited) { StatusWord(stringResource(R.string.quotas_unlimited), StatusTone.Ok, icon = AppIcons.Check); return }
    // The hero ring above the exact bars: the account at a glance, then every window with its absolute reset.
    if (hasRing(account) && LocalDensity.current.fontScale <= RING_MAX_FONT_SCALE) {
        Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
            AccountRing(account, now, calm, accent, glyphSize(Size.RingHero), MaterialTheme.typography.headlineSmall, Modifier.testTag("sheet-ring"))
        }
    }
    val (short, long) = rowWindows(account)
    val windows = listOfNotNull(short, long) + extraWindows(account)
    if (windows.isEmpty()) {
        Body(noteText(account.note)?.let { stringResource(it) } ?: stringResource(R.string.quotas_note_no_reading))
        return
    }
    windows.forEach { window -> SheetWindow(window, now, calm, accent) }
}

@Composable
private fun SheetWindow(window: UsageWindow, now: Long, calm: Boolean, accent: Color) {
    Column(verticalArrangement = Arrangement.spacedBy(Space.s1)) {
        // The line below states the reset absolute and relative, so the meter does not repeat it.
        WindowMeter(window, now, showReset = false, calm = calm, accent = accent)
        epochMillis(window.resetsAt)?.let { at ->
            val relative = RelativeTime.between(now, at)
            val words = if (relative.past) stringResource(R.string.quotas_reset_passed) else stringResource(R.string.quotas_reset_in, durationText(relative))
            Muted(stringResource(R.string.quotas_window_resets_at, fullTimeText(at), words))
        }
        when (val reading = windowReading(window, now)) {
            is WindowReading.ResetPassed -> Muted(stringResource(R.string.quotas_window_last_reading, percentText(reading.lastPercent)))
            is WindowReading.Current -> readingAge(window, now)?.let { Muted(stringResource(R.string.quotas_window_read_ago, ageText(it))) }
            else -> Unit
        }
    }
}

@Composable
private fun PaceMark(mark: Double, kind: String?) {
    val points = kotlin.math.abs(kotlin.math.round(mark)).toInt()
    val text = when {
        kind == "on_pace" || points == 0 -> stringResource(R.string.quotas_pace_mark_on)
        kind == "behind" || (kind != "ahead" && mark < 0) -> pluralStringResource(R.plurals.quotas_pace_mark_behind, points, points)
        else -> pluralStringResource(R.plurals.quotas_pace_mark_ahead, points, points)
    }
    Body(text, Modifier.testTag("pace-mark"))
}

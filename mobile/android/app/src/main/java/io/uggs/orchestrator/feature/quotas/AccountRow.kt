package io.uggs.orchestrator.feature.quotas

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.model.Account
import io.uggs.orchestrator.core.model.AccountUsage
import io.uggs.orchestrator.core.model.LoginCode
import io.uggs.orchestrator.core.model.UsageCode
import io.uggs.orchestrator.core.model.UsageLevel as ServerLevel
import io.uggs.orchestrator.core.model.UsageWindow
import io.uggs.orchestrator.core.time.epochMillis
import io.uggs.orchestrator.domain.ResetDisplay
import io.uggs.orchestrator.domain.WindowReading
import io.uggs.orchestrator.domain.barLevel
import io.uggs.orchestrator.domain.elapsedFraction
import io.uggs.orchestrator.domain.loginTone
import io.uggs.orchestrator.domain.resetDisplay
import io.uggs.orchestrator.domain.rowWindows
import io.uggs.orchestrator.domain.windowLabel
import io.uggs.orchestrator.domain.windowReading
import io.uggs.orchestrator.ui.components.DotState
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.StatusDot
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.StatusWord
import io.uggs.orchestrator.ui.components.UsageLevel
import io.uggs.orchestrator.ui.components.UsageMeter
import io.uggs.orchestrator.ui.components.WindowClass
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space

/**
 * One account, as on the console: its name, below it what it is doing now, and one bar per window; a line parts it from the
 * next. A sign-in that works says nothing (operator rule C1); one that does not stands first. The whole row opens the
 * account, its menu acts on it.
 */
@Composable
internal fun AccountRow(engine: String, account: Account, state: QuotasUiState, actions: AccountActions, calm: Boolean, onOpen: () -> Unit, onConsole: () -> Unit, modifier: Modifier = Modifier) {
    val wide = Layout.windowClass != WindowClass.Compact && !Layout.largeText
    val now = state.now
    val menu = @Composable { place: Modifier -> if (state.canManage) AccountMenu(engine, account, state, actions, "account-menu:${account.id}", onConsole, place) }
    // The menu's glyph ends on the gutter, its touch area reaches past it.
    val atEdge = Modifier.offset(x = Space.s3)
    Column(
        modifier.fillMaxWidth().testTag("account:${account.id}").clickable(role = Role.Button, onClick = onOpen).heightIn(min = Size.RowMin).padding(horizontal = Layout.gutter, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(Space.s3),
    ) {
        if (wide) Row(horizontalArrangement = Arrangement.spacedBy(Space.s6)) {
            AccountHead(account, now, state.verifying(account.id), Modifier.width(220.dp))
            Box(Modifier.weight(1f)) { AccountWindows(account, now, calm) }
            menu(atEdge.offset(y = -Space.s2))
        } else {
            Row(horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                AccountHead(account, now, state.verifying(account.id), Modifier.weight(1f))
                menu(atEdge)
            }
            AccountWindows(account, now, calm)
        }
        ActionFailures(account, state, actions)
    }
}

@Composable
private fun AccountHead(account: Account, now: Long, verifying: Boolean, modifier: Modifier) {
    Column(modifier, verticalArrangement = Arrangement.spacedBy(Space.half)) {
        Text(accountNameText(account), style = MaterialTheme.typography.titleSmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
        AccountStateLine(account, now, verifying)
    }
}

/** What of an account's sign-in belongs in its state line; what its usage already says ("In use", "At limit") does not. */
internal fun shownLogin(account: Account): LoginCode? {
    val code = account.login?.code ?: LoginCode.Unknown
    val usage = account.usage?.code
    return code.takeUnless {
        it == LoginCode.Ok || it == LoginCode.InUse || (it == LoginCode.Limit && (usage == UsageCode.CooldownRefused || usage == UsageCode.CooldownCeiling))
    }
}

/** "● In use · 2 sessions", "Not in use", "At limit · back 16:40"; a sign-in that needs somebody stands before it, in its tone. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun AccountStateLine(account: Account, now: Long, verifying: Boolean, modifier: Modifier = Modifier) {
    val login = shownLogin(account)
    // A code this app does not know says nothing here; the console still names it.
    val usage = account.usage?.takeIf { it.code != UsageCode.Unknown }
    FlowRow(modifier, horizontalArrangement = Arrangement.spacedBy(Space.s2), itemVerticalAlignment = Alignment.CenterVertically) {
        if (verifying) { StateText(stringResource(R.string.quotas_action_verifying), Modifier.testTag("verifying:${account.id}")); return@FlowRow }
        if (login != null) {
            val tone = loginTone(account.login).status()
            val tagged = Modifier.testTag("login:${account.id}")
            if (tone == StatusTone.Neutral) StateText(stringResource(loginLabel(login)), tagged)
            else StatusWord(stringResource(loginLabel(login)), tone, tagged, maxLines = 3)
        }
        if (usage != null) Row(Modifier.testTag("usage:${usage.code.wire}"), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s1 + Space.half)) {
            if (usage.code == UsageCode.Active) StatusDot(DotState.On)
            StateText(usageText(usage, now, sessions = account.sessions?.count ?: 0))
        } else if (login == null) StateText(stringResource(R.string.quotas_idle))
    }
}

@Composable
private fun StateText(text: String, modifier: Modifier = Modifier) =
    Text(text, modifier, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)

/** What an account is doing now, in words: "In use · 3 sessions" ([sessions]), "At limit · back 16:40", "Draining → 80%". */
@Composable
fun usageText(usage: AccountUsage, now: Long, sessions: Int = 0): String {
    val until = epochMillis(usage.until)?.takeIf { it > now }
    return when (usage.code) {
        UsageCode.Active ->
            if (sessions > 0) pluralStringResource(usageInUse(), sessions, sessions) else stringResource(usageLabel(usage.code))
        UsageCode.CooldownRefused, UsageCode.CooldownCeiling ->
            if (until != null) stringResource(R.string.quotas_usage_cooldown_back, whenText(until, now)) else stringResource(R.string.quotas_usage_cooldown)
        UsageCode.Draining ->
            usage.targetPercent?.let { stringResource(R.string.quotas_usage_draining_to, percentText(it)) } ?: stringResource(R.string.quotas_usage_draining)
        UsageCode.DrainWaiting ->
            if (until != null) stringResource(R.string.quotas_usage_draining_back, whenText(until, now)) else stringResource(R.string.quotas_usage_draining)
        else -> stringResource(usageLabel(usage.code))
    }
}

/** An account's windows: stacked on phones, side by side on wide windows at normal text size. [calm]: another account of the engine has room. */
@Composable
fun AccountWindows(account: Account, now: Long, calm: Boolean = false) {
    if (account.unlimited) {
        StatusWord(stringResource(R.string.quotas_unlimited), StatusTone.Neutral, Modifier.testTag("unlimited:${account.id}"), icon = null)
        return
    }
    val (short, long) = rowWindows(account)
    val windows = listOfNotNull(short, long)
    if (windows.isEmpty()) {
        noteText(account.note)?.let { Text(stringResource(it), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        return
    }
    val meter = @Composable { window: UsageWindow, modifier: Modifier -> WindowMeter(window, now, modifier, calm = calm, elapsed = elapsedFraction(account, window, now)) }
    if (Layout.windowClass != WindowClass.Compact && !Layout.largeText && windows.size == 2) {
        Row(horizontalArrangement = Arrangement.spacedBy(Space.s6)) { windows.forEach { meter(it, Modifier.weight(1f)) } }
    } else {
        Column(verticalArrangement = Arrangement.spacedBy(Space.s3)) { windows.forEach { meter(it, Modifier) } }
    }
}

/**
 * The bar colour by consequence (console `quota_colour`): [calm] (another account of the engine has room) keeps a
 * high reading in the calm primary; otherwise the server's level, the console thresholds only when it sends none.
 */
fun meterLevel(window: UsageWindow, now: Long, calm: Boolean = false): UsageLevel = serverMeterLevel(window, now).let {
    if (calm && (it == UsageLevel.Warning || it == UsageLevel.Danger)) UsageLevel.Ok else it
}

private fun serverMeterLevel(window: UsageWindow, now: Long): UsageLevel = when (barLevel(window, now)) {
    ServerLevel.Ok -> UsageLevel.Ok
    ServerLevel.Warn -> UsageLevel.Warning
    ServerLevel.Critical -> UsageLevel.Danger
    ServerLevel.None -> UsageLevel.Unknown
    ServerLevel.Unknown -> when (val reading = windowReading(window, now)) {
        is WindowReading.Current -> fallbackLevel(reading.percent)
        is WindowReading.Stale -> fallbackLevel(reading.percent)
        else -> UsageLevel.Unknown
    }
}

private fun fallbackLevel(percent: Double) = when {
    percent >= 95 -> UsageLevel.Danger
    percent >= 80 -> UsageLevel.Warning
    else -> UsageLevel.Ok
}

/** The words of one window. */
private class WindowParts(
    val label: String, val percent: String, val fraction: Float?, val reset: String?,
    val caption: String?, val stale: Boolean, val description: String,
)

@Composable
private fun windowParts(window: UsageWindow, now: Long, given: String?): WindowParts {
    val label = windowLabelText(windowLabel(window))
    val reading = windowReading(window, now)
    val percent = when (reading) {
        is WindowReading.Current -> percentText(reading.percent)
        is WindowReading.Stale -> percentText(reading.percent)
        else -> stringResource(R.string.quotas_no_reading)
    }
    val spokenPercent = if (reading is WindowReading.Current || reading is WindowReading.Stale) percent else stringResource(R.string.quotas_no_reading_a11y)
    val fraction = when (reading) {
        is WindowReading.Current -> (reading.percent / 100).toFloat()
        is WindowReading.Stale -> (reading.percent / 100).toFloat()
        else -> null
    }
    // Relative, as on the console: "in 1 h 20 m", "in 6 d 6 h". The sheet adds the date.
    val time = when (val display = resetDisplay(window, now)) {
        is ResetDisplay.In -> stringResource(R.string.quotas_time_resets, stringResource(R.string.quotas_reset_in, durationText(display.time)))
        ResetDisplay.Passed -> if (reading is WindowReading.ResetPassed) null else stringResource(R.string.quotas_reset_passed)
        null -> null
    }
    val caption = when (reading) {
        is WindowReading.Stale -> reading.age?.let { stringResource(R.string.quotas_last_known, ageText(it)) } ?: stringResource(R.string.quotas_last_known_plain)
        is WindowReading.ResetPassed -> stringResource(R.string.quotas_reset_passed_caption)
        else -> null
    }
    val reset = given ?: time
    return WindowParts(label, percent, fraction, reset, caption, reading is WindowReading.Stale, listOfNotNull(label, spokenPercent, reset).joinToString(", "))
}

/** One window: its name and percentage, when it comes back ([reset] in the sheet's own words), the bar, and "last known · 43 h ago" or "reset passed" under it. */
@Composable
fun WindowMeter(window: UsageWindow, now: Long, modifier: Modifier = Modifier, reset: String? = null, calm: Boolean = false, elapsed: Float? = null) {
    val parts = windowParts(window, now, reset)
    Column(modifier.testTag("window:${window.slot}"), verticalArrangement = Arrangement.spacedBy(Space.half)) {
        UsageMeter(
            parts.label, parts.percent, parts.fraction, meterLevel(window, now, calm), reset = parts.reset, description = parts.description,
            // An old reading is drawn faded next to its "last known" caption.
            muted = parts.stale, elapsed = elapsed,
        )
        parts.caption?.let {
            Text(it, Modifier.testTag("caption:${window.slot}"), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

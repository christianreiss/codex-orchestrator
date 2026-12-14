package io.uggs.orchestrator.feature.quotas

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Size as GeometrySize
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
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
import io.uggs.orchestrator.domain.loginTone
import io.uggs.orchestrator.domain.resetDisplay
import io.uggs.orchestrator.domain.rowWindows
import io.uggs.orchestrator.domain.usageTone
import io.uggs.orchestrator.domain.windowLabel
import io.uggs.orchestrator.domain.windowReading
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.StatusChip
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.StatusWord
import io.uggs.orchestrator.ui.components.UsageLevel
import io.uggs.orchestrator.ui.components.UsageMeter
import io.uggs.orchestrator.ui.components.WindowClass
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space

/** Font scale up to which the two windows of a row sit side by side on a wide window. */
private const val SIDE_BY_SIDE_MAX_SCALE = 1.15f

/** Status chips of this tab wrap rather than end in an ellipsis (font scale 2.0 on a phone). */
const val CHIP_MAX_LINES = 3

/**
 * One account (`AccountQuotaRow`): name and the two-part status, then the short and long windows.
 * An account in use gets a 4 dp primary leading rail and the `surfaceContainerHigh` background.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun AccountQuotaRow(account: Account, now: Long, onClick: () -> Unit, modifier: Modifier = Modifier, calm: Boolean = false) {
    val primary = MaterialTheme.colorScheme.primary
    val high = MaterialTheme.colorScheme.surfaceContainerHigh
    val inUse = stringResource(R.string.quotas_in_use)
    Column(
        modifier
            .fillMaxWidth()
            .testTag("account:${account.id}")
            .drawBehind {
                if (account.inUse) {
                    drawRect(high)
                    drawRect(primary, size = GeometrySize(Size.InUseRail.toPx(), size.height))
                }
            }
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { if (account.inUse) stateDescription = inUse }
            .heightIn(min = Size.RowMin)
            .padding(start = Space.s4, end = Space.s4, top = Space.s3, bottom = Space.s3),
        verticalArrangement = Arrangement.spacedBy(Space.s2),
    ) {
        FlowRow(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(Space.s2),
            verticalArrangement = Arrangement.spacedBy(Space.s1),
            itemVerticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                accountNameText(account), Modifier.weight(1f).widthIn(min = 120.dp),
                style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
            LoginStatus(account)
            account.usage?.let { UsageStatus(it, now) }
        }
        AccountWindows(account, now, calm)
    }
}

/** The login half: a quiet "OK" word when the login is fine, a filled chip for anything else. */
@Composable
fun LoginStatus(account: Account, modifier: Modifier = Modifier) {
    val code = account.login?.code ?: LoginCode.Unknown
    val tone = loginTone(account.login).status()
    val label = stringResource(loginLabel(code))
    if (code == LoginCode.Ok) StatusWord(label, tone, modifier.testTag("login:${account.id}"))
    else StatusChip(label, tone, modifier.testTag("login:${account.id}"), maxLines = CHIP_MAX_LINES)
}

/**
 * The usage half: "Active", "Cooldown · back 16:40", "Draining → 80%", "Drain queued", "Drain done". A neutral state
 * (a cooldown ends by itself) is plain words; only a state with a tone gets a chip.
 */
@Composable
fun UsageStatus(usage: AccountUsage, now: Long, modifier: Modifier = Modifier) {
    val tone = usageTone(usage.code).status()
    val tagged = modifier.testTag("usage:${usage.code.wire.ifEmpty { "unknown" }}")
    // The chip wraps instead of cutting its only variable part, the time ("Cooldown · wieder ab 17:…").
    if (tone == StatusTone.Neutral) StatusWord(usageText(usage, now), tone, tagged, icon = usageIcon(usage.code), maxLines = CHIP_MAX_LINES)
    else StatusChip(usageText(usage, now), tone, tagged, icon = usageIcon(usage.code), maxLines = CHIP_MAX_LINES)
}

private fun usageIcon(code: UsageCode) = when (code) {
    UsageCode.CooldownRefused, UsageCode.CooldownCeiling, UsageCode.DrainWaiting -> AppIcons.Clock
    else -> null
}

@Composable
fun usageText(usage: AccountUsage, now: Long): String {
    val until = epochMillis(usage.until)?.takeIf { it > now }
    return when (usage.code) {
        UsageCode.CooldownRefused, UsageCode.CooldownCeiling ->
            if (until != null) stringResource(R.string.quotas_usage_cooldown_back, whenText(until, now)) else stringResource(R.string.quotas_usage_cooldown)
        UsageCode.Draining ->
            usage.targetPercent?.let { stringResource(R.string.quotas_usage_draining_to, percentText(it)) } ?: stringResource(R.string.quotas_usage_draining)
        UsageCode.DrainWaiting ->
            if (until != null) stringResource(R.string.quotas_usage_draining_back, whenText(until, now)) else stringResource(R.string.quotas_usage_draining)
        else -> stringResource(usageLabel(usage.code))
    }
}

/** The row's windows: stacked on phones, side by side on wide windows at normal text size. */
/** [calm]: another account of the engine has room, so a high reading is drawn in the calm primary. */
@Composable
fun AccountWindows(account: Account, now: Long, calm: Boolean = false) {
    if (account.unlimited) {
        StatusWord(stringResource(R.string.quotas_unlimited), StatusTone.Ok, Modifier.testTag("unlimited:${account.id}"), icon = AppIcons.Check)
        return
    }
    val (short, long) = rowWindows(account)
    val windows = listOfNotNull(short, long)
    if (windows.isEmpty()) {
        noteText(account.note)?.let { Text(stringResource(it), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        return
    }
    val sideBySide = Layout.windowClass != WindowClass.Compact && LocalDensity.current.fontScale <= SIDE_BY_SIDE_MAX_SCALE && windows.size == 2
    if (sideBySide) {
        Row(horizontalArrangement = Arrangement.spacedBy(Space.s6)) {
            windows.forEach { WindowMeter(it, now, Modifier.weight(1f), calm = calm) }
        }
    } else {
        Column(verticalArrangement = Arrangement.spacedBy(Space.s3)) { windows.forEach { WindowMeter(it, now, calm = calm) } }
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

/** One window: label, reset and percentage over an 8 dp bar, plus "last known · 43 h ago" or "reset passed". */
@Composable
fun WindowMeter(window: UsageWindow, now: Long, modifier: Modifier = Modifier, showReset: Boolean = true, calm: Boolean = false) {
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
    val reset = if (!showReset) null else when (val display = resetDisplay(window, now)) {
        is ResetDisplay.In -> stringResource(R.string.quotas_reset_in, durationText(display.time))
        is ResetDisplay.At -> resetAtText(display.epochMs, now)
        ResetDisplay.Passed -> if (reading is WindowReading.ResetPassed) null else stringResource(R.string.quotas_reset_passed)
        null -> null
    }
    val caption = when (reading) {
        is WindowReading.Stale -> reading.age?.let { stringResource(R.string.quotas_last_known, ageText(it)) } ?: stringResource(R.string.quotas_last_known_plain)
        is WindowReading.ResetPassed -> stringResource(R.string.quotas_reset_passed_caption)
        else -> null
    }
    Column(modifier.testTag("window:${window.slot}"), verticalArrangement = Arrangement.spacedBy(Space.s1)) {
        // Read aloud, and alone under the bar, the time is named as the reset ("Reset in 1 h 20 m").
        val namedReset = reset?.let { stringResource(R.string.quotas_time_resets, it) }
        val below = LocalDensity.current.fontScale > SIDE_BY_SIDE_MAX_SCALE
        UsageMeter(
            label, percent, fraction, meterLevel(window, now, calm), reset = if (below) namedReset else reset,
            description = listOfNotNull(label, spokenPercent, namedReset).joinToString(", "),
            // An old reading is drawn faded next to its "last known" caption.
            muted = reading is WindowReading.Stale,
            // Large text: the reset gets its own line instead of cutting the window label to "5 S…".
            resetBelow = below,
        )
        if (caption != null) {
            Row(Modifier.testTag("caption:${window.slot}"), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s1)) {
                Icon(AppIcons.Clock, null, Modifier.size(14.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                Text(caption, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

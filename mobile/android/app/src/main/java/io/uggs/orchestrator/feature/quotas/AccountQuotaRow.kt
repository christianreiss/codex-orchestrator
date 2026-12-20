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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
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
import io.uggs.orchestrator.ui.components.RING_MAX_FONT_SCALE
import io.uggs.orchestrator.ui.components.RingArc
import io.uggs.orchestrator.ui.components.UsageRing
import io.uggs.orchestrator.ui.components.glyphSize
import io.uggs.orchestrator.ui.components.paceTickFraction
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.StatusChip
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.StatusWord
import io.uggs.orchestrator.ui.components.UsageLevel
import io.uggs.orchestrator.ui.components.UsageMeter
import io.uggs.orchestrator.ui.components.WindowClass
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.tabular

/** Font scale up to which the two windows of a row sit side by side on a wide window. */
private const val SIDE_BY_SIDE_MAX_SCALE = 1.15f

/** Status chips of this tab wrap rather than end in an ellipsis (font scale 2.0 on a phone). */
const val CHIP_MAX_LINES = 3

/**
 * One account (`AccountQuotaRow`): a ring gauge (the long window around the short one) beside the name, the two-part
 * status and one line per window. Large text, an account without a window and an unlimited account keep the plain
 * layout with linear bars. The account in use is marked by its "Active" status chip alone: no tint and no leading
 * rail (slop review A-5). [accent] is the engine's colour: the ring's calm fill (identity, never a status).
 */
@Composable
fun AccountQuotaRow(
    account: Account, now: Long, onClick: () -> Unit, modifier: Modifier = Modifier, calm: Boolean = false,
    accent: Color = MaterialTheme.colorScheme.primary,
) {
    val inUse = stringResource(R.string.quotas_in_use)
    val ringed = hasRing(account) && LocalDensity.current.fontScale <= RING_MAX_FONT_SCALE
    Column(
        modifier
            .fillMaxWidth()
            .testTag("account:${account.id}")
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { if (account.inUse) stateDescription = inUse }
            .heightIn(min = Size.RowMin)
            .padding(start = Space.s4, end = Space.s4, top = Space.s3, bottom = Space.s3),
        verticalArrangement = Arrangement.spacedBy(Space.s2),
    ) {
        if (ringed) {
            Row(horizontalArrangement = Arrangement.spacedBy(Space.s4), verticalAlignment = Alignment.Top) {
                AccountRing(account, now, calm, accent, glyphSize(Size.RingAccount), MaterialTheme.typography.titleSmall)
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                    AccountHeader(account, now)
                    RingLegends(account, now, calm)
                }
            }
        } else {
            AccountHeader(account, now)
            AccountWindows(account, now, calm)
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AccountHeader(account: Account, now: Long) {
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
        account.usage?.let { UsageStatus(it, now, sessions = account.sessions?.count ?: 0) }
    }
}

/** An account that shows a ring: not unlimited, and at least one of its two row windows. */
fun hasRing(account: Account): Boolean = !account.unlimited && rowWindows(account).let { it.first != null || it.second != null }

/** The ring's arc of one window: the colour by consequence ([meterLevel]), the reading's fill, a faded old reading. */
private fun ringArc(window: UsageWindow, now: Long, calm: Boolean): Pair<RingArc, Double?> {
    val percent = when (val reading = windowReading(window, now)) {
        is WindowReading.Current -> reading.percent
        is WindowReading.Stale -> reading.percent
        else -> null
    }
    val arc = RingArc(percent?.let { (it / 100).toFloat() }, meterLevel(window, now, calm), muted = windowReading(window, now) is WindowReading.Stale)
    return arc to percent
}

/**
 * The account's ring: the long window (week, period) outside, the short one (5 h) inside; with one window a single
 * ring. The numeral is the fullest current reading, the window that blocks first. The even-pace tick sits on the
 * outer ring when the server sent a `pace_mark` and the long window has a current reading.
 */
@Composable
fun AccountRing(account: Account, now: Long, calm: Boolean, accent: Color, size: Dp, numeral: TextStyle, modifier: Modifier = Modifier) {
    val (short, long) = rowWindows(account)
    val outerWindow = long ?: short ?: return
    val innerWindow = if (long != null) short else null
    val (outer, outerPercent) = ringArc(outerWindow, now, calm)
    val innerArc = innerWindow?.let { ringArc(it, now, calm) }
    val top = listOfNotNull(outerPercent, innerArc?.second).maxOrNull()
    val danger = listOfNotNull(outer to outerPercent, innerArc).any { (arc, percent) -> percent != null && percent == top && arc.level == UsageLevel.Danger }
    val mark = account.paceMark
    val tick = if (long != null && mark != null) (windowReading(long, now) as? WindowReading.Current)?.let { paceTickFraction(it.percent, mark) } else null
    UsageRing(outer, accent, size, modifier, inner = innerArc?.first, paceTick = tick) {
        Text(
            top?.let { percentText(it) } ?: stringResource(R.string.quotas_no_reading),
            style = numeral.tabular, maxLines = 1, softWrap = false,
            color = if (danger) AppTheme.status.error else MaterialTheme.colorScheme.onSurface,
        )
    }
}

/** One legend line per ring window, long window first (the outer ring), then the short one (the inner ring). */
@Composable
private fun RingLegends(account: Account, now: Long, calm: Boolean) {
    val (short, long) = rowWindows(account)
    Column(verticalArrangement = Arrangement.spacedBy(Space.s2)) {
        listOfNotNull(long, short).forEach { WindowLegend(it, now, calm = calm) }
    }
}

/** The login half: "Sign-in OK" as plain muted text when the login is fine (no mark, no colour), a filled chip for anything else. */
@Composable
fun LoginStatus(account: Account, modifier: Modifier = Modifier) {
    val code = account.login?.code ?: LoginCode.Unknown
    val tone = loginTone(account.login).status()
    val label = stringResource(loginLabel(code))
    if (code == LoginCode.Ok) StatusWord(label, StatusTone.Neutral, modifier.testTag("login:${account.id}"), icon = null)
    else StatusChip(label, tone, modifier.testTag("login:${account.id}"), maxLines = CHIP_MAX_LINES)
}

/**
 * The usage half: "In use · 3 sessions" ([sessions], the row's count), "At limit · back 16:40", "Draining → 80%", "Drain queued", "Drain done". A neutral state
 * (a cooldown ends by itself) is plain words; only a state with a tone gets a chip.
 */
@Composable
fun UsageStatus(usage: AccountUsage, now: Long, modifier: Modifier = Modifier, sessions: Int = 0) {
    val tone = usageTone(usage.code).status()
    val tagged = modifier.testTag("usage:${usage.code.wire.ifEmpty { "unknown" }}")
    // The chip wraps instead of cutting its only variable part, the time ("Cooldown · wieder ab 17:…").
    if (tone == StatusTone.Neutral) StatusWord(usageText(usage, now, sessions), tone, tagged, icon = usageIcon(usage.code), maxLines = CHIP_MAX_LINES)
    else StatusChip(usageText(usage, now, sessions), tone, tagged, icon = usageIcon(usage.code), maxLines = CHIP_MAX_LINES)
}

private fun usageIcon(code: UsageCode) = when (code) {
    UsageCode.CooldownRefused, UsageCode.CooldownCeiling, UsageCode.DrainWaiting -> AppIcons.Clock
    else -> null
}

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

/** What one window says in words, shared by the bar ([WindowMeter]) and the ring's legend line ([WindowLegend]). */
private class WindowParts(
    val label: String, val percent: String, val fraction: Float?, val reset: String?, val namedReset: String?,
    val caption: String?, val stale: Boolean, val description: String,
)

@Composable
private fun windowParts(window: UsageWindow, now: Long, showReset: Boolean): WindowParts {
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
    // Read aloud, and alone under the bar, the time is named as the reset ("Reset in 1 h 20 m").
    val namedReset = reset?.let { stringResource(R.string.quotas_time_resets, it) }
    return WindowParts(label, percent, fraction, reset, namedReset, caption, reading is WindowReading.Stale, listOfNotNull(label, spokenPercent, namedReset).joinToString(", "))
}

/** The "last known · 43 h ago" / "reset passed" line under a window. */
@Composable
private fun WindowCaption(window: UsageWindow, caption: String) {
    Row(Modifier.testTag("caption:${window.slot}"), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s1)) {
        Icon(AppIcons.Clock, null, Modifier.size(14.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(caption, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/** One window beside the ring: label and percentage, the reset below; the spoken sentence is the bar's. */
@Composable
private fun WindowLegend(window: UsageWindow, now: Long, modifier: Modifier = Modifier, calm: Boolean = false) {
    val parts = windowParts(window, now, showReset = true)
    val level = meterLevel(window, now, calm)
    Column(modifier.testTag("window:${window.slot}"), verticalArrangement = Arrangement.spacedBy(Space.half)) {
        Column(
            Modifier.clearAndSetSemantics {
                contentDescription = parts.description
                parts.fraction?.let { progressBarRangeInfo = ProgressBarRangeInfo(it.coerceIn(0f, 1f), 0f..1f) }
            },
        ) {
            Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                Text(parts.label, Modifier.weight(1f), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(
                    parts.percent, style = MaterialTheme.typography.titleSmall.tabular,
                    color = when {
                        parts.stale -> MaterialTheme.colorScheme.onSurfaceVariant
                        level == UsageLevel.Danger -> AppTheme.status.error
                        else -> MaterialTheme.colorScheme.onSurface
                    },
                )
            }
            parts.reset?.let { Text(it, style = MaterialTheme.typography.labelMedium.tabular, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis) }
        }
        parts.caption?.let { WindowCaption(window, it) }
    }
}

/** One window: label, reset and percentage over an 8 dp bar, plus "last known · 43 h ago" or "reset passed". */
@Composable
fun WindowMeter(window: UsageWindow, now: Long, modifier: Modifier = Modifier, showReset: Boolean = true, calm: Boolean = false, accent: Color = Color.Unspecified) {
    val parts = windowParts(window, now, showReset)
    Column(modifier.testTag("window:${window.slot}"), verticalArrangement = Arrangement.spacedBy(Space.s1)) {
        val below = LocalDensity.current.fontScale > SIDE_BY_SIDE_MAX_SCALE
        UsageMeter(
            parts.label, parts.percent, parts.fraction, meterLevel(window, now, calm), reset = if (below) parts.namedReset else parts.reset,
            description = parts.description,
            // An old reading is drawn faded next to its "last known" caption.
            muted = parts.stale,
            // Large text: the reset gets its own line instead of cutting the window label to "5 S…".
            resetBelow = below,
            accent = accent,
        )
        parts.caption?.let { WindowCaption(window, it) }
    }
}

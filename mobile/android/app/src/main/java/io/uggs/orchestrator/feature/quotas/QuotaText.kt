package io.uggs.orchestrator.feature.quotas

import androidx.annotation.PluralsRes
import androidx.annotation.StringRes
import androidx.compose.runtime.Composable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.model.Account
import io.uggs.orchestrator.core.model.LoginCode
import io.uggs.orchestrator.core.model.PaceVerdict
import io.uggs.orchestrator.core.model.PoolCode
import io.uggs.orchestrator.core.model.UsageCode
import io.uggs.orchestrator.core.time.RelativeTime
import io.uggs.orchestrator.domain.AgeUnit
import io.uggs.orchestrator.domain.QuotaTone
import io.uggs.orchestrator.domain.ReadingAgeValue
import io.uggs.orchestrator.domain.WindowLabel
import io.uggs.orchestrator.domain.accountName
import io.uggs.orchestrator.ui.components.StatusTone
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale

/*
 * Server codes → words (EN in values/, DE in values-de/). Every code has a label; `QuotaTextTest` enumerates
 * the code enums against both XML files. An unknown code reads "Unknown", never as a problem.
 */

@StringRes fun loginLabel(code: LoginCode): Int = when (code) {
    LoginCode.Removing -> R.string.quotas_login_removing
    LoginCode.Rejected -> R.string.quotas_login_rejected
    LoginCode.Failed -> R.string.quotas_login_failed
    LoginCode.Paused -> R.string.quotas_login_paused
    LoginCode.EngineOff -> R.string.quotas_login_engine_off
    LoginCode.Pending -> R.string.quotas_login_pending
    LoginCode.Limit -> R.string.quotas_login_limit
    LoginCode.Unchecked -> R.string.quotas_login_unchecked
    LoginCode.InUse -> R.string.quotas_login_in_use
    LoginCode.Unproven -> R.string.quotas_login_unproven
    LoginCode.Ok -> R.string.quotas_login_ok
    LoginCode.Unknown -> R.string.quotas_unknown
}

@StringRes fun loginDetail(code: LoginCode): Int? = when (code) {
    LoginCode.Removing -> R.string.quotas_login_detail_removing
    LoginCode.Rejected -> R.string.quotas_login_detail_rejected
    LoginCode.Failed -> R.string.quotas_login_detail_failed
    LoginCode.Paused -> R.string.quotas_login_detail_paused
    LoginCode.EngineOff -> R.string.quotas_login_detail_engine_off
    LoginCode.Pending -> R.string.quotas_login_detail_pending
    LoginCode.Limit -> R.string.quotas_login_detail_limit
    LoginCode.Unchecked -> R.string.quotas_login_detail_unchecked
    LoginCode.InUse -> R.string.quotas_login_detail_in_use
    LoginCode.Unproven -> R.string.quotas_login_detail_unproven
    LoginCode.Ok -> R.string.quotas_login_detail_ok
    LoginCode.Unknown -> null
}

/** The plain usage word (row chips add the time: "Cooldown · back 16:40"). */
@StringRes fun usageLabel(code: UsageCode): Int = when (code) {
    UsageCode.Active -> R.string.quotas_usage_active
    UsageCode.CooldownRefused, UsageCode.CooldownCeiling -> R.string.quotas_usage_cooldown
    UsageCode.Draining, UsageCode.DrainWaiting -> R.string.quotas_usage_draining
    UsageCode.DrainQueued -> R.string.quotas_usage_drain_queued
    UsageCode.DrainDone -> R.string.quotas_usage_drain_done
    UsageCode.Unknown -> R.string.quotas_unknown
}

/** "In use · 3 sessions" (status-terms `account_now.in_use`), with the row's session count. */
@PluralsRes fun usageInUse(): Int = R.plurals.quotas_usage_in_use

@StringRes fun usageDetail(code: UsageCode): Int? = when (code) {
    UsageCode.Active -> R.string.quotas_usage_detail_active
    UsageCode.CooldownRefused -> R.string.quotas_usage_detail_cooldown_refused
    UsageCode.CooldownCeiling -> R.string.quotas_usage_detail_cooldown_ceiling
    UsageCode.Draining -> R.string.quotas_usage_detail_draining
    UsageCode.DrainWaiting -> R.string.quotas_usage_detail_drain_waiting
    UsageCode.DrainQueued -> R.string.quotas_usage_detail_drain_queued
    UsageCode.DrainDone -> R.string.quotas_usage_detail_drain_done
    UsageCode.Unknown -> null
}

/** A pool badge word: a plain string or a plural with the server's `count`. */
sealed interface PoolText {
    data class Plain(@param:StringRes val res: Int) : PoolText
    data class Counted(@param:PluralsRes val res: Int) : PoolText
}

fun poolLabel(code: PoolCode): PoolText = when (code) {
    PoolCode.Ok -> PoolText.Plain(R.string.quotas_pool_ok)
    PoolCode.NearQuota -> PoolText.Plain(R.string.quotas_pool_near_quota)
    PoolCode.PoolNearQuota -> PoolText.Plain(R.string.quotas_pool_pool_near_quota)
    PoolCode.NoUsable -> PoolText.Plain(R.string.quotas_pool_no_usable)
    PoolCode.LoginsAttention -> PoolText.Counted(R.plurals.quotas_pool_logins_attention)
    PoolCode.LoginsUnchecked -> PoolText.Counted(R.plurals.quotas_pool_logins_unchecked)
    PoolCode.Unknown -> PoolText.Plain(R.string.quotas_unknown)
}

@StringRes fun paceLabel(verdict: PaceVerdict): Int = when (verdict) {
    PaceVerdict.Room -> R.string.quotas_pace_room
    PaceVerdict.OnCourse -> R.string.quotas_pace_on_course
    PaceVerdict.Tight -> R.string.quotas_pace_tight
    PaceVerdict.TooHot -> R.string.quotas_pace_too_hot
    PaceVerdict.NoData -> R.string.quotas_pace_no_data
    PaceVerdict.Unknown -> R.string.quotas_unknown
}

/** Server `proof_gap_code` (console `PROOF_GAP_TEXT`); the codes the console knows. */
val PROOF_GAP_CODES = listOf("access_expired", "check_stale", "never_checked", "not_verified", "login_required", "account_unusable")

@StringRes fun proofGapText(code: String?): Int = when (code) {
    "access_expired" -> R.string.quotas_proof_access_expired
    "check_stale" -> R.string.quotas_proof_check_stale
    "never_checked" -> R.string.quotas_proof_never_checked
    "not_verified" -> R.string.quotas_proof_not_verified
    "login_required" -> R.string.quotas_proof_login_required
    "account_unusable" -> R.string.quotas_proof_account_unusable
    else -> R.string.quotas_proof_other
}

/** Server `bound_reason` (`desired_reason` of the switch that bound the scope; null: at launch). */
val BOUND_REASONS = listOf("policy", "drain", "admin", "agent", "host")

@StringRes fun boundReason(code: String?): Int? = when (code) {
    null, "" -> R.string.quotas_bound_launch
    "policy" -> R.string.quotas_bound_policy
    "drain" -> R.string.quotas_bound_drain
    "admin" -> R.string.quotas_bound_admin
    "agent" -> R.string.quotas_bound_agent
    "host" -> R.string.quotas_bound_host
    else -> null
}

/** Server `note` of an account without row windows. */
val NOTE_CODES = listOf("unsupported", "no_reading", "waiting")

@StringRes fun noteText(code: String?): Int? = when (code) {
    "unsupported" -> R.string.quotas_note_unsupported
    "no_reading" -> R.string.quotas_note_no_reading
    "waiting" -> R.string.quotas_note_waiting
    else -> null
}

fun QuotaTone.status(): StatusTone = when (this) {
    QuotaTone.Ok -> StatusTone.Ok
    QuotaTone.Info -> StatusTone.Info
    QuotaTone.Warning -> StatusTone.Warning
    QuotaTone.Danger -> StatusTone.Error
    QuotaTone.Neutral -> StatusTone.Neutral
}

@Composable @ReadOnlyComposable
fun windowLabelText(label: WindowLabel): String = when (label) {
    // Spelled as the console contract does (`status-terms.json` `quota_window`): "5-hour", "Weekly", "Monthly".
    is WindowLabel.Hours -> stringResource(R.string.quotas_window_hours, label.hours)
    is WindowLabel.Days -> if (label.days == 7) stringResource(R.string.quotas_window_weekly) else stringResource(R.string.quotas_window_days, label.days)
    WindowLabel.Monthly -> stringResource(R.string.quotas_window_monthly)
    WindowLabel.Period -> stringResource(R.string.quotas_window_period)
    is WindowLabel.Emulated -> label.hours?.let { stringResource(R.string.quotas_window_emulated, it) } ?: stringResource(R.string.quotas_window_emulated_plain)
    WindowLabel.MonthTotal -> stringResource(R.string.quotas_window_month_total)
    WindowLabel.MonthCode -> stringResource(R.string.quotas_window_month_code)
    WindowLabel.Current -> stringResource(R.string.quotas_window_current)
}

/** A percentage as the console shows it: rounded, "42%" (DE "42 %"). */
@Composable @ReadOnlyComposable
fun percentText(percent: Double): String = stringResource(R.string.quotas_percent, kotlin.math.round(percent).toInt())

/** "1 h 20 m", "2 d 3 h", "under 1 m". */
@Composable @ReadOnlyComposable
fun durationText(time: RelativeTime): String = when {
    time.days > 0 -> stringResource(R.string.quotas_duration_dh, time.days.toInt(), time.hours.toInt())
    time.hours > 0 && time.minutes > 0 -> stringResource(R.string.quotas_duration_hm, time.hours.toInt(), time.minutes.toInt())
    time.hours > 0 -> stringResource(R.string.quotas_duration_h, time.hours.toInt())
    time.minutes > 0 -> stringResource(R.string.quotas_duration_m, time.minutes.toInt())
    else -> stringResource(R.string.quotas_duration_less_than_minute)
}

/** "43 h", "12 min", "4 days" (used inside "last known · … ago"). */
@Composable @ReadOnlyComposable
fun ageText(age: ReadingAgeValue): String = when (age.unit) {
    AgeUnit.Minutes -> stringResource(R.string.quotas_age_minutes, age.value.toInt())
    AgeUnit.Hours -> stringResource(R.string.quotas_age_hours, age.value.toInt())
    AgeUnit.Days -> pluralStringResource(R.plurals.quotas_age_days, age.value.toInt(), age.value.toInt())
}

@Composable @ReadOnlyComposable
fun poolText(code: PoolCode, count: Int): String = when (val text = poolLabel(code)) {
    is PoolText.Plain -> stringResource(text.res)
    is PoolText.Counted -> pluralStringResource(text.res, count.coerceAtLeast(1), count.coerceAtLeast(1))
}

@Composable @ReadOnlyComposable
private fun locale(): Locale = LocalConfiguration.current.locales[0]

/** Device-local clock times; the zone is the phone's. */
object QuotaTimes {
    fun time(epochMs: Long, locale: Locale, zone: ZoneId = ZoneId.systemDefault()): String =
        DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withLocale(locale).format(Instant.ofEpochMilli(epochMs).atZone(zone))

    /** "Thu 14:00": a reset more than a day away. */
    fun weekdayTime(epochMs: Long, locale: Locale, zone: ZoneId = ZoneId.systemDefault()): String =
        DateTimeFormatter.ofPattern("EEE", locale).format(Instant.ofEpochMilli(epochMs).atZone(zone)) + " " + time(epochMs, locale, zone)

    /** "20.12.2026": a reset more than six days away, where a weekday alone would read as this week. */
    fun date(epochMs: Long, locale: Locale, zone: ZoneId = ZoneId.systemDefault()): String =
        DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM).withLocale(locale).format(Instant.ofEpochMilli(epochMs).atZone(zone))

    /** A reset more than a day away: "Thu 14:00" within the week, the date beyond six days. */
    fun resetAt(epochMs: Long, now: Long, locale: Locale, zone: ZoneId = ZoneId.systemDefault()): String =
        if (epochMs - now > SIX_DAYS_MS) date(epochMs, locale, zone) else weekdayTime(epochMs, locale, zone)

    private const val SIX_DAYS_MS = 6L * 24 * 60 * 60 * 1000

    /** "Today 16:40" is just "16:40"; another day gets its weekday. */
    fun whenText(epochMs: Long, now: Long, locale: Locale, zone: ZoneId = ZoneId.systemDefault()): String {
        val day = Instant.ofEpochMilli(epochMs).atZone(zone).toLocalDate()
        return if (day == Instant.ofEpochMilli(now).atZone(zone).toLocalDate()) time(epochMs, locale, zone) else weekdayTime(epochMs, locale, zone)
    }

    /** The full date and time for the detail sheet ("4 Dec 2026, 11:00"). */
    fun full(epochMs: Long, locale: Locale, zone: ZoneId = ZoneId.systemDefault()): String =
        DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT).withLocale(locale).format(Instant.ofEpochMilli(epochMs).atZone(zone))
}

/** The account's display name; "Unnamed account" for the guard case of a server that sends none. */
@Composable @ReadOnlyComposable fun accountNameText(account: Account): String = accountName(account, stringResource(R.string.quotas_account_unnamed))

@Composable @ReadOnlyComposable fun clockText(epochMs: Long): String = QuotaTimes.time(epochMs, locale())
@Composable @ReadOnlyComposable fun whenText(epochMs: Long, now: Long): String = QuotaTimes.whenText(epochMs, now, locale())
@Composable @ReadOnlyComposable fun resetAtText(epochMs: Long, now: Long): String = QuotaTimes.resetAt(epochMs, now, locale())
@Composable @ReadOnlyComposable fun fullTimeText(epochMs: Long): String = QuotaTimes.full(epochMs, locale())

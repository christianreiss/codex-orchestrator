package io.uggs.orchestrator.domain

import io.uggs.orchestrator.core.model.Account
import io.uggs.orchestrator.core.model.AccountLogin
import io.uggs.orchestrator.core.model.AccountScope
import io.uggs.orchestrator.core.model.AccountsSnapshot
import io.uggs.orchestrator.core.model.EngineAccounts
import io.uggs.orchestrator.core.model.LoginCode
import io.uggs.orchestrator.core.model.PaceVerdict
import io.uggs.orchestrator.core.model.PoolCode
import io.uggs.orchestrator.core.model.UsageCode
import io.uggs.orchestrator.core.model.UsageLevel
import io.uggs.orchestrator.core.model.UsageWindow
import io.uggs.orchestrator.core.time.RelativeTime
import io.uggs.orchestrator.core.time.epochMillis

/*
 * Quota reading rules for the S9 accounts snapshot (PLAN §1.4 Quotas). Codes only; the feature words
 * them (`feature/quotas/QuotaText.kt`, EN and DE). The server judges (codes, levels, order, pace
 * verdict); nothing here recomputes a verdict, it only decides how a code reads.
 */

/** How a status reads: the feature maps this to the app's status tones. */
enum class QuotaTone { Ok, Info, Warning, Danger, Neutral }

/** The login half of a row status (console `accountStatus` tones). An unknown code is neutral, never a problem. */
fun loginTone(login: AccountLogin?): QuotaTone = when (login?.code) {
    LoginCode.Ok -> QuotaTone.Ok
    LoginCode.Rejected, LoginCode.Failed -> QuotaTone.Danger
    LoginCode.Pending, LoginCode.Limit, LoginCode.Unchecked, LoginCode.Unproven -> QuotaTone.Warning
    LoginCode.Removing, LoginCode.Paused, LoginCode.EngineOff, LoginCode.InUse -> QuotaTone.Neutral
    LoginCode.Unknown, null -> QuotaTone.Neutral
}

/** The usage half of a row status: what the account is doing now. */
fun usageTone(code: UsageCode): QuotaTone = when (code) {
    UsageCode.Active -> QuotaTone.Info
    UsageCode.CooldownRefused, UsageCode.CooldownCeiling -> QuotaTone.Warning
    UsageCode.Draining, UsageCode.DrainWaiting -> QuotaTone.Info
    UsageCode.DrainQueued, UsageCode.DrainDone, UsageCode.Unknown -> QuotaTone.Neutral
}

/**
 * The engine's pool badge (console `poolState` tones), except "no usable account": the console paints it
 * amber, but here it is red like the summary strip and the tab badge, the most severe pool state.
 */
fun poolTone(code: PoolCode): QuotaTone = when (code) {
    PoolCode.Ok -> QuotaTone.Ok
    PoolCode.LoginsAttention, PoolCode.NoUsable -> QuotaTone.Danger
    PoolCode.LoginsUnchecked, PoolCode.PoolNearQuota, PoolCode.NearQuota -> QuotaTone.Warning
    PoolCode.Unknown -> QuotaTone.Neutral
}

/** The pace chip (console `VERDICTS`): expiring quota is information, not a fault. */
fun paceTone(verdict: PaceVerdict): QuotaTone = when (verdict) {
    PaceVerdict.Room -> QuotaTone.Info
    PaceVerdict.TooHot -> QuotaTone.Warning
    PaceVerdict.OnCourse, PaceVerdict.NoData, PaceVerdict.Unknown -> QuotaTone.Neutral
}

/** How a window is labelled: "5h", "7d", "Monthly", "Period", "Emulated 8h", "Month total". */
sealed interface WindowLabel {
    data class Hours(val hours: Int) : WindowLabel
    data class Days(val days: Int) : WindowLabel
    data object Monthly : WindowLabel
    data object Period : WindowLabel
    data class Emulated(val hours: Int?) : WindowLabel
    data object MonthTotal : WindowLabel
    data object MonthCode : WindowLabel
    data object Current : WindowLabel
}

fun windowLabel(window: UsageWindow): WindowLabel {
    val hours = window.labelHours?.takeIf { it > 0 }?.let { kotlin.math.round(it).toInt() }
    return when {
        window.emulated || window.kind == "emulated" -> WindowLabel.Emulated(hours)
        window.kind == "five_hour" -> WindowLabel.Hours(hours ?: 5)
        window.kind == "weekly" -> WindowLabel.Days(7)
        window.kind == "monthly" -> WindowLabel.Monthly
        window.kind == "period" -> WindowLabel.Period
        window.kind == "month_total" -> WindowLabel.MonthTotal
        window.kind == "month_code" -> WindowLabel.MonthCode
        hours != null && hours % 24 == 0 && hours >= 48 -> WindowLabel.Days(hours / 24)
        hours != null -> WindowLabel.Hours(hours)
        else -> WindowLabel.Current
    }
}

/** A reading's age as the console words it ("12 min ago", "43 h ago", "4 days ago"). */
data class ReadingAgeValue(val value: Long, val unit: AgeUnit)
enum class AgeUnit { Minutes, Hours, Days }

/** The server's `reading_age` 1:1 (server time); [observedAt] against the device clock only when the server sent none. */
fun readingAge(window: UsageWindow, now: Long): ReadingAgeValue? {
    window.readingAge?.let { age ->
        val unit = when (age.unit) { "min" -> AgeUnit.Minutes; "days" -> AgeUnit.Days; else -> AgeUnit.Hours }
        return ReadingAgeValue(kotlin.math.round(age.value).toLong(), unit)
    }
    val at = epochMillis(window.observedAt) ?: return null
    val minutes = ((now - at) / 60_000).coerceAtLeast(0)
    return when {
        minutes < 60 -> ReadingAgeValue(minutes.coerceAtLeast(1), AgeUnit.Minutes)
        minutes / 60 < 72 -> ReadingAgeValue(minutes / 60, AgeUnit.Hours)
        else -> ReadingAgeValue(minutes / 60 / 24, AgeUnit.Days)
    }
}

/** What a window's number means. "No reading" shows "—", never 0 %. */
sealed interface WindowReading {
    data object NoReading : WindowReading
    data class Current(val percent: Double) : WindowReading
    /** "last known · 43 h ago": the server marked the reading stale; the bar keeps it. */
    data class Stale(val percent: Double, val age: ReadingAgeValue?) : WindowReading
    /**
     * The window reset after the last reading: the old figure no longer applies (the console scores it as no
     * reading, never as its old figure or 0 %). Shown as "—" with "reset passed"; [lastPercent] is for the sheet.
     */
    data class ResetPassed(val lastPercent: Double) : WindowReading
}

fun windowReading(window: UsageWindow, now: Long): WindowReading {
    val percent = window.usedPercent ?: return WindowReading.NoReading
    if (resetPassed(window, now)) return WindowReading.ResetPassed(percent)
    if (window.stale) return WindowReading.Stale(percent, readingAge(window, now))
    return WindowReading.Current(percent)
}

private fun resetPassed(window: UsageWindow, now: Long): Boolean =
    window.resetPassed || (epochMillis(window.resetsAt)?.let { it <= now } ?: false)

/** The relative reset ("in 1 h 20 m", beyond a day: weekday and time); null without a reset time. */
fun resetIn(window: UsageWindow, now: Long): RelativeTime? = epochMillis(window.resetsAt)?.let { RelativeTime.between(now, it) }

/** How a reset reads on a row: "in 1 h 20 m", "Thu 14:00" (more than 24 h away) or "reset passed". */
sealed interface ResetDisplay {
    data class In(val time: RelativeTime) : ResetDisplay
    data class At(val epochMs: Long) : ResetDisplay
    data object Passed : ResetDisplay
}

fun resetDisplay(window: UsageWindow, now: Long): ResetDisplay? {
    if (resetPassed(window, now)) return if (window.resetsAt != null || window.resetPassed) ResetDisplay.Passed else null
    val at = epochMillis(window.resetsAt) ?: return null
    val relative = RelativeTime.between(now, at)
    return if (relative.beyondADay) ResetDisplay.At(at) else ResetDisplay.In(relative)
}

/** The bar's level: the server's `level` (80/95), none when the reading does not apply now. */
fun barLevel(window: UsageWindow, now: Long): UsageLevel = when (windowReading(window, now)) {
    is WindowReading.Current, is WindowReading.Stale -> window.level
    else -> UsageLevel.None
}

/** The short and long windows of an account row (slots `short` / `long`), in that order. */
fun rowWindows(account: Account): Pair<UsageWindow?, UsageWindow?> =
    account.windows.firstOrNull { it.slot == "short" } to account.windows.firstOrNull { it.slot == "long" }

/** Kimi's month totals and anything else beyond the two row windows (the detail sheet shows them). */
fun extraWindows(account: Account): List<UsageWindow> = account.windows.filter { it.slot != "short" && it.slot != "long" }

/**
 * An engine block needs attention when its pool is not OK or its pace runs too hot. A pool code this app does
 * not know is neutral, as its chip; the server's `attention.level` still raises the badge when it is real.
 */
fun engineNeedsAttention(engine: EngineAccounts): Boolean {
    val pool = engine.pool?.code ?: PoolCode.Ok
    return (pool != PoolCode.Ok && pool != PoolCode.Unknown) || engine.pace?.verdict == PaceVerdict.TooHot ||
        engine.accounts.any(::loginNeedsYou)
}

/** A login that needs a sign-in or failed: red on the badge, and named on the summary strip. */
fun loginNeedsYou(account: Account): Boolean =
    account.login?.signIn == true || account.login?.code == LoginCode.Rejected || account.login?.code == LoginCode.Failed

/** The summary line: "All engines OK" or "2 need attention · Claude pace too hot". */
data class QuotaSummary(val attention: Int, val hotEngines: List<String>, val firstProblemEngine: String?) {
    val allOk: Boolean get() = attention == 0
}

fun quotaSummary(snapshot: AccountsSnapshot): QuotaSummary {
    val problems = snapshot.engines.filter(::engineNeedsAttention)
    return QuotaSummary(problems.size, snapshot.engines.filter { it.pace?.verdict == PaceVerdict.TooHot }.map { it.engine }, problems.firstOrNull()?.engine)
}

/** The Quotas tab badge (PLAN §1.2). */
enum class QuotaAlert { None, Warning, Danger }

/**
 * Red when any login needs a sign-in or failed, or an engine has no usable account (server `attention.level`
 * `critical`); amber when a pool is near quota or its pace runs hot (`warning`). The server's level is taken
 * as is; the per-account and per-pool checks only cover a server that sends no level.
 */
fun quotaAlert(snapshot: AccountsSnapshot?): QuotaAlert {
    if (snapshot == null) return QuotaAlert.None
    val accounts = snapshot.engines.flatMap { it.accounts }
    val danger = snapshot.attention?.level == "critical" ||
        accounts.any(::loginNeedsYou) ||
        snapshot.engines.any { it.pool?.code == PoolCode.NoUsable || it.pool?.code == PoolCode.LoginsAttention }
    if (danger) return QuotaAlert.Danger
    val warning = snapshot.attention?.level == "warning" || snapshot.engines.any(::engineNeedsAttention)
    return if (warning) QuotaAlert.Warning else QuotaAlert.None
}

/**
 * The summary strip's tone: the badge's alert first, so a green "All engines OK" never sits under a red or
 * amber badge (a server `attention.level` with no engine to name gives a warning strip, not an OK one).
 */
fun summaryAlert(snapshot: AccountsSnapshot): QuotaAlert {
    val alert = quotaAlert(snapshot)
    return if (alert == QuotaAlert.None && !quotaSummary(snapshot).allOk) QuotaAlert.Warning else alert
}

/**
 * "Room now 2 of 3": the pace's `with_room` of `counted`, only when something is counted and at least one
 * account of the engine has a current 5-hour reading. Without one the server counts every account below its
 * weekly target as having room (console `roomNowText` shows "—" then); null hides it.
 */
fun roomNow(engine: EngineAccounts): Pair<Int, Int>? {
    val pace = engine.pace ?: return null
    val counted = pace.counted ?: return null
    val withRoom = pace.withRoom ?: return null
    if (counted <= 0) return null
    val anyShort = engine.accounts.any { account -> account.windows.any { it.slot == "short" && it.usedPercent != null } }
    return if (anyShort) withRoom to counted else null
}

/** The engine header's muted line, as numbers (console `poolUsageText`); the feature words it. */
data class PoolLine(
    /** `weekly`, `short`, or null for "No usage reported yet". */
    val window: String?,
    val percent: Double?,
    val reporting: Int,
    val of: Int,
    val leastUsedName: String?,
    val leastUsedPercent: Double?,
    val unreadSinceReset: List<String>,
    val neverRead: List<String>,
    val usable: Int,
    val accounts: Int,
)

fun poolLine(engine: EngineAccounts, unnamed: String = ""): PoolLine? {
    val pool = engine.pool ?: return null
    val line = pool.usageLine
    val names = engine.accounts.associate { it.id to accountName(it, unnamed) }
    val least = line?.leastUsed
    return PoolLine(
        window = line?.window,
        percent = line?.percent,
        reporting = line?.reporting ?: 0,
        of = line?.of ?: 0,
        leastUsedName = least?.let { names[it.accountId] },
        leastUsedPercent = least?.percent,
        unreadSinceReset = line?.unread.orEmpty().filter { it.reason == "reset_passed" }.mapNotNull { names[it.accountId] },
        neverRead = line?.unread.orEmpty().filter { it.reason == "never_read" }.mapNotNull { names[it.accountId] },
        usable = pool.usable,
        accounts = pool.accounts.takeIf { it > 0 } ?: engine.accounts.size,
    ).takeIf { line != null || it.accounts > 1 }
}

/** The display name (server `displayName`, documented as never empty); [unnamed] is the word for a guard case. */
fun accountName(account: Account, unnamed: String = ""): String =
    account.name?.takeIf { it.isNotBlank() } ?: account.label?.takeIf { it.isNotBlank() } ?: account.email?.takeIf { it.isNotBlank() } ?: unnamed

/** The live host scopes on [account], or switching to it. */
fun scopesOf(engine: EngineAccounts, account: Account): List<AccountScope> =
    engine.scopes.filter { it.accountId == account.id || it.pendingSwitchAccountId == account.id }

/** Where to find an account by the id a deep link carries (`orchestrator://quotas/<engine>/<account>`). */
fun findAccount(snapshot: AccountsSnapshot?, engine: String?, account: String?): Pair<EngineAccounts, Account>? {
    val id = account?.toLongOrNull() ?: return null
    return snapshot?.engines.orEmpty().filter { engine == null || it.engine == engine }
        .firstNotNullOfOrNull { e -> e.accounts.firstOrNull { it.id == id }?.let { e to it } }
}

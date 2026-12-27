package io.uggs.orchestrator.domain

import io.uggs.orchestrator.core.model.Account
import io.uggs.orchestrator.core.model.AccountLogin
import io.uggs.orchestrator.core.model.AccountsSnapshot
import io.uggs.orchestrator.core.model.EngineAccounts
import io.uggs.orchestrator.core.model.LoginCode
import io.uggs.orchestrator.core.model.PoolCode
import io.uggs.orchestrator.core.model.UsageLevel
import io.uggs.orchestrator.core.model.UsageWindow
import io.uggs.orchestrator.core.time.RelativeTime
import io.uggs.orchestrator.core.time.epochMillis

/*
 * Quota reading rules for the S9 accounts snapshot (Quotas). Codes only; the feature words
 * them (`feature/quotas/QuotaText.kt`, EN and DE). The server judges (codes, levels, order, pace
 * verdict); nothing here recomputes a verdict, it only decides how a code reads.
 */

/** How a status reads: the feature maps this to the app's status tones. */
enum class QuotaTone { Ok, Info, Warning, Danger, Neutral }

/** The login half of a row status (console `accountStatus` tones). An unknown code is neutral, never a problem. */
fun loginTone(login: AccountLogin?): QuotaTone = when (login?.code) {
    LoginCode.Ok -> QuotaTone.Ok
    LoginCode.Rejected, LoginCode.Failed -> QuotaTone.Danger
    LoginCode.Pending, LoginCode.Unchecked, LoginCode.Unproven -> QuotaTone.Warning
    // A refusal heals by itself at the reset (C1, 2026-12-15): the pool badge warns when no account has room.
    LoginCode.Limit, LoginCode.Removing, LoginCode.Paused, LoginCode.EngineOff, LoginCode.InUse -> QuotaTone.Neutral
    LoginCode.Unknown, null -> QuotaTone.Neutral
}

/**
 * Whether another account of the engine still has room (console `quota_colour`, `docs/contracts/status-terms.json`):
 * the server's pool code says so. A bar takes warning or danger only when this is false; a full account of an engine
 * with room is the pool working, drawn in the calm primary.
 */
fun engineHasRoom(engine: EngineAccounts): Boolean =
    engine.pool?.code.let { it != PoolCode.NearQuota && it != PoolCode.PoolNearQuota && it != PoolCode.NoUsable }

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

/** How a reset reads: "in 1 h 20 m", "in 6 d 6 h" or "reset passed". */
sealed interface ResetDisplay {
    data class In(val time: RelativeTime) : ResetDisplay
    data object Passed : ResetDisplay
}

fun resetDisplay(window: UsageWindow, now: Long): ResetDisplay? {
    if (resetPassed(window, now)) return if (window.resetsAt != null || window.resetPassed) ResetDisplay.Passed else null
    return epochMillis(window.resetsAt)?.let { ResetDisplay.In(RelativeTime.between(now, it)) }
}

/** The bar's level: the server's `level` (80/95), none when the reading does not apply now. */
fun barLevel(window: UsageWindow, now: Long): UsageLevel = when (windowReading(window, now)) {
    is WindowReading.Current, is WindowReading.Stale -> window.level
    else -> UsageLevel.None
}

/** The short and long windows of an account row (slots `short` / `long`), in that order. */
fun rowWindows(account: Account): Pair<UsageWindow?, UsageWindow?> =
    account.windows.firstOrNull { it.slot == "short" } to account.windows.firstOrNull { it.slot == "long" }

/**
 * How much of a window's period has passed (0..1), the tick on its bar: used less than that, and it lasts. The server's
 * `pace_mark` (points ahead of the linear pace) decides for the long window, because it knows when the period began; else
 * the reset time and the window's fixed length. Null without a current reading, for an emulated window and for a period
 * whose length this app does not know (a calendar month).
 */
fun elapsedFraction(account: Account, window: UsageWindow, now: Long): Float? {
    val reading = windowReading(window, now) as? WindowReading.Current ?: return null
    if (window.emulated || window.kind == "emulated") return null
    val mark = account.paceMark
    if (window.slot == "long" && mark != null) return ((reading.percent - mark) / 100.0).toFloat().coerceIn(0f, 1f)
    val hours = when (window.kind) {
        "five_hour" -> window.labelHours?.takeIf { it > 0 } ?: 5.0
        "weekly" -> 7 * 24.0
        else -> return null
    }
    val left = (epochMillis(window.resetsAt) ?: return null) - now
    return (1.0 - left / (hours * 3_600_000)).toFloat().coerceIn(0f, 1f)
}

/** Kimi's month totals and anything else beyond the two row windows (the detail sheet shows them). */
fun extraWindows(account: Account): List<UsageWindow> = account.windows.filter { it.slot != "short" && it.slot != "long" }

/**
 * An engine needs the operator when only the operator can fix it (operator rule C1): a sign-in that was rejected or
 * failed, or no usable account. A hot pace, near quota and a cooldown resolve by themselves and are plain information.
 */
fun engineNeedsYou(engine: EngineAccounts): Boolean {
    val pool = engine.pool?.code
    return pool == PoolCode.LoginsAttention || pool == PoolCode.NoUsable || engine.accounts.any(::loginNeedsYou)
}

/** A sign-in only a person can repair: counted on the badge and on the engine's tab, explained on top of the sheet. */
fun loginNeedsYou(account: Account): Boolean =
    account.login?.signIn == true || account.login?.code == LoginCode.Rejected || account.login?.code == LoginCode.Failed

/** Whether the accounts need somebody at all; nothing that resolves by itself raises it (operator rule C1). */
enum class QuotaAlert { None, Danger }

/**
 * Red when any login needs a sign-in or failed, or an engine has no usable account (server `attention.level`
 * `critical`). Near quota and a hot pace (server level `warning`) resolve by themselves and raise no badge.
 */
fun quotaAlert(snapshot: AccountsSnapshot?): QuotaAlert {
    if (snapshot == null) return QuotaAlert.None
    val danger = snapshot.attention?.level == "critical" || snapshot.engines.any(::engineNeedsYou)
    return if (danger) QuotaAlert.Danger else QuotaAlert.None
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

/** Where to find an account by the id a deep link carries (`orchestrator://quotas/<engine>/<account>`). */
fun findAccount(snapshot: AccountsSnapshot?, engine: String?, account: String?): Pair<EngineAccounts, Account>? {
    val id = account?.toLongOrNull() ?: return null
    return snapshot?.engines.orEmpty().filter { engine == null || it.engine == engine }
        .firstNotNullOfOrNull { e -> e.accounts.firstOrNull { it.id == id }?.let { e to it } }
}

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
 * The usage half of a row status: what the account is doing now. A cooldown ends by itself and new sessions use
 * the other accounts meanwhile, so it is plain information (operator rule C1), not a warning.
 */
fun usageTone(code: UsageCode): QuotaTone = when (code) {
    UsageCode.Active -> QuotaTone.Info
    UsageCode.CooldownRefused, UsageCode.CooldownCeiling -> QuotaTone.Neutral
    UsageCode.Draining, UsageCode.DrainWaiting -> QuotaTone.Info
    UsageCode.DrainQueued, UsageCode.DrainDone, UsageCode.Unknown -> QuotaTone.Neutral
}

/**
 * The engine's pool badge (console `poolState` tones), except "no usable account": the console paints it
 * amber, but here it is red like the summary strip and the tab badge, the most severe pool state. "Near quota" is
 * plain information (operator rule C1): it resolves at the reset, and only an account that blocks work is a warning.
 */
fun poolTone(code: PoolCode): QuotaTone = when (code) {
    PoolCode.Ok -> QuotaTone.Ok
    PoolCode.LoginsAttention, PoolCode.NoUsable -> QuotaTone.Danger
    PoolCode.LoginsUnchecked -> QuotaTone.Warning
    // Near quota ends at the next reset and the pool answers meanwhile: said in words, never in a warning tone (C1).
    PoolCode.PoolNearQuota, PoolCode.NearQuota -> QuotaTone.Neutral
    PoolCode.Unknown -> QuotaTone.Neutral
}

/**
 * The pace (`pace` in `docs/contracts/status-terms.json`, decision D-17): Too hot is a shortage that starts within 24 h
 * or before the weekly reset, so the operator can still act: warning tone, `!` glyph and the server's action. Tight (a
 * dry span after an account has refilled) and every other verdict resolve by themselves: plain words (rule C1).
 */
fun paceTone(verdict: PaceVerdict): QuotaTone = when (verdict) {
    PaceVerdict.TooHot -> QuotaTone.Warning
    PaceVerdict.Room -> QuotaTone.Info
    PaceVerdict.Tight, PaceVerdict.OnCourse, PaceVerdict.NoData, PaceVerdict.Unknown -> QuotaTone.Neutral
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
 * An engine needs the operator when only the operator can fix it (operator rule C1): a sign-in that was rejected or
 * failed, or no usable account. A hot pace, near quota and a cooldown resolve by themselves and are plain information.
 */
fun engineNeedsYou(engine: EngineAccounts): Boolean {
    val pool = engine.pool?.code
    return pool == PoolCode.LoginsAttention || pool == PoolCode.NoUsable || engine.accounts.any(::loginNeedsYou)
}

/** Plain information about an engine: its pool is not OK for a reason that resolves by itself. A Too hot pace is not plain: see [engineHot]. */
fun engineNotice(engine: EngineAccounts): Boolean {
    val pool = engine.pool?.code ?: PoolCode.Ok
    return !engineNeedsYou(engine) && pool != PoolCode.Ok && pool != PoolCode.Unknown
}

/** Too hot (D-17) carries an action the operator can still take: it counts as attention, in the warning tone. Tight does not. */
fun engineHot(engine: EngineAccounts): Boolean = engine.pace?.verdict == PaceVerdict.TooHot

/** A login that needs a sign-in or failed: red on the badge, and named on the summary strip. */
fun loginNeedsYou(account: Account): Boolean =
    account.login?.signIn == true || account.login?.code == LoginCode.Rejected || account.login?.code == LoginCode.Failed

/**
 * The summary line: the engines that need the operator (red strip, "Claude: 1 sign-in needs attention"), else a plain
 * "Nothing needs you" with the engines worth knowing about ("Claude: pace too hot") in muted words.
 */
data class QuotaSummary(val needsYou: List<String>, val notices: List<String>, val hotEngines: List<String>) {
    /** Too hot engines that are not already named as needing a sign-in or an account. */
    val hotOnly: List<String> get() = hotEngines.filter { it !in needsYou }
    /** Everything the summary counts: red items first, then Too hot (warning tone). */
    val attention: List<String> get() = needsYou + hotOnly
    val allOk: Boolean get() = attention.isEmpty()
    val firstProblemEngine: String? get() = attention.firstOrNull()
}

fun quotaSummary(snapshot: AccountsSnapshot): QuotaSummary = QuotaSummary(
    needsYou = snapshot.engines.filter(::engineNeedsYou).map { it.engine },
    notices = snapshot.engines.filter(::engineNotice).map { it.engine },
    hotEngines = snapshot.engines.filter(::engineHot).map { it.engine },
)

/** The Quotas tab badge: a red dot only when the operator can act; nothing else raises it (operator rule C1). */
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

/** The summary strip's tone, the same rule as the badge, so the strip and the badge never disagree. */
fun summaryAlert(snapshot: AccountsSnapshot): QuotaAlert = quotaAlert(snapshot)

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

/**
 * How full the engine is, for its dial in the summary: the pool line's average, else (a single account has no pool
 * average) that account's fullest current or stale window. Null: nothing was read.
 */
fun enginePercent(engine: EngineAccounts, now: Long): Double? =
    poolLine(engine)?.percent ?: engine.accounts.singleOrNull()?.let { account ->
        account.windows.mapNotNull { window ->
            when (val reading = windowReading(window, now)) {
                is WindowReading.Current -> reading.percent
                is WindowReading.Stale -> reading.percent
                else -> null
            }
        }.maxOrNull()
    }

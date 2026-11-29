package io.uggs.orchestrator.domain

import io.uggs.orchestrator.core.model.Account
import io.uggs.orchestrator.core.model.AccountsSnapshot
import io.uggs.orchestrator.core.model.EngineAccounts
import io.uggs.orchestrator.core.model.PaceVerdict
import io.uggs.orchestrator.core.model.PoolCode
import io.uggs.orchestrator.core.model.UsageWindow
import io.uggs.orchestrator.core.time.RelativeTime
import io.uggs.orchestrator.core.time.epochMillis

/*
 * Quota reading rules for the S9 accounts snapshot (PLAN §1.4 Quotas). Codes only; the feature words
 * them. Replaces 0.x QuotasScreen.kt `quotaDataStatus` / `quotaWindowLabel`.
 */

/** How a window is labelled: "5h", "7d", "Monthly", "Period", "Emulated 8h", "Month total". */
sealed interface WindowLabel {
    data class Hours(val hours: Int) : WindowLabel
    data class Days(val days: Int) : WindowLabel
    data object Monthly : WindowLabel
    data object Period : WindowLabel
    data class Emulated(val hours: Int?) : WindowLabel
    data object MonthTotal : WindowLabel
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
        window.kind == "month_total" || window.kind == "month_code" -> WindowLabel.MonthTotal
        hours != null && hours % 24 == 0 && hours >= 48 -> WindowLabel.Days(hours / 24)
        hours != null -> WindowLabel.Hours(hours)
        else -> WindowLabel.Current
    }
}

/** What a window's number means. "No reading" shows "—", never 0 %. */
sealed interface WindowReading {
    data object NoReading : WindowReading
    data class Current(val percent: Double) : WindowReading
    /** "last known · 43 h ago": the server marked it stale, or its reset already passed. */
    data class Stale(val percent: Double, val age: RelativeTime?) : WindowReading
}

fun windowReading(window: UsageWindow, now: Long): WindowReading {
    val percent = window.usedPercent ?: return WindowReading.NoReading
    val resetPassed = window.resetPassed || (epochMillis(window.resetsAt)?.let { it <= now } ?: false)
    if (!window.stale && !resetPassed) return WindowReading.Current(percent)
    val age = epochMillis(window.observedAt)?.let { RelativeTime.between(now, it) }
    return WindowReading.Stale(percent, age)
}

/** The relative reset ("in 1 h 20 m", beyond a day: weekday and time); null without a reset time. */
fun resetIn(window: UsageWindow, now: Long): RelativeTime? = epochMillis(window.resetsAt)?.let { RelativeTime.between(now, it) }

/** The short and long windows of an account row (slots `short` / `long`), in that order. */
fun rowWindows(account: Account): Pair<UsageWindow?, UsageWindow?> =
    account.windows.firstOrNull { it.slot == "short" } to account.windows.firstOrNull { it.slot == "long" }

/** An engine block needs attention when its pool is not OK or its pace runs too hot. */
fun engineNeedsAttention(engine: EngineAccounts): Boolean =
    (engine.pool?.code ?: PoolCode.Ok) != PoolCode.Ok || engine.pace?.verdict == PaceVerdict.TooHot

/** The summary line: "All engines OK" or "2 need attention · Claude pace too hot". */
data class QuotaSummary(val attention: Int, val hotEngines: List<String>, val firstProblemEngine: String?) {
    val allOk: Boolean get() = attention == 0
}

fun quotaSummary(snapshot: AccountsSnapshot): QuotaSummary {
    val problems = snapshot.engines.filter(::engineNeedsAttention)
    return QuotaSummary(problems.size, snapshot.engines.filter { it.pace?.verdict == PaceVerdict.TooHot }.map { it.engine }, problems.firstOrNull()?.engine)
}

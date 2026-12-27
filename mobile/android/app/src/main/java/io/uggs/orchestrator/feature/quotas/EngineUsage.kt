package io.uggs.orchestrator.feature.quotas

import androidx.compose.runtime.Immutable
import io.uggs.orchestrator.core.model.Account
import io.uggs.orchestrator.core.model.EngineAccounts
import io.uggs.orchestrator.core.model.PaceVerdict
import io.uggs.orchestrator.core.model.PoolCode
import io.uggs.orchestrator.core.time.epochMillis
import io.uggs.orchestrator.domain.ReadingAgeValue
import io.uggs.orchestrator.domain.WindowLabel
import io.uggs.orchestrator.domain.WindowReading
import io.uggs.orchestrator.domain.accountName
import io.uggs.orchestrator.domain.elapsedFraction
import io.uggs.orchestrator.domain.readingAge
import io.uggs.orchestrator.domain.windowLabel
import io.uggs.orchestrator.domain.windowReading
import kotlin.math.roundToInt

/*
 * What an engine's accounts add up to, as plain values, by the rules of the console (`verdict/quota.ts`,
 * `accounts/accounts-verdict.ts`): a window is the mean of the accounts that can work and report it, an unmeasured account
 * is never 0 %, the pace word is the server's. Overview and Accounts say the same from it. No Android types: unit tested
 * on the JVM (`EngineUsageTest`).
 */

/** One window of an engine: the mean over its usable accounts, and the account nearest its limit, which a mean hides. */
@Immutable
data class PoolWindow(
    val label: WindowLabel,
    val percent: Double,
    /** Share of the period that has passed (0..1): the tick on the bar. */
    val elapsed: Float?,
    /** Accounts behind the mean, and the accounts asked. */
    val reporting: Int,
    val of: Int,
    val highestName: String,
    val highestPercent: Double,
)

/** How a mean is read; null where it says nothing new (one account, or all of them alike). */
sealed interface Coverage {
    /** "average of 3 · highest 53% (Reviews)"; with [reporting] below [of], "average of 2 of 3". */
    data class Average(val reporting: Int, val of: Int, val highest: Pair<String, Int>?) : Coverage
    /** "1 of 3 accounts read". */
    data class OneRead(val of: Int) : Coverage
}

fun coverage(window: PoolWindow): Coverage? {
    if (window.of <= 1) return null
    if (window.reporting == 1) return Coverage.OneRead(window.of)
    val highest = window.highestPercent.roundToInt()
    val apart = highest != window.percent.roundToInt()
    if (!apart && window.reporting == window.of) return null
    return Coverage.Average(window.reporting, window.of, if (apart) window.highestName to highest else null)
}

/** Why an engine has no window to draw. */
enum class NoUsage { NoUsableAccount, NotReported, SinceReset, NoReading }

/** A sign-in only the operator can repair, or no account left that can work. */
sealed interface SignInState {
    data class Attention(val count: Int) : SignInState
    data class Unchecked(val count: Int) : SignInState
    data object NoUsable : SignInState
}

/** An engine's quota in words beside its bars; only a limit that comes before the reset warns. */
enum class QuotaWord(val warns: Boolean) { NoRoom(true), AtLimit(true), RunsOut(true), Near(false) }

/** When an account gets quota back first. [account]: only one of several gets it, so it is named. */
@Immutable
data class NextReset(val at: Long, val short: Boolean, val account: String?)

/** The figure behind the pace word. */
sealed interface PaceDetail {
    /** "all accounts full in 5 d 21 h"; [at] in the past: full now. */
    data class Full(val at: Long, val pooled: Boolean) : PaceDetail
    /** "52% will go unused". */
    data class Unused(val points: Int, val pooled: Boolean) : PaceDetail
    /** Near its limit, but the window resets first. */
    data object ResetsFirst : PaceDetail
}

@Immutable
data class PaceLine(val verdict: PaceVerdict, val detail: PaceDetail?, val action: String?)

@Immutable
data class EngineUsage(
    val engine: String,
    val accounts: Int,
    val sessions: Int,
    val signIn: SignInState?,
    val short: PoolWindow?,
    val long: PoolWindow?,
    /** Kimi's two monthly windows. */
    val extra: List<PoolWindow>,
    val noUsage: NoUsage?,
    val word: QuotaWord?,
    /** The age of the oldest reading, only when one of them is the last known one. */
    val stale: ReadingAgeValue?,
    val reset: NextReset?,
    val pace: PaceLine?,
)

/** The means of an engine's windows, in the order its accounts report them. A window past its reset is left out. */
private fun poolWindows(usable: List<Account>, now: Long): Map<String, PoolWindow> {
    class Slot(val label: WindowLabel) { val values = mutableListOf<Double>(); val elapsed = mutableListOf<Float>(); var name = ""; var highest = -1.0 }
    val slots = LinkedHashMap<String, Slot>()
    for (account in usable) for (window in account.windows) {
        val percent = when (val reading = windowReading(window, now)) {
            is WindowReading.Current -> reading.percent
            is WindowReading.Stale -> reading.percent
            else -> continue
        }
        val key = window.slot?.takeIf { it == SHORT || it == LONG } ?: window.kind ?: continue
        val slot = slots.getOrPut(key) { Slot(windowLabel(window)) }
        slot.values += percent
        if (percent > slot.highest) { slot.highest = percent; slot.name = accountName(account) }
        elapsedFraction(account, window, now)?.let { slot.elapsed += it }
    }
    return slots.mapValues { (_, slot) ->
        PoolWindow(slot.label, slot.values.average(), slot.elapsed.takeIf { it.isNotEmpty() }?.average()?.toFloat(), slot.values.size, usable.size, slot.name, slot.highest)
    }
}

private const val SHORT = "short"
private const val LONG = "long"

/** The next long reset of the engine's switched-on accounts (one that waits for a sign-in gets its quota back too), else the next short one. */
private fun nextReset(accounts: List<Account>, now: Long): NextReset? {
    val enabled = accounts.filter { (it.state ?: "enabled") == "enabled" }
    fun soonest(slot: String) = enabled.filterNot { it.unlimited }.flatMap { account ->
        account.windows.filter { it.slot == slot }.mapNotNull { window -> epochMillis(window.resetsAt)?.takeIf { it > now }?.let { it to account } }
    }.minByOrNull { it.first }
    val long = soonest(LONG)
    val next = long ?: soonest(SHORT) ?: return null
    return NextReset(next.first, short = long == null, account = accountName(next.second).takeIf { enabled.size > 1 && it.isNotBlank() })
}

fun engineUsage(engine: EngineAccounts, now: Long): EngineUsage {
    val pool = engine.pool
    val usable = engine.accounts.filter { it.usable }
    val windows = poolWindows(usable, now)
    val short = windows[SHORT]
    val long = windows[LONG]
    val pooled = usable.size > 1
    // The pool code names a sign-in first, so "no account has headroom" is read from the count beside it.
    val noRoom = pool?.code == PoolCode.NearQuota || pool?.code == PoolCode.PoolNearQuota || (pooled && pool != null && pool.withHeadroom == 0)
    val atLimit = usable.isNotEmpty() && usable.all { (it.score ?: 0.0) >= 100 }
    val pace = engine.pace
    val hot = pace?.verdict == PaceVerdict.TooHot
    val word = when {
        atLimit -> if (pooled) QuotaWord.NoRoom else QuotaWord.AtLimit
        noRoom && hot -> QuotaWord.RunsOut
        noRoom -> QuotaWord.Near
        else -> null
    }
    val stale = usable.flatMap { it.windows }.filter { it.usedPercent != null && it.stale }.minByOrNull { epochMillis(it.observedAt) ?: Long.MAX_VALUE }
    return EngineUsage(
        engine = engine.engine,
        accounts = engine.accounts.size,
        sessions = engine.accounts.sumOf { it.sessions?.count ?: 0 },
        signIn = when (pool?.code) {
            PoolCode.LoginsAttention -> SignInState.Attention(pool.count.coerceAtLeast(1))
            PoolCode.LoginsUnchecked -> SignInState.Unchecked(pool.count.coerceAtLeast(1))
            PoolCode.NoUsable -> SignInState.NoUsable
            else -> null
        },
        short = short, long = long,
        extra = windows.filterKeys { it != SHORT && it != LONG }.values.toList(),
        noUsage = when {
            short != null || long != null -> null
            usable.isEmpty() -> NoUsage.NoUsableAccount
            usable.all { it.note == "unsupported" } -> NoUsage.NotReported
            usable.any { account -> account.windows.any { windowReading(it, now) is WindowReading.ResetPassed } } -> NoUsage.SinceReset
            else -> NoUsage.NoReading
        },
        word = word.takeIf { short != null || long != null },
        stale = stale?.let { readingAge(it, now) },
        reset = nextReset(engine.accounts, now),
        pace = pace?.takeIf { engine.accounts.isNotEmpty() }?.let { p ->
            val several = (p.pacedAccounts ?: usable.size) > 1
            val fits = p.verdict == PaceVerdict.OnCourse || p.verdict == PaceVerdict.Room
            val dry = epochMillis(p.dryFrom)
            val unused = p.unusedPoints
            PaceLine(
                p.verdict,
                detail = when {
                    noRoom && fits -> PaceDetail.ResetsFirst
                    p.verdict == PaceVerdict.Room && unused != null && unused > 0 -> PaceDetail.Unused(unused, several)
                    (p.verdict == PaceVerdict.TooHot || p.verdict == PaceVerdict.Tight) && dry != null -> PaceDetail.Full(dry, several)
                    else -> null
                },
                action = p.action?.takeIf { hot && it.isNotBlank() }?.let(::inPercent),
            )
        },
    )
}

/** The server advises in points; a person reads percent beside the bars (console `inPercent`). */
internal fun inPercent(text: String): String =
    text.replace(Regex(" points/h\\b"), "% per hour").replace(Regex("(\\d) points? expires? at reset"), "$1% will go unused").replace(Regex("(\\d) points?\\b"), "$1%")

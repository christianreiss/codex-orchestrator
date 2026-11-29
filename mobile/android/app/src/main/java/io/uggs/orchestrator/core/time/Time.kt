package io.uggs.orchestrator.core.time

import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import java.time.Instant

/** Wall and monotonic time, injectable for tests. */
interface Clock {
    /** Wall-clock epoch milliseconds (server timestamps compare against this). */
    fun now(): Long
    /** Monotonic milliseconds (backoff, TTLs); never jumps with the wall clock. */
    fun elapsed(): Long

    object System : Clock {
        override fun now(): Long = java.lang.System.currentTimeMillis()
        override fun elapsed(): Long = java.lang.System.nanoTime() / 1_000_000
    }
}

/** A settable clock for tests. */
class FakeClock(var nowMs: Long = 1_800_000_000_000L, var elapsedMs: Long = 1_000L) : Clock {
    override fun now(): Long = nowMs
    override fun elapsed(): Long = elapsedMs
    fun advance(ms: Long) { nowMs += ms; elapsedMs += ms }
}

/** Parses an RFC 3339 server timestamp; null for absent or malformed values (never "now"). */
fun parseInstant(value: String?): Instant? = value?.takeIf { it.isNotBlank() }?.let { runCatching { Instant.parse(it) }.getOrNull() }

fun epochMillis(value: String?): Long? = parseInstant(value)?.toEpochMilli()

/**
 * A distance in time split for display ("in 1 h 20 m", "43 h ago"): the UI formats it with its own
 * EN/DE strings. [past] is true when the target lies before now. Seconds are dropped above one minute.
 */
data class RelativeTime(val past: Boolean, val days: Long, val hours: Long, val minutes: Long, val seconds: Long) {
    val totalMinutes: Long get() = days * 24 * 60 + hours * 60 + minutes
    /** More than 24 h away: show weekday and time instead (PLAN §1.4 Quotas). */
    val beyondADay: Boolean get() = days > 1 || (days == 1L && (hours > 0 || minutes > 0))

    companion object {
        fun between(nowMs: Long, targetMs: Long): RelativeTime {
            val delta = targetMs - nowMs
            val abs = kotlin.math.abs(delta) / 1000
            return RelativeTime(delta < 0, abs / 86_400, (abs % 86_400) / 3_600, (abs % 3_600) / 60, if (abs < 60) abs else 0)
        }
    }
}

/**
 * One 1 s tick, for the few places that show a running timer ("Working 2m 10s"). Collect it only
 * while such a timer is visible (`collectAsStateWithLifecycle` stops it in the background).
 */
fun tick(clock: Clock = Clock.System, periodMs: Long = 1_000): Flow<Long> = flow {
    while (true) { emit(clock.now()); delay(periodMs) }
}

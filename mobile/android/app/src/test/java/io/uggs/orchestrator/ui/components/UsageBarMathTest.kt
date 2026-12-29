package io.uggs.orchestrator.ui.components

import io.uggs.orchestrator.core.model.Account
import io.uggs.orchestrator.core.model.UsageWindow
import io.uggs.orchestrator.domain.elapsedFraction
import io.uggs.orchestrator.domain.resetProgress
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.Instant

/** The usage bar's pure geometry: how far it is filled, and where the tick of the time passed stands. */
class UsageBarMathTest {
    private val now = Instant.parse("2026-12-27T12:00:00Z").toEpochMilli()

    @Test fun noReadingFillsNothing() = assertEquals(0f, barFill(null), 0f)

    @Test fun zeroFillsNothingButOnePercentKeepsASliver() {
        assertEquals(0f, barFill(0f), 0f)
        assertEquals(BAR_MIN_FRACTION, barFill(0.001f), 1e-6f)
        assertNotEquals(0f, barFill(0.01f))
    }

    @Test fun aReadingFillsItsShareAndAnOverflowingOneStopsAtTheEnd() {
        assertEquals(0.5f, barFill(0.5f), 1e-6f)
        assertEquals(1f, barFill(1.4f), 1e-6f)
        assertEquals(0f, barFill(-0.2f), 0f)
    }

    private fun weekly(used: Double, resetsAt: String? = "2026-12-30T12:00:00Z") = UsageWindow(slot = "long", kind = "weekly", usedPercent = used, resetsAt = resetsAt)

    @Test fun theTickOfALongWindowComesFromTheServersPaceMark() {
        // 62 % used, 8 points ahead of the linear pace: 54 % of the period has passed.
        assertEquals(0.54f, elapsedFraction(Account(paceMark = 8.0), weekly(62.0), now)!!, 1e-4f)
        // 30 % used, 12 points behind: 42 %.
        assertEquals(0.42f, elapsedFraction(Account(paceMark = -12.0), weekly(30.0), now)!!, 1e-4f)
    }

    @Test fun theTickNeverLeavesTheBar() {
        assertEquals(0f, elapsedFraction(Account(paceMark = 20.0), weekly(5.0), now)!!, 0f)
        assertEquals(1f, elapsedFraction(Account(paceMark = -30.0), weekly(99.0), now)!!, 0f)
    }

    @Test fun withoutAMarkTheResetTimeAndTheLengthOfTheWindowDecide() {
        // Three of seven days are left.
        assertEquals(4f / 7f, elapsedFraction(Account(), weekly(10.0), now)!!, 1e-4f)
        // One of five hours is left; the pace mark belongs to the long window and is not used here.
        val short = UsageWindow(slot = "short", kind = "five_hour", labelHours = 5.0, usedPercent = 42.0, resetsAt = "2026-12-27T13:00:00Z")
        assertEquals(0.8f, elapsedFraction(Account(paceMark = 8.0), short, now)!!, 1e-4f)
    }

    @Test fun theResetRingFollowsTheClockAloneAndNeedsNoReading() {
        assertEquals(4f / 7f, resetProgress(weekly(10.0), now)!!, 1e-4f)
        assertEquals("an old reading", 4f / 7f, resetProgress(weekly(10.0).copy(stale = true), now)!!, 1e-4f)
        assertEquals("no reading", 4f / 7f, resetProgress(weekly(10.0).copy(usedPercent = null), now)!!, 1e-4f)
        assertEquals("an estimated window of 8 hours", 0.75f, resetProgress(UsageWindow(slot = "short", kind = "emulated", labelHours = 8.0, emulated = true, resetsAt = "2026-12-27T14:00:00Z"), now)!!, 1e-4f)
        assertNull("the reset has passed", resetProgress(weekly(20.0, "2026-12-27T11:00:00Z"), now))
        assertNull("no reset time", resetProgress(weekly(20.0, null), now))
        assertNull("a month has no fixed length", resetProgress(weekly(20.0).copy(kind = "monthly"), now))
    }

    @Test fun noTickWhereTheTimePassedIsNotKnown() {
        assertNull("no reading", elapsedFraction(Account(paceMark = 1.0), UsageWindow(slot = "long", kind = "weekly"), now))
        assertNull("an old reading", elapsedFraction(Account(paceMark = 1.0), weekly(20.0).copy(stale = true), now))
        assertNull("the reset has passed", elapsedFraction(Account(paceMark = 1.0), weekly(20.0, "2026-12-27T11:00:00Z"), now))
        assertNull("an emulated window has no server period", elapsedFraction(Account(paceMark = 1.0), weekly(20.0).copy(emulated = true), now))
        assertNull("a calendar month has no fixed length", elapsedFraction(Account(), UsageWindow(slot = "long", kind = "monthly", usedPercent = 20.0, resetsAt = "2027-01-01T00:00:00Z"), now))
        assertNull("no reset time", elapsedFraction(Account(), weekly(20.0, null), now))
    }
}

package io.uggs.orchestrator.ui.components

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test

/** The ring gauge's pure geometry: sweep and even-pace tick. */
class UsageRingMathTest {
    @Test fun noReadingSweepsNothing() = assertEquals(0f, ringSweep(null), 0f)

    @Test fun zeroSweepsNothingButOnePercentKeepsASliver() {
        assertEquals(0f, ringSweep(0f), 0f)
        assertEquals(RING_MIN_FRACTION * 360f, ringSweep(0.001f), 1e-4f)
        assertNotEquals(0f, ringSweep(0.01f))
    }

    @Test fun aReadingSweepsItsShareOfTheCircle() {
        assertEquals(180f, ringSweep(0.5f), 1e-4f)
        assertEquals(360f, ringSweep(1f), 1e-4f)
    }

    @Test fun anOverflowingReadingStaysOnOneTurn() {
        assertEquals(360f, ringSweep(1.4f), 1e-4f)
        assertEquals(0f, ringSweep(-0.2f), 0f)
    }

    @Test fun theTickStandsWhereAnEvenPaceWouldBe() {
        // 62 % used, 8 points ahead of the linear pace: even pace would be at 54 %.
        assertEquals(0.54f, paceTickFraction(62.0, 8.0), 1e-4f)
        // 30 % used, 12 points behind: even pace would be at 42 %.
        assertEquals(0.42f, paceTickFraction(30.0, -12.0), 1e-4f)
        assertEquals(0.5f, paceTickFraction(50.0, 0.0), 1e-4f)
    }

    @Test fun theTickNeverLeavesTheCircle() {
        assertEquals(0f, paceTickFraction(5.0, 20.0), 0f)
        assertEquals(1f, paceTickFraction(99.0, -30.0), 0f)
    }
}

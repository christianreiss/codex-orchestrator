package io.uggs.orchestrator.feature.approvals

import org.junit.Assert.assertEquals
import org.junit.Test

class ApprovalTextTest {
    @Test fun countdownShowsMinutesAndSeconds() {
        assertEquals("0:00", countdown(-5_000))
        assertEquals("0:42", countdown(42_400))
        assertEquals("4:05", countdown(245_000))
        assertEquals("1:02:05", countdown(3_725_000))
    }

    @Test fun oneHourIsTheDefaultAndOneOfTheChoices() {
        assertEquals(60, APPROVAL_DEFAULT_MINUTES)
        assertEquals(listOf(15, 60, 480), APPROVAL_DURATIONS)
    }
}

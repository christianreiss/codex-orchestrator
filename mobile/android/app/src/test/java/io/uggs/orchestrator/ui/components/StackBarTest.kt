package io.uggs.orchestrator.ui.components

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class StackBarTest {
    @Test fun partsAreAsWideAsTheirShareWithoutTheGaps() {
        assertEquals(listOf(49f, 0f, 49f), shareWidths(listOf(3, 0, 3), width = 100f, gap = 2f, least = 6f))
        assertEquals(listOf(100f), shareWidths(listOf(4), 100f, 2f, 6f))
        assertEquals("nothing counted: only the track", listOf(0f, 0f), shareWidths(listOf(0, 0), 100f, 2f, 6f))
    }

    @Test fun aSmallPartStaysVisibleAndTheBarNeverGrows() {
        val widths = shareWidths(listOf(1, 500, 1), width = 100f, gap = 2f, least = 6f)
        assertEquals(6f, widths.first(), 0.001f); assertEquals(6f, widths.last(), 0.001f)
        assertEquals("parts and gaps fill the bar", 96f, widths.sum(), 0.01f)
        // More parts than there is room for: all of them alike, none pushed out.
        val tight = shareWidths(List(20) { 1 }, width = 60f, gap = 2f, least = 6f)
        assertTrue(tight.all { it > 0f }); assertTrue(tight.sum() + 19 * 2f <= 60.01f)
    }
}

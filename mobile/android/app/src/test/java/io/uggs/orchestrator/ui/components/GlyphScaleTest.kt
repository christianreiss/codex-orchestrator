package io.uggs.orchestrator.ui.components

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.PriorityHigh
import org.junit.Test

/** FR-33: a status or engine glyph keeps pace with the word beside it (WCAG 1.4.4 cue still readable at 200 % text). */
class GlyphScaleTest {
    /** Inter's cap height is 0.727 em; the status words are 14 sp (labelLarge, bodyMedium), the glyphs 16 dp. */
    private fun glyphToCapHeight(fontScale: Float, scaled: Boolean): Double {
        val glyph = 16.0 * if (scaled) glyphScale(fontScale) else 1f
        val cap = 14.0 * fontScale * 0.727
        return glyph / cap
    }

    @Test fun glyphsGrowWithTheFontScaleUpToOneAndAHalf() {
        assertEquals(1f, glyphScale(0.85f), 0f)
        assertEquals(1f, glyphScale(1f), 0f)
        assertEquals(1.3f, glyphScale(1.3f), 0f)
        assertEquals(1.5f, glyphScale(2f), 0f)
    }

    @Test fun atTwiceTheTextTheGlyphIsAtLeastThreeQuartersOfTheCapHeightWhereAFixedGlyphWasBarelyThere() {
        assertTrue("scaled ${glyphToCapHeight(2f, true)}", glyphToCapHeight(2f, true) >= 0.75)
        assertTrue("scaled at 1.3", glyphToCapHeight(1.3f, true) >= 0.75)
        // The fixed 16 dp glyph reads 0.78 of the cap height at 2.0, but a status line that wraps to its own line top-aligned
        // made it look 0.6 (FR-33); the scaled one is 1.18 and is centred on the first line.
        assertTrue(glyphToCapHeight(2f, false) < glyphToCapHeight(2f, true))
    }

    /** One Needs-you glyph on every surface: "!" (the contract's glyph), never the "i" of plain information. */
    @Test fun needsYouIsTheExclamationGlyphAndNoticesKeepTheInfoGlyph() {
        assertEquals(Icons.Rounded.PriorityHigh.name, AppIcons.Attention.name)
        assertEquals(Icons.Rounded.Info.name, AppIcons.Info.name)
        assertTrue(AppIcons.Attention.name != AppIcons.Info.name)
        assertEquals(AppIcons.Attention, StatusTone.Attention.defaultIcon())
    }
}

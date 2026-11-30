package io.uggs.orchestrator.ui.theme

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** PLAN §1.7: every text/background token pair reaches 4.5:1 in both themes, computed from the token table. */
class ContrastTest {
    private fun failures(scheme: PaletteScheme) = Palette.textPairs(scheme)
        .mapValues { (_, pair) -> Contrast.ratio(pair.first, pair.second) }
        .filterValues { it < Contrast.TEXT_MIN }

    @Test fun everyLightTextPairReachesAA() {
        val failed = failures(Palette.Light)
        assertTrue("light pairs below ${Contrast.TEXT_MIN}: $failed", failed.isEmpty())
    }

    @Test fun everyDarkTextPairReachesAA() {
        val failed = failures(Palette.Dark)
        assertTrue("dark pairs below ${Contrast.TEXT_MIN}: $failed", failed.isEmpty())
    }

    @Test fun thePairTableCoversStatusOnContainersAndEverySurfaceStep() {
        val pairs = Palette.textPairs(Palette.Light)
        listOf("ok/okContainer", "attention/attentionContainer", "warning/warningContainer", "onErrorContainer/errorContainer").forEach {
            assertTrue("missing $it", it in pairs)
        }
        // Six surface steps × eight foregrounds.
        assertEquals(48, pairs.keys.count { it.contains("/surface") })
    }

    @Test fun statusWordsStayReadableOnTheSelectedRowTint() {
        // AN6: the selected two-pane row is secondaryContainer; idle was 4.49:1 (light) and 3.58:1 (dark) there.
        listOf(Palette.Light, Palette.Dark).forEach { scheme ->
            val pairs = Palette.textPairs(scheme).filterKeys { it.endsWith("/secondaryContainer") && it != "onSecondaryContainer/secondaryContainer" }
            assertEquals(7, pairs.size)
            pairs.forEach { (name, pair) -> assertTrue("$name ${Contrast.ratio(pair.first, pair.second)}", Contrast.ratio(pair.first, pair.second) >= Contrast.TEXT_MIN) }
        }
    }

    @Test fun outlinedButtonEdgesStayVisibleOnEverySurfaceAndTheRowTint() {
        // AN7 R1-11: outlineVariant was 1.2:1 on the dark selected row; the border now uses outline.
        listOf(Palette.Light, Palette.Dark).forEach { scheme ->
            val pairs = Palette.boundaryPairs(scheme)
            assertTrue("outline/secondaryContainer" in pairs)
            pairs.forEach { (name, pair) -> assertTrue("$name ${Contrast.ratio(pair.first, pair.second)}", Contrast.ratio(pair.first, pair.second) >= Contrast.BOUNDARY_MIN) }
        }
    }

    @Test fun contrastMatchesTheWcagReferenceValues() {
        assertEquals(21.0, Contrast.ratio(0xFF000000, 0xFFFFFFFF), 0.01)
        assertEquals(1.0, Contrast.ratio(0xFF777777, 0xFF777777), 0.001)
        // #767676 on white is the classic 4.54:1 AA boundary.
        assertEquals(4.54, Contrast.ratio(0xFF767676, 0xFFFFFFFF), 0.01)
    }

    @Test fun primaryAndPageAreTheBrandValues() {
        assertEquals(0xFF3B4FD8, Palette.Light.primary)
        assertEquals(0xFFBAC3FF, Palette.Dark.primary)
        assertEquals(0xFFFBFBFE, Palette.Light.surface)
        assertEquals(0xFF121318, Palette.Dark.surface)
    }
}

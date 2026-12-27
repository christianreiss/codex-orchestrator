package io.uggs.orchestrator.ui.theme

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Every text/background token pair reaches 4.5:1 in both themes, computed from the token table. */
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
        listOf("ok/okContainer", "attention/attentionContainer", "onAttentionFill/attentionFill", "onErrorContainer/errorContainer").forEach {
            assertTrue("missing $it", it in pairs)
        }
        // Six surface steps × seven foregrounds.
        assertEquals(42, pairs.keys.count { it.contains("/surface") })
    }

    @Test fun statusWordsStayReadableOnTheSelectedRowTint() {
        // AN6: the selected two-pane row is secondaryContainer; idle was 4.49:1 (light) and 3.58:1 (dark) there.
        listOf(Palette.Light, Palette.Dark).forEach { scheme ->
            val pairs = Palette.textPairs(scheme).filterKeys { it.endsWith("/secondaryContainer") && it != "onSecondaryContainer/secondaryContainer" }
            assertEquals(6, pairs.size)
            pairs.forEach { (name, pair) -> assertTrue("$name ${Contrast.ratio(pair.first, pair.second)}", Contrast.ratio(pair.first, pair.second) >= Contrast.TEXT_MIN) }
        }
    }

    @Test fun buttonEdgesStayVisibleOnEverythingTheyLieOn() {
        // Quieter than a field's edge, but never lost: outlineVariant was 1.2:1 on the dark selected row and answers read as plain text.
        listOf("light" to Palette.Light, "dark" to Palette.Dark).forEach { (theme, scheme) ->
            Palette.buttonEdgePairs(scheme).forEach { (name, pair) ->
                val ratio = Contrast.ratio(pair.first, pair.second)
                assertTrue("$theme $name $ratio", ratio >= BUTTON_EDGE_MIN)
            }
        }
    }

    @Test fun fieldEdgesAndMarksStayVisibleOnEverySurfaceAndTheRowTint() {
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
        // Pine on a white page, the console's values (frontend/src/lib/styles/tokens.css).
        assertEquals(0xFF165A43, Palette.Light.primary)
        assertEquals(0xFF8CD4BA, Palette.Dark.primary)
        assertEquals(0xFFFFFFFF, Palette.Light.surface)
        assertEquals(0xFF171C1C, Palette.Dark.surface)
    }

    /** The marks that stand at an avatar without a word of their own: something is there, it waits for you, it failed. */
    private fun PaletteScheme.marks() = linkedMapOf("live" to live, "attentionMark" to attentionMark, "error" to error)

    @Test fun theMarksStayApartAlsoUnderColourVisionDeficiency() {
        listOf("light" to Palette.Light, "dark" to Palette.Dark).forEach { (theme, scheme) ->
            val all = scheme.marks().entries.toList()
            val close = all.flatMapIndexed { i, a -> all.drop(i + 1).map { b -> "$theme ${a.key} vs ${b.key}" to Contrast.worstCvdDeltaE(a.value, b.value) } }
                .filter { it.second < CVD_MARK_MIN }
            assertTrue("marks under CVD ΔE $CVD_MARK_MIN: $close", close.isEmpty())
        }
    }

    @Test fun deltaE2000MatchesTheSharmaReferencePairs() {
        // Sharma, Wu, Dalal 2005, Table 1 (pairs 1, 2, 7, 11), Lab inputs.
        fun de(l1: Double, a1: Double, b1: Double, l2: Double, a2: Double, b2: Double) = Contrast.deltaE2000(Contrast.Lab(l1, a1, b1), Contrast.Lab(l2, a2, b2))
        assertEquals(2.0425, de(50.0, 2.6772, -79.7751, 50.0, 0.0, -82.7485), 0.0001)
        assertEquals(2.8615, de(50.0, 3.1571, -77.2803, 50.0, 0.0, -82.7485), 0.0001)
        assertEquals(1.0000, de(50.0, 2.5, 0.0, 50.0, 3.2972, 0.0), 0.0001)
        assertEquals(4.3065, de(50.0, 2.5, 0.0, 50.0, 0.0, -2.5), 0.0001)
        assertEquals(0.0, Contrast.deltaE2000(0xFF123456, 0xFF123456), 0.0)
    }

    @Test fun theColourVisionSimulationIsWired() {
        // The shared anchor with the console's and the terminal's palette tests.
        assertEquals(0.82, Contrast.deltaE2000(0xFFC4C84A, 0xFFFABD42, Contrast.Cvd.Protan), 0.05)
        // The simulation changes nothing for a grey.
        assertEquals(0.0, Contrast.deltaE2000(0xFF808080, 0xFF808080, Contrast.Cvd.Deutan), 1e-9)
        Contrast.Cvd.entries.forEach { cvd -> cvd.matrix.forEach { row -> assertEquals(1.0, row.sum(), 0.001) } }
    }

    private companion object {
        /** Under 8 a second cue is needed; the row always says the state in words too (WCAG 1.4.1). */
        const val CVD_MARK_MIN = 6.0
        /** A button is known by its label; its edge only has to be seen. */
        const val BUTTON_EDGE_MIN = 1.4
    }
}

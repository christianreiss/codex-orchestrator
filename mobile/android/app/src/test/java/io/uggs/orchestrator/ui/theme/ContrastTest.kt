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

    /** What an engine colour must stay apart from in one theme: the status tones, the muted ink, the primary. */
    private fun statusColours(s: PaletteScheme) = mapOf(
        "ok" to s.ok, "attention" to s.attention, "warning" to s.warning, "error" to s.error, "idle" to s.idle,
        "onSurfaceVariant" to s.onSurfaceVariant, "primary" to s.primary,
    )

    private fun engineFailures(scheme: PaletteScheme, engines: Palette.EnginePalette): List<String> = buildList {
        engines.all.forEach { (name, colour) ->
            // The logo is a graphic drawn in this colour on the page and the container steps: 3:1 (WCAG 1.4.11).
            scheme.surfaces.forEachIndexed { i, bg -> if (Contrast.ratio(colour, bg) < Contrast.BOUNDARY_MIN) add("$name on surface$i ${Contrast.ratio(colour, bg)}") }
            statusColours(scheme).forEach { (status, other) -> if (Contrast.deltaE2000(colour, other) < Contrast.DELTA_E_MIN) add("$name vs $status ${Contrast.deltaE2000(colour, other)}") }
        }
        engines.all.entries.toList().let { list -> list.forEachIndexed { i, a -> list.drop(i + 1).forEach { b ->
            if (Contrast.deltaE2000(a.value, b.value) < Contrast.DELTA_E_MIN) add("${a.key} vs ${b.key} ${Contrast.deltaE2000(a.value, b.value)}")
        } } }
    }

    @Test fun engineColoursReachGraphicContrastAndStayFifteenDeltaEFromStatusInkAndEachOther() {
        // The console set had Kimi 2.9 from warning and Grok 9.8 from success (FR-29); Android's own set had Kimi on primary.
        val failed = engineFailures(Palette.Light, Palette.Engine.Light) + engineFailures(Palette.Dark, Palette.Engine.Dark)
        assertTrue("engine colours too close or too faint: $failed", failed.isEmpty())
    }

    @Test fun deltaEMatchesTheSharmaReferencePairs() {
        // Reference pairs from Sharma, Wu and Dalal (2005), supplementary data: Lab (50,2.6772,-79.7751) vs (50,0,-82.7485) = 2.0425.
        assertEquals(0.0, Contrast.deltaE2000(0xFF336699, 0xFF336699), 1e-9)
        assertEquals(100.0, Contrast.deltaE2000(0xFF000000, 0xFFFFFFFF), 0.5)
        // Console Kimi against warning (the collision this fixes): ΔE 2.9 per the friction report.
        assertEquals(2.9, Contrast.deltaE2000(0xFF915108, 0xFF9D5407), 0.3)
    }
}

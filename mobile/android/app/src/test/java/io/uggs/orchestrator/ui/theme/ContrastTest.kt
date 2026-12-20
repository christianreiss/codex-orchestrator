package io.uggs.orchestrator.ui.theme

import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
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
        // Signal blue, the console's primary (phase 6, direction B).
        assertEquals(0xFF0A54CD, Palette.Light.primary)
        assertEquals(0xFF61A6FA, Palette.Dark.primary)
        assertEquals(0xFFFBFBFE, Palette.Light.surface)
        assertEquals(0xFF121318, Palette.Dark.surface)
    }

    // ---- Engine colours (personas): one constraint set with the console and terminal palette tests ----

    private fun schemes() = listOf("light" to (Palette.Light to Palette.Engine.LIGHT), "dark" to (Palette.Dark to Palette.Engine.DARK))

    private fun Palette.Personas.all() = linkedMapOf("codex" to codex, "claude" to claude, "grok" to grok, "kimi" to kimi)

    /** Everything an engine colour must not be mistaken for: status colours, muted inks, the unknown-engine outline, body text, primary. */
    private fun PaletteScheme.lookAlikes() = linkedMapOf(
        "ok" to ok, "attention" to attention, "warning" to warning, "error" to error, "idle" to idle,
        "onSurfaceVariant" to onSurfaceVariant, "outline" to outline, "onSurface" to onSurface, "primary" to primary,
    )

    /** The warning-class and danger-class colours: a persona must stay apart from them under colour-vision deficiency too. */
    private fun PaletteScheme.alarms() = linkedMapOf("attention" to attention, "warning" to warning, "error" to error)

    /** Success, primary (links, "Working") and the muted inks: a persona must not collapse onto them under colour-vision deficiency. */
    private fun PaletteScheme.quiet() = linkedMapOf("ok" to ok, "primary" to primary, "idle" to idle, "onSurfaceVariant" to onSurfaceVariant, "outline" to outline)

    /** Every tier an avatar or logo is drawn on: the six surfaces and the selected-row tint. */
    private fun PaletteScheme.tiers() = surfaces + secondaryContainer

    /** [fg] at [alpha] over [bg], 8 bit per channel (the avatar's tint disc). */
    private fun over(fg: Long, bg: Long, alpha: Float): Long {
        fun ch(v: Long, shift: Int) = (v shr shift) and 0xFF
        fun mix(shift: Int) = Math.round(alpha * ch(fg, shift) + (1 - alpha) * ch(bg, shift)).toLong()
        return 0xFF000000 or (mix(16) shl 16) or (mix(8) shl 8) or mix(0)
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
        // The shared anchor of the three palette tests: the old olive Grok against the console's dark amber under protanopia.
        assertEquals(0.82, Contrast.deltaE2000(0xFFC4C84A, 0xFFFABD42, Contrast.Cvd.Protan), 0.05)
        // The simulation changes nothing for a grey.
        assertEquals(0.0, Contrast.deltaE2000(0xFF808080, 0xFF808080, Contrast.Cvd.Deutan), 1e-9)
        Contrast.Cvd.entries.forEach { cvd -> cvd.matrix.forEach { row -> assertEquals(1.0, row.sum(), 0.001) } }
    }

    @Test fun theEngineColoursAreTheContractValues() {
        // docs/contracts/status-terms.json `personas`, byte-identical on the console, the terminal and here.
        assertEquals(CONTRACT, mapOf("light" to Palette.Engine.LIGHT.all(), "dark" to Palette.Engine.DARK.all()))
        // When the contract is in the tree, it is the source: the app must carry exactly its values.
        val file = generateSequence(java.io.File(System.getProperty("user.dir")).absoluteFile) { it.parentFile }
            .map { java.io.File(it, "docs/contracts/status-terms.json") }.firstOrNull { it.isFile } ?: return
        val personas = kotlinx.serialization.json.Json.parseToJsonElement(file.readText()).jsonObject.getValue("personas").jsonObject
        CONTRACT.forEach { (theme, engines) -> engines.forEach { (engine, value) ->
            val hex = personas.getValue(engine).jsonObject.getValue(theme).jsonPrimitive.content
            assertEquals("$theme $engine in ${file.path}", value, 0xFF000000 or hex.removePrefix("#").toLong(16))
        } }
    }

    @Test fun everyEngineColourIsAtLeast15DeltaEFromStatusMutedInkBodyTextAndPrimary() {
        schemes().forEach { (theme, pair) ->
            val (scheme, personas) = pair
            val failures = personas.all().flatMap { (engine, colour) ->
                scheme.lookAlikes().map { (other, value) -> "$theme $engine vs $other" to Contrast.deltaE2000(colour, value) }
            }.filter { it.second < Contrast.PERSONA_DELTA_E_MIN }
            assertTrue("engine colours under ΔE ${Contrast.PERSONA_DELTA_E_MIN}: $failures", failures.isEmpty())
        }
    }

    @Test fun everyEngineColourIsAGraphicOnTheRingTrackAndOnTheRingNumeralTint() {
        // Ring gauges (Quotas) fill with the engine colour on `surfaceContainerHighest` (the track), 3:1 for a graphic.
        schemes().forEach { (theme, pair) ->
            val (scheme, personas) = pair
            val failures = personas.all().map { (engine, colour) -> "$theme $engine" to Contrast.ratio(colour, scheme.surfaceContainerHighest) }
                .filter { it.second < Contrast.BOUNDARY_MIN }
            assertTrue("engine colours under ${Contrast.BOUNDARY_MIN}:1 on the ring track: $failures", failures.isEmpty())
        }
    }

    @Test fun everyEngineColourIsAtLeast15DeltaEFromEveryOtherEngine() {
        schemes().forEach { (theme, pair) ->
            val all = pair.second.all().entries.toList()
            val failures = all.flatMapIndexed { i, a -> all.drop(i + 1).map { b -> "$theme ${a.key} vs ${b.key}" to Contrast.deltaE2000(a.value, b.value) } }
                .filter { it.second < Contrast.PERSONA_DELTA_E_MIN }
            assertTrue("engine pairs under ΔE ${Contrast.PERSONA_DELTA_E_MIN}: $failures", failures.isEmpty())
        }
    }

    @Test fun underColourVisionDeficiencyEveryEngineStaysApartFromWarningDangerAndTheOtherEngines() {
        schemes().forEach { (theme, pair) ->
            val (scheme, personas) = pair
            val alarms = personas.all().flatMap { (engine, colour) ->
                scheme.alarms().map { (other, value) -> "$theme $engine vs $other" to Contrast.worstCvdDeltaE(colour, value) }
            }.filter { it.second < CVD_ALARM_MIN }
            assertTrue("engine colours under CVD ΔE $CVD_ALARM_MIN from warning or danger: $alarms", alarms.isEmpty())
            val all = personas.all().entries.toList()
            val pairs = all.flatMapIndexed { i, a -> all.drop(i + 1).map { b -> "$theme ${a.key} vs ${b.key}" to Contrast.worstCvdDeltaE(a.value, b.value) } }
                .filter { it.second < CVD_PERSONA_MIN }
            assertTrue("engine pairs under CVD ΔE $CVD_PERSONA_MIN: $pairs", pairs.isEmpty())
        }
    }

    @Test fun underColourVisionDeficiencyEveryEngineStaysApartFromSuccessPrimaryAndMutedInk() {
        // Claude's old violet against primary under deuteranopia was 1.1 (review 2, P1-11).
        assertTrue(Contrast.worstCvdDeltaE(0xFFB486F3, Palette.Dark.primary) < 2.0)
        schemes().forEach { (theme, pair) ->
            val (scheme, personas) = pair
            val quiet = personas.all().flatMap { (engine, colour) ->
                scheme.quiet().map { (other, value) -> "$theme $engine vs $other" to Contrast.worstCvdDeltaE(colour, value) }
            }.filter { it.second < CVD_QUIET_MIN }
            assertTrue("engine colours under CVD ΔE $CVD_QUIET_MIN from success, primary or muted ink: $quiet", quiet.isEmpty())
        }
    }

    @Test fun everyEngineColourReachesThreeToOneOnEveryTierAlsoAsALogoOnItsOwnTint() {
        schemes().forEach { (theme, pair) ->
            val (scheme, personas) = pair
            val failures = personas.all().flatMap { (engine, colour) ->
                scheme.tiers().flatMapIndexed { i, bg ->
                    listOf("$theme $engine/tier$i" to Contrast.ratio(colour, bg), "$theme $engine on its tint/tier$i" to Contrast.ratio(colour, over(colour, bg, Palette.ENGINE_TINT_ALPHA)))
                }
            }.filter { it.second < Contrast.BOUNDARY_MIN }
            assertTrue("engine colours under ${Contrast.BOUNDARY_MIN}:1: $failures", failures.isEmpty())
        }
    }

    @Test fun grokMarginsAreRecorded() {
        // Grok light re-picked again (#78775E; dark #9B9931 unchanged) for the success floor; the margins, measured on this app's tokens.
        val (light, dark) = Palette.Light to Palette.Dark
        val lg = Palette.Engine.LIGHT.grok; val dg = Palette.Engine.DARK.grok
        assertEquals(3.12, light.tiers().minOf { Contrast.ratio(lg, over(lg, it, Palette.ENGINE_TINT_ALPHA)) }, 0.01)
        assertEquals(3.28, dark.tiers().minOf { Contrast.ratio(dg, over(dg, it, Palette.ENGINE_TINT_ALPHA)) }, 0.01)
        assertEquals(19.07, Contrast.deltaE2000(lg, light.warning), 0.05)
        assertEquals(18.89, Contrast.deltaE2000(dg, dark.warning), 0.05)
        assertEquals(15.06, light.alarms().values.minOf { Contrast.worstCvdDeltaE(lg, it) }, 0.05)
        assertEquals(12.52, dark.alarms().values.minOf { Contrast.worstCvdDeltaE(dg, it) }, 0.05)
        // Before the re-pick: Android's own olive against its warning amber, protanopia (dark) 0.90.
        assertTrue(Contrast.deltaE2000(0xFFC0CA48, 0xFFF2C14E, Contrast.Cvd.Protan) < 1.0)
    }

    private companion object {
        const val CVD_ALARM_MIN = 8.0
        const val CVD_PERSONA_MIN = 6.0
        const val CVD_QUIET_MIN = 6.0
        val CONTRACT = mapOf(
            "light" to linkedMapOf("codex" to 0xFF007C8F, "claude" to 0xFF6F2E9E, "grok" to 0xFF78775E, "kimi" to 0xFF9D155E),
            "dark" to linkedMapOf("codex" to 0xFF3FC4DE, "claude" to 0xFF9D74FB, "grok" to 0xFF9B9931, "kimi" to 0xFFCD79C2),
        )
    }
}

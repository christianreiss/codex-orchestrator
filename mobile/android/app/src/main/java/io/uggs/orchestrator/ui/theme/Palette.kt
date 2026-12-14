package io.uggs.orchestrator.ui.theme

/**
 * The colour token table ("calm operations console"): slate neutrals, one signal-blue accent,
 * status by shape plus tone. Plain ARGB values so the contrast test runs on the JVM without Compose.
 *
 * Deviation from the plan table (reported in AN0b): the light `ok`, `attention`, `warning` and `idle`
 * foregrounds are darkened by a few lightness points (same hue), because the plan values reach only
 * 4.0–4.3:1 on their containers and on `surfaceContainerHigh`; the plan also requires ≥ 4.5:1.
 * AN6: `idle` is a little darker (light) and lighter (dark) than AN0b's value so it also reaches 4.5:1 on
 * `secondaryContainer`, the tint of the selected Inbox row in a two-pane window.
 */
data class PaletteScheme(
    val primary: Long, val onPrimary: Long,
    val primaryContainer: Long, val onPrimaryContainer: Long,
    val secondary: Long, val onSecondary: Long,
    val secondaryContainer: Long, val onSecondaryContainer: Long,
    val tertiary: Long, val onTertiary: Long,
    val tertiaryContainer: Long, val onTertiaryContainer: Long,
    val surface: Long, val surfaceDim: Long, val surfaceBright: Long,
    val surfaceContainerLowest: Long, val surfaceContainerLow: Long, val surfaceContainer: Long,
    val surfaceContainerHigh: Long, val surfaceContainerHighest: Long,
    val onSurface: Long, val onSurfaceVariant: Long,
    val inverseSurface: Long, val inverseOnSurface: Long, val inversePrimary: Long,
    val outline: Long, val outlineVariant: Long,
    val error: Long, val onError: Long, val errorContainer: Long, val onErrorContainer: Long,
    val ok: Long, val okContainer: Long, val onOkContainer: Long,
    val attention: Long, val attentionContainer: Long, val onAttentionContainer: Long,
    val warning: Long, val warningContainer: Long, val onWarningContainer: Long,
    val idle: Long,
    val scrim: Long = 0xFF000000,
) {
    /** The backgrounds text is drawn on: the page and every container step. */
    val surfaces: List<Long> get() = listOf(surface, surfaceContainerLowest, surfaceContainerLow, surfaceContainer, surfaceContainerHigh, surfaceContainerHighest)
}

object Palette {
    val Light = PaletteScheme(
        primary = 0xFF0A54CD, onPrimary = 0xFFFFFFFF,
        primaryContainer = 0xFFD9E3FF, onPrimaryContainer = 0xFF001B3F,
        secondary = 0xFF5A5D72, onSecondary = 0xFFFFFFFF,
        secondaryContainer = 0xFFDFE1F9, onSecondaryContainer = 0xFF171B2C,
        tertiary = 0xFF75546F, onTertiary = 0xFFFFFFFF,
        tertiaryContainer = 0xFFFFD7F5, onTertiaryContainer = 0xFF2C1229,
        surface = 0xFFFBFBFE, surfaceDim = 0xFFDBD9E0, surfaceBright = 0xFFFBFBFE,
        surfaceContainerLowest = 0xFFFFFFFF, surfaceContainerLow = 0xFFF4F5FA, surfaceContainer = 0xFFEEEFF5,
        surfaceContainerHigh = 0xFFE8E9F0, surfaceContainerHighest = 0xFFE2E3EA,
        onSurface = 0xFF1A1B21, onSurfaceVariant = 0xFF45464F,
        inverseSurface = 0xFF2F3036, inverseOnSurface = 0xFFF2F0F7, inversePrimary = 0xFF61A6FA,
        outline = 0xFF767680, outlineVariant = 0xFFC6C6D0,
        error = 0xFFBA1A1A, onError = 0xFFFFFFFF, errorContainer = 0xFFFFDAD6, onErrorContainer = 0xFF93000A,
        ok = 0xFF1B7347, okContainer = 0xFFCDEFD9, onOkContainer = 0xFF0A3820,
        attention = 0xFF945500, attentionContainer = 0xFFFFDDB5, onAttentionContainer = 0xFF4A2800,
        warning = 0xFF855D00, warningContainer = 0xFFFFE08A, onWarningContainer = 0xFF3D2B00,
        idle = 0xFF5F616C,
    )

    val Dark = PaletteScheme(
        primary = 0xFF61A6FA, onPrimary = 0xFF00274F,
        primaryContainer = 0xFF0D3270, onPrimaryContainer = 0xFFD6E4FF,
        secondary = 0xFFC3C5DD, onSecondary = 0xFF2C2F42,
        secondaryContainer = 0xFF343849, onSecondaryContainer = 0xFFDFE1F9,
        tertiary = 0xFFE4BADA, onTertiary = 0xFF43273F,
        tertiaryContainer = 0xFF5C3D57, onTertiaryContainer = 0xFFFFD7F5,
        surface = 0xFF121318, surfaceDim = 0xFF121318, surfaceBright = 0xFF38393F,
        surfaceContainerLowest = 0xFF0D0E13, surfaceContainerLow = 0xFF1A1B21, surfaceContainer = 0xFF1E1F25,
        surfaceContainerHigh = 0xFF292A30, surfaceContainerHighest = 0xFF34343B,
        onSurface = 0xFFE3E1E9, onSurfaceVariant = 0xFFC6C5D0,
        inverseSurface = 0xFFE3E1E9, inverseOnSurface = 0xFF2F3036, inversePrimary = 0xFF0A54CD,
        outline = 0xFF90909A, outlineVariant = 0xFF45464F,
        error = 0xFFFFB4AB, onError = 0xFF690005, errorContainer = 0xFF93000A, onErrorContainer = 0xFFFFDAD6,
        ok = 0xFF7FD8A1, okContainer = 0xFF0F5132, onOkContainer = 0xFFCDEFD9,
        attention = 0xFFFFB868, attentionContainer = 0xFF5C3A00, onAttentionContainer = 0xFFFFDDB5,
        warning = 0xFFF2C14E, warningContainer = 0xFF4D3800, onWarningContainer = 0xFFFFE08A,
        idle = 0xFFB4B6C2,
    )

    /**
     * Engine identity (avatar tint at [ENGINE_TINT_ALPHA] plus the logo; quota header accent). Never colour alone.
     * One persona set for the console, the terminal and this app (`docs/contracts/status-terms.json` `personas`):
     * Codex teal, Claude violet, Grok olive, Kimi magenta, one value per theme, byte-identical on every surface.
     * Grok was re-picked so it no longer collapses onto the warning amber under protanopia and deuteranopia.
     * `ContrastTest` checks the whole matrix: 3:1 on every surface tier (also as a logo on its own tint),
     * CIEDE2000 >= 15 from every status colour, muted ink, body text, primary and each other, and under simulated
     * colour-vision deficiency >= 8 from warning-class and danger-class colours and >= 6 from success (`ok`), primary,
     * the muted inks (`idle`, `onSurfaceVariant`, `outline`) and each other.
     */
    data class Personas(val codex: Long, val claude: Long, val grok: Long, val kimi: Long)

    object Engine {
        val LIGHT = Personas(codex = 0xFF007C8F, claude = 0xFF6F2E9E, grok = 0xFF78775E, kimi = 0xFF9D155E)
        val DARK = Personas(codex = 0xFF3FC4DE, claude = 0xFF9D74FB, grok = 0xFF9B9931, kimi = 0xFFCD79C2)
    }

    fun personas(dark: Boolean) = if (dark) Engine.DARK else Engine.LIGHT

    /**
     * The avatar's persona tint. 0.12, not 0.16: at 0.16 the light Grok logo on its own tint over the selected-row
     * tint (`secondaryContainer`) read 2.96:1, under the 3:1 a graphic needs; at 0.12 every logo keeps 3.1:1.
     */
    const val ENGINE_TINT_ALPHA = 0.12f

    /**
     * Every text/background pair the app draws, per scheme, for the contrast test: status foregrounds on
     * their container and on every surface step, "on" colours on their roles, body text on every surface.
     */
    fun textPairs(s: PaletteScheme): Map<String, Pair<Long, Long>> = buildMap {
        put("onPrimary/primary", s.onPrimary to s.primary)
        put("onPrimaryContainer/primaryContainer", s.onPrimaryContainer to s.primaryContainer)
        put("onSecondaryContainer/secondaryContainer", s.onSecondaryContainer to s.secondaryContainer)
        put("onTertiaryContainer/tertiaryContainer", s.onTertiaryContainer to s.tertiaryContainer)
        put("onError/error", s.onError to s.error)
        put("onErrorContainer/errorContainer", s.onErrorContainer to s.errorContainer)
        put("error/errorContainer", s.error to s.errorContainer)
        put("inverseOnSurface/inverseSurface", s.inverseOnSurface to s.inverseSurface)
        put("ok/okContainer", s.ok to s.okContainer)
        put("onOkContainer/okContainer", s.onOkContainer to s.okContainer)
        put("attention/attentionContainer", s.attention to s.attentionContainer)
        put("onAttentionContainer/attentionContainer", s.onAttentionContainer to s.attentionContainer)
        put("warning/warningContainer", s.warning to s.warningContainer)
        put("onWarningContainer/warningContainer", s.onWarningContainer to s.warningContainer)
        put("primary/primaryContainer", s.primary to s.primaryContainer)
        s.surfaces.forEachIndexed { i, bg ->
            put("onSurface/surface$i", s.onSurface to bg)
            put("onSurfaceVariant/surface$i", s.onSurfaceVariant to bg)
            put("primary/surface$i", s.primary to bg)
            put("error/surface$i", s.error to bg)
            put("ok/surface$i", s.ok to bg)
            put("attention/surface$i", s.attention to bg)
            put("warning/surface$i", s.warning to bg)
            put("idle/surface$i", s.idle to bg)
        }
        // The selected row of a two-pane list is tinted secondaryContainer; its status words keep their tone.
        listOf("primary" to s.primary, "error" to s.error, "ok" to s.ok, "attention" to s.attention, "warning" to s.warning, "idle" to s.idle, "onSurfaceVariant" to s.onSurfaceVariant)
            .forEach { (name, fg) -> put("$name/secondaryContainer", fg to s.secondaryContainer) }
    }

    /** Non-text edges (WCAG 1.4.11, 3:1): the OutlinedButton border on every surface step and on the selected-row tint (AN7 R1-11). */
    fun boundaryPairs(s: PaletteScheme): Map<String, Pair<Long, Long>> = buildMap {
        s.surfaces.forEachIndexed { i, bg -> put("outline/surface$i", s.outline to bg) }
        put("outline/secondaryContainer", s.outline to s.secondaryContainer)
    }
}

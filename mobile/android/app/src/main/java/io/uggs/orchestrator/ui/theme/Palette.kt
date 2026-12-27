package io.uggs.orchestrator.ui.theme



/**
 * The colour tokens: the console's set (`frontend/src/lib/styles/tokens.css`) on Material's roles. A white page, a cool
 * grey canvas, one pine colour for the action and the selection. Amber appears only where the operator has to do
 * something, red only for what failed or is about to be deleted. Plain ARGB values, so the contrast test runs on the
 * JVM without Compose.
 */
data class PaletteScheme(
    val primary: Long, val onPrimary: Long,
    /** The soft pine: selection, own messages, the press tint of what is chosen. */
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
    /** The edge of a button: quieter than a field's, its label already says it is one. */
    val buttonEdge: Long,
    val error: Long, val onError: Long, val errorContainer: Long, val onErrorContainer: Long,
    val ok: Long, val okContainer: Long, val onOkContainer: Long,
    /** Amber as text and glyph, its soft fill and the text on it. */
    val attention: Long, val attentionContainer: Long, val onAttentionContainer: Long,
    /** The filled "this needs you" mark with a number in it. */
    val attentionFill: Long, val onAttentionFill: Long,
    /** The same amber as a dot or a bar without a word in it: deeper on light, so it keeps 3:1. */
    val attentionMark: Long,
    /** The dot of something that is there or working right now. */
    val live: Long,
    val idle: Long,
    /** What navigation lies on, and the space around the panels of a wide window. */
    val canvas: Long,
    /** A sheet of rows on the page, and a button with an edge. */
    val card: Long,
    val control: Long,
    /** The thumb of a segmented control: lighter than its track in both themes. */
    val raised: Long,
    val scrim: Long = 0xFF000000,
) {
    /** The backgrounds text is drawn on: the page and every container step. */
    val surfaces: List<Long> get() = listOf(surface, surfaceContainerLowest, surfaceContainerLow, surfaceContainer, surfaceContainerHigh, surfaceContainerHighest)
}

object Palette {
    val Light = PaletteScheme(
        primary = 0xFF165A43, onPrimary = 0xFFFFFFFF,
        primaryContainer = 0xFFE4F1ED, onPrimaryContainer = 0xFF114536,
        secondary = 0xFF545F69, onSecondary = 0xFFFFFFFF,
        secondaryContainer = 0xFFE4F1ED, onSecondaryContainer = 0xFF114536,
        tertiary = 0xFF385B8A, onTertiary = 0xFFFFFFFF,
        tertiaryContainer = 0xFFEAF0F5, onTertiaryContainer = 0xFF274368,
        surface = 0xFFFFFFFF, surfaceDim = 0xFFE0E5E5, surfaceBright = 0xFFFFFFFF,
        surfaceContainerLowest = 0xFFFFFFFF, surfaceContainerLow = 0xFFF4F6F6, surfaceContainer = 0xFFEEF1F1,
        surfaceContainerHigh = 0xFFE7EBEB, surfaceContainerHighest = 0xFFE0E5E5,
        onSurface = 0xFF121F21, onSurfaceVariant = 0xFF545F69,
        inverseSurface = 0xFF1E2B2D, inverseOnSurface = 0xFFEBF0EF, inversePrimary = 0xFF8CD4BA,
        outline = 0xFF727D82, outlineVariant = 0xFFE2E8E9, buttonEdge = 0xFFC2CBCD,
        error = 0xFFB62A20, onError = 0xFFFFFFFF, errorContainer = 0xFFFDEFED, onErrorContainer = 0xFF912018,
        ok = 0xFF186D3F, okContainer = 0xFFE6F4ED, onOkContainer = 0xFF115531,
        attention = 0xFF985406, attentionContainer = 0xFFFDF2D8, onAttentionContainer = 0xFF733D07,
        attentionFill = 0xFFFBBD37, onAttentionFill = 0xFF341D09, attentionMark = 0xFFC77005,
        live = 0xFF209265, idle = 0xFF545F69,
        canvas = 0xFFEEF1F1, card = 0xFFFFFFFF, control = 0xFFFFFFFF, raised = 0xFFFFFFFF,
    )

    val Dark = PaletteScheme(
        primary = 0xFF8CD4BA, onPrimary = 0xFF0A1F19,
        primaryContainer = 0xFF213630, onPrimaryContainer = 0xFFB4E4D3,
        secondary = 0xFFA9B4B6, onSecondary = 0xFF171C1C,
        secondaryContainer = 0xFF213630, onSecondaryContainer = 0xFFB4E4D3,
        tertiary = 0xFF91B7E3, onTertiary = 0xFF0A1729,
        tertiaryContainer = 0xFF232D39, onTertiaryContainer = 0xFFB5D1EE,
        surface = 0xFF171C1C, surfaceDim = 0xFF0D1112, surfaceBright = 0xFF313A3B,
        surfaceContainerLowest = 0xFF0D1112, surfaceContainerLow = 0xFF1C2122, surfaceContainer = 0xFF202627,
        surfaceContainerHigh = 0xFF272E2F, surfaceContainerHighest = 0xFF313A3B,
        onSurface = 0xFFEBF0EF, onSurfaceVariant = 0xFFA9B4B6,
        inverseSurface = 0xFFEBF0EF, inverseOnSurface = 0xFF171C1C, inversePrimary = 0xFF165A43,
        outline = 0xFF7F8D90, outlineVariant = 0xFF2E3638, buttonEdge = 0xFF4E595B,
        error = 0xFFF2857D, onError = 0xFF250B09, errorContainer = 0xFF3A1F1D, onErrorContainer = 0xFFF8ADA5,
        ok = 0xFF4EC17E, okContainer = 0xFF1C3126, onOkContainer = 0xFF92DDB3,
        attention = 0xFFF7BC45, attentionContainer = 0xFF352918, onAttentionContainer = 0xFFFAD180,
        attentionFill = 0xFFF7BF45, onAttentionFill = 0xFF2B1808, attentionMark = 0xFFF7BF45,
        live = 0xFF4DC792, idle = 0xFFA9B4B6,
        canvas = 0xFF0D1112, card = 0xFF1C2122, control = 0xFF272E2F, raised = 0xFF3F494A,
    )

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
        put("inversePrimary/inverseSurface", s.inversePrimary to s.inverseSurface)
        put("ok/okContainer", s.ok to s.okContainer)
        put("onOkContainer/okContainer", s.onOkContainer to s.okContainer)
        put("attention/attentionContainer", s.attention to s.attentionContainer)
        put("onAttentionContainer/attentionContainer", s.onAttentionContainer to s.attentionContainer)
        put("onAttentionFill/attentionFill", s.onAttentionFill to s.attentionFill)
        put("primary/primaryContainer", s.primary to s.primaryContainer)
        put("onSurface/raised", s.onSurface to s.raised)
        put("onSurface/canvas", s.onSurface to s.canvas)
        put("onSurfaceVariant/canvas", s.onSurfaceVariant to s.canvas)
        s.surfaces.forEachIndexed { i, bg ->
            put("onSurface/surface$i", s.onSurface to bg)
            put("onSurfaceVariant/surface$i", s.onSurfaceVariant to bg)
            put("primary/surface$i", s.primary to bg)
            put("error/surface$i", s.error to bg)
            put("ok/surface$i", s.ok to bg)
            put("attention/surface$i", s.attention to bg)
            put("idle/surface$i", s.idle to bg)
        }
        // The selected row of a two-pane list is tinted secondaryContainer; its status words keep their tone.
        listOf("primary" to s.primary, "error" to s.error, "ok" to s.ok, "attention" to s.attention, "idle" to s.idle, "onSurfaceVariant" to s.onSurfaceVariant)
            .forEach { (name, fg) -> put("$name/secondaryContainer", fg to s.secondaryContainer) }
    }

    /**
     * Non-text parts that carry meaning (WCAG 1.4.11, 3:1): the edge of a field on every surface step and on the
     * selected-row tint, and the presence and attention dots on what a row can lie on.
     */
    fun boundaryPairs(s: PaletteScheme): Map<String, Pair<Long, Long>> = buildMap {
        s.surfaces.forEachIndexed { i, bg -> put("outline/surface$i", s.outline to bg) }
        put("outline/secondaryContainer", s.outline to s.secondaryContainer)
        listOf("surface" to s.surface, "surfaceContainerLow" to s.surfaceContainerLow, "canvas" to s.canvas, "secondaryContainer" to s.secondaryContainer).forEach { (name, bg) ->
            put("live/$name", s.live to bg)
            put("attentionMark/$name", s.attentionMark to bg)
        }
    }

    /** What a button's edge lies on: the page, a panel, a sheet and the tint of a selected row. Its label is what identifies it, so it needs no 3:1. */
    fun buttonEdgePairs(s: PaletteScheme): Map<String, Pair<Long, Long>> =
        listOf("surface" to s.surface, "surfaceContainerLow" to s.surfaceContainerLow, "canvas" to s.canvas, "card" to s.card, "secondaryContainer" to s.secondaryContainer)
            .associate { (name, bg) -> "buttonEdge/$name" to (s.buttonEdge to bg) }
}

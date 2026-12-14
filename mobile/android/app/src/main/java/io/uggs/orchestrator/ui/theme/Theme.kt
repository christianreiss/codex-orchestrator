package io.uggs.orchestrator.ui.theme

import android.app.Activity
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalView
import androidx.core.view.WindowCompat

/** The operator's theme choice (Settings › Appearance); System by default. */
enum class Appearance { System, Light, Dark }

/** Status roles: the only source of state colour (glyph + word + colour, never colour alone). */
@Immutable
data class StatusColors(
    val ok: Color, val okContainer: Color, val onOkContainer: Color,
    val attention: Color, val attentionContainer: Color, val onAttentionContainer: Color,
    val warning: Color, val warningContainer: Color, val onWarningContainer: Color,
    val error: Color, val errorContainer: Color, val onErrorContainer: Color,
    val idle: Color,
    /** Working = primary (the pulsing ring). */
    val working: Color,
)

@Immutable
data class EngineColors(val codex: Color, val claude: Color, val grok: Color, val kimi: Color, val unknown: Color)

private fun c(argb: Long) = Color(argb)

fun PaletteScheme.toColorScheme(dark: Boolean): ColorScheme {
    val base = if (dark) darkColorScheme() else lightColorScheme()
    return base.copy(
        primary = c(primary), onPrimary = c(onPrimary), primaryContainer = c(primaryContainer), onPrimaryContainer = c(onPrimaryContainer),
        inversePrimary = c(inversePrimary),
        secondary = c(secondary), onSecondary = c(onSecondary), secondaryContainer = c(secondaryContainer), onSecondaryContainer = c(onSecondaryContainer),
        tertiary = c(tertiary), onTertiary = c(onTertiary), tertiaryContainer = c(tertiaryContainer), onTertiaryContainer = c(onTertiaryContainer),
        background = c(surface), onBackground = c(onSurface), surface = c(surface), onSurface = c(onSurface),
        surfaceVariant = c(surfaceContainerHighest), onSurfaceVariant = c(onSurfaceVariant),
        // No tint overlay: containers are the tonal steps below, exactly as in the token table.
        surfaceTint = c(surface),
        inverseSurface = c(inverseSurface), inverseOnSurface = c(inverseOnSurface),
        error = c(error), onError = c(onError), errorContainer = c(errorContainer), onErrorContainer = c(onErrorContainer),
        outline = c(outline), outlineVariant = c(outlineVariant), scrim = c(scrim),
        surfaceBright = c(surfaceBright), surfaceDim = c(surfaceDim),
        surfaceContainerLowest = c(surfaceContainerLowest), surfaceContainerLow = c(surfaceContainerLow), surfaceContainer = c(surfaceContainer),
        surfaceContainerHigh = c(surfaceContainerHigh), surfaceContainerHighest = c(surfaceContainerHighest),
    )
}

fun PaletteScheme.toStatusColors() = StatusColors(
    c(ok), c(okContainer), c(onOkContainer),
    c(attention), c(attentionContainer), c(onAttentionContainer),
    c(warning), c(warningContainer), c(onWarningContainer),
    c(error), c(errorContainer), c(onErrorContainer),
    c(idle), c(primary),
)

private val LightScheme = Palette.Light.toColorScheme(dark = false)
private val DarkScheme = Palette.Dark.toColorScheme(dark = true)
private val LightStatus = Palette.Light.toStatusColors()
private val DarkStatus = Palette.Dark.toStatusColors()
private fun Palette.Personas.toColors(unknown: Long) = EngineColors(c(codex), c(claude), c(grok), c(kimi), c(unknown))
private val LightEngines = Palette.Engine.LIGHT.toColors(Palette.Light.outline)
private val DarkEngines = Palette.Engine.DARK.toColors(Palette.Dark.outline)

val LocalStatusColors = staticCompositionLocalOf { LightStatus }
val LocalEngineColors = staticCompositionLocalOf { LightEngines }
val LocalDarkTheme = staticCompositionLocalOf { false }

/** Accessors for the app's own tokens next to `MaterialTheme`. */
object AppTheme {
    val status: StatusColors @Composable @ReadOnlyComposable get() = LocalStatusColors.current
    val engines: EngineColors @Composable @ReadOnlyComposable get() = LocalEngineColors.current
    val isDark: Boolean @Composable @ReadOnlyComposable get() = LocalDarkTheme.current
}

@Composable
fun Appearance.isDark(): Boolean = when (this) {
    Appearance.System -> isSystemInDarkTheme()
    Appearance.Light -> false
    Appearance.Dark -> true
}

/**
 * The app theme: the own brand scheme with every M3 role filled, no dynamic colour, Inter
 * type, the shape scale. Also sets the status/navigation bar icon contrast for the chosen theme.
 */
@Composable
fun OrchestratorTheme(appearance: Appearance = Appearance.System, content: @Composable () -> Unit) {
    val dark = appearance.isDark()
    val view = LocalView.current
    if (!view.isInEditMode) {
        SideEffect {
            val window = (view.context as? Activity)?.window ?: return@SideEffect
            WindowCompat.getInsetsController(window, view).apply {
                isAppearanceLightStatusBars = !dark
                isAppearanceLightNavigationBars = !dark
            }
        }
    }
    CompositionLocalProvider(
        LocalStatusColors provides if (dark) DarkStatus else LightStatus,
        LocalEngineColors provides if (dark) DarkEngines else LightEngines,
        LocalDarkTheme provides dark,
    ) {
        MaterialTheme(colorScheme = if (dark) DarkScheme else LightScheme, typography = AppTypography, shapes = AppShapes, content = content)
    }
}

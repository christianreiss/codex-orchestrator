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
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.core.view.WindowCompat
import io.uggs.orchestrator.ui.components.LARGE_TEXT_SCALE

/** The operator's theme choice (Settings › Appearance); System by default. */
enum class Appearance { System, Light, Dark }

/** The colours Material has no role for. State colour comes only from here (a word or a shape always says the same). */
@Immutable
data class StatusColors(
    val ok: Color, val okContainer: Color, val onOkContainer: Color,
    val attention: Color, val attentionContainer: Color, val onAttentionContainer: Color,
    /** The filled "needs you" mark with a number in it, and the same amber as a bare dot. */
    val attentionFill: Color, val onAttentionFill: Color, val attentionMark: Color,
    val error: Color, val errorContainer: Color, val onErrorContainer: Color,
    val idle: Color,
    /** The dot of something that is there or working. */
    val live: Color,
    /** What navigation lies on, and the space around the panels of a wide window. */
    val canvas: Color,
    /** A sheet of rows on the page ([io.uggs.orchestrator.ui.components.Panel]), a button with an edge, the thumb of a segmented control. */
    val card: Color, val control: Color, val raised: Color,
    /** The edge of a button. */
    val buttonEdge: Color,
)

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
    c(attentionFill), c(onAttentionFill), c(attentionMark),
    c(error), c(errorContainer), c(onErrorContainer),
    c(idle), c(live), c(canvas), c(card), c(control), c(raised), c(buttonEdge),
)

private val LightScheme = Palette.Light.toColorScheme(dark = false)
private val DarkScheme = Palette.Dark.toColorScheme(dark = true)
private val LightStatus = Palette.Light.toStatusColors()
private val DarkStatus = Palette.Dark.toStatusColors()

val LocalStatusColors = staticCompositionLocalOf { LightStatus }
val LocalDarkTheme = staticCompositionLocalOf { false }

/** Accessors for the app's own tokens next to `MaterialTheme`. */
object AppTheme {
    val status: StatusColors @Composable @ReadOnlyComposable get() = LocalStatusColors.current
    val isDark: Boolean @Composable @ReadOnlyComposable get() = LocalDarkTheme.current
}

@Composable
fun Appearance.isDark(): Boolean = when (this) {
    Appearance.System -> isSystemInDarkTheme()
    Appearance.Light -> false
    Appearance.Dark -> true
}

/**
 * The app theme: the console's colours on every Material role, no dynamic colour, Hanken Grotesk, the shape scale.
 * Also sets the status/navigation bar icon contrast for the chosen theme.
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
        LocalDarkTheme provides dark,
    ) {
        val typography = if (LocalDensity.current.fontScale >= LARGE_TEXT_SCALE) LargeTextTypography else AppTypography
        MaterialTheme(colorScheme = if (dark) DarkScheme else LightScheme, typography = typography, shapes = AppShapes, content = content)
    }
}

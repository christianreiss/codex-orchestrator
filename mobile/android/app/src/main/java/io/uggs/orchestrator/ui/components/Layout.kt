package io.uggs.orchestrator.ui.components

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.runtime.Composable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.sp
import io.uggs.orchestrator.ui.theme.Gutter

/**
 * Window classes: Compact < 600 dp (bottom bar, single pane), Medium 600–839 dp (rail, single
 * pane centred), Expanded ≥ 840 dp (rail, list + detail panes; Quotas two columns).
 */
enum class WindowClass {
    Compact, Medium, Expanded;

    val hasRail: Boolean get() = this != Compact
    val twoPane: Boolean get() = this == Expanded

    companion object {
        const val MEDIUM_DP = 600
        const val EXPANDED_DP = 840
        fun of(widthDp: Float): WindowClass = when {
            widthDp >= EXPANDED_DP -> Expanded
            widthDp >= MEDIUM_DP -> Medium
            else -> Compact
        }
    }
}

/** The window class of the activity window, provided once at the root (`navigation/AppRoot`). */
val LocalWindowClass = staticCompositionLocalOf { WindowClass.Compact }

object Layout {
    val windowClass: WindowClass @Composable @ReadOnlyComposable get() = LocalWindowClass.current
    /** 16 dp on phones, 24 dp from 600 dp. */
    val gutter: Dp @Composable @ReadOnlyComposable get() = if (LocalWindowClass.current == WindowClass.Compact) Gutter.Compact else Gutter.Wide
    /** True at font scale ≥ [LARGE_TEXT_SCALE]: layouts stack instead of placing side by side. */
    val largeText: Boolean @Composable @ReadOnlyComposable get() = LocalDensity.current.fontScale >= LARGE_TEXT_SCALE
}

/** Fills the width but never grows past [max]; centred. For forms (640), the chat timeline (760) and lists (960). */
fun Modifier.contentWidth(max: Dp): Modifier =
    this.fillMaxWidth().wrapContentWidth(Alignment.CenterHorizontally).widthIn(max = max).fillMaxWidth()

/** A full-size box that centres a width-limited child. */
@Composable
fun CenteredContent(max: Dp, modifier: Modifier = Modifier, content: @Composable BoxScope.() -> Unit) {
    Box(modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        Box(Modifier.fillMaxWidth().widthIn(max = max), content = content)
    }
}

/**
 * [sp] that follows the font scale only up to [cap]: for text on fixed-size chrome (navigation labels and
 * badges, avatar badges) that would otherwise break mid-word or cover its icon at 2.0x. The same words must
 * be available unscaled elsewhere (content description, row text).
 */
@Composable
@ReadOnlyComposable
fun cappedSp(sp: Float, cap: Float = LARGE_TEXT_SCALE): TextUnit {
    val scale = LocalDensity.current.fontScale
    return (sp * minOf(scale, cap) / scale).sp
}

/** Status and engine glyphs grow with the text, up to this font scale (FR-33): a glyph is the non-colour cue of a state. */
const val GLYPH_SCALE_CAP = 1.5f

/**
 * [base] scaled by the font scale, capped at [GLYPH_SCALE_CAP]. Status and engine glyphs (chips, status words,
 * row status lines, engine logos) use it so that at 2.0x they stay at least 0.75x the cap height of the word
 * beside them instead of shrinking to 0.6x.
 */
@Composable
@ReadOnlyComposable
fun glyphSize(base: Dp): Dp = base * glyphScale(LocalDensity.current.fontScale)

/** The factor a glyph grows by at [fontScale]: 1 up to 1.0, the font scale itself up to [GLYPH_SCALE_CAP] (pure, for the unit test). */
fun glyphScale(fontScale: Float): Float = minOf(fontScale, GLYPH_SCALE_CAP).coerceAtLeast(1f)

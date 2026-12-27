package io.uggs.orchestrator.ui.theme

import androidx.compose.material3.Typography
import androidx.compose.ui.text.ExperimentalTextApi
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.Hyphens
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.isSpecified
import androidx.compose.ui.unit.sp
import io.uggs.orchestrator.R

@OptIn(ExperimentalTextApi::class)
private fun variable(file: Int, weight: Int) = Font(file, FontWeight(weight), variationSettings = FontVariation.Settings(FontVariation.weight(weight)))

/** Hanken Grotesk (variable, OFL): the console's typeface. One file, five instanced weights. */
val HankenGrotesk = FontFamily(listOf(400, 500, 600, 650, 700).map { variable(R.font.hanken_grotesk, it) })

/** JetBrains Mono (variable, OFL): identifiers, commands and code only. */
val JetBrainsMono = FontFamily(listOf(400, 500, 700).map { variable(R.font.jetbrains_mono, it) })

/** The weight of page and section titles: a touch under bold, as on the console. */
val TitleWeight = FontWeight(650)

/** Numbers that line up (percentages, timers, counts). Hanken's digits all have one width; the name states the intent. */
val TextStyle.tabular: TextStyle get() = this

/** Code and identifiers. JetBrains Mono draws larger letters than Hanken, so it is set a little smaller beside it. */
val TextStyle.monospace: TextStyle get() = copy(
    fontFamily = JetBrainsMono,
    fontSize = if (fontSize.isSpecified) fontSize * MONO_SCALE else fontSize,
    letterSpacing = 0.sp,
    hyphens = Hyphens.None,
)
private const val MONO_SCALE = 0.9f

private fun style(size: Int, line: Int, weight: FontWeight, tracking: Double = 0.0, hyphens: Hyphens, lineBreak: LineBreak = LineBreak.Paragraph) = TextStyle(
    fontFamily = HankenGrotesk,
    fontWeight = weight,
    fontSize = size.sp,
    lineHeight = line.sp,
    letterSpacing = if (tracking == 0.0) 0.sp else tracking.em,
    hyphens = hyphens,
    lineBreak = lineBreak,
)

/**
 * The type scale. Hanken's lower case is a tenth smaller than most system fonts at the same size, so the reading
 * sizes sit one step above Material's defaults. The floor is 12 sp.
 *
 * [hyphens]: at normal text no word takes a hyphen ("Orchestra-tor", "every-thing"); at large text a long German word
 * needs one, or it would break mid-word without it.
 */
private fun typography(hyphens: Hyphens) = Typography(
    displaySmall = style(34, 40, TitleWeight, -0.02, hyphens, LineBreak.Heading),
    headlineMedium = style(28, 34, TitleWeight, -0.015, hyphens, LineBreak.Heading),
    headlineSmall = style(24, 30, TitleWeight, -0.012, hyphens, LineBreak.Heading),
    titleLarge = style(22, 28, TitleWeight, -0.01, hyphens),
    titleMedium = style(17, 22, FontWeight.SemiBold, hyphens = hyphens),
    titleSmall = style(15, 20, FontWeight.SemiBold, hyphens = hyphens),
    bodyLarge = style(17, 25, FontWeight.Normal, hyphens = hyphens),
    bodyMedium = style(15, 21, FontWeight.Normal, hyphens = hyphens),
    bodySmall = style(14, 19, FontWeight.Normal, hyphens = hyphens),
    labelLarge = style(15, 20, FontWeight.SemiBold, hyphens = hyphens),
    labelMedium = style(13, 17, FontWeight.Medium, hyphens = hyphens),
    labelSmall = style(12, 16, FontWeight.Medium, hyphens = hyphens),
)

val AppTypography = typography(Hyphens.None)
/** The same scale for font scale ≥ 1.3. */
val LargeTextTypography = typography(Hyphens.Auto)

/** The head of a group of rows ("Working 4"): quiet, sentence case. */
val Typography.sectionHeader: TextStyle get() = labelMedium.copy(fontWeight = FontWeight.SemiBold)

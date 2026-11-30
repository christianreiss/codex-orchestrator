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
import androidx.compose.ui.unit.sp
import io.uggs.orchestrator.R

@OptIn(ExperimentalTextApi::class)
private fun inter(weight: Int) = Font(
    R.font.inter,
    FontWeight(weight),
    variationSettings = FontVariation.Settings(FontVariation.weight(weight)),
)

/** Inter (variable, OFL; `res/font/inter.ttf`). One file, four instanced weights. */
val Inter = FontFamily(inter(400), inter(500), inter(600), inter(700))

/** Numbers that line up (quota percentages, timers, counts): Inter's tabular figures. */
val TextStyle.tabular: TextStyle get() = copy(fontFeatureSettings = "tnum")

/** Code and identifiers: the system monospace. */
val TextStyle.monospace: TextStyle get() = copy(fontFamily = FontFamily.Monospace, fontFeatureSettings = null)

private fun style(size: Int, line: Int, weight: FontWeight, tracking: Double = 0.0) = TextStyle(
    fontFamily = Inter,
    fontWeight = weight,
    fontSize = size.sp,
    lineHeight = line.sp,
    letterSpacing = if (tracking == 0.0) 0.sp else tracking.sp,
    // Long German words break with a hyphen at large text instead of mid-word without one (button labels never wrap).
    hyphens = Hyphens.Auto,
    lineBreak = LineBreak.Paragraph,
)

/**
 * The type scale (PLAN §1.7). The floor is 12 sp: `labelSmall` is 12 sp too, so nothing renders at 11.
 * Inter is slightly wide; a small negative tracking on the large sizes keeps titles compact.
 */
val AppTypography = Typography(
    displaySmall = style(36, 44, FontWeight.SemiBold).copy(letterSpacing = (-0.02).em),
    headlineMedium = style(28, 36, FontWeight.SemiBold).copy(letterSpacing = (-0.015).em),
    headlineSmall = style(24, 32, FontWeight.SemiBold).copy(letterSpacing = (-0.01).em),
    titleLarge = style(22, 28, FontWeight.SemiBold).copy(letterSpacing = (-0.01).em),
    titleMedium = style(16, 22, FontWeight.SemiBold),
    titleSmall = style(14, 20, FontWeight.SemiBold),
    bodyLarge = style(16, 24, FontWeight.Normal),
    bodyMedium = style(14, 20, FontWeight.Normal),
    bodySmall = style(13, 18, FontWeight.Normal),
    labelLarge = style(14, 20, FontWeight.Medium),
    labelMedium = style(12, 16, FontWeight.Medium),
    labelSmall = style(12, 16, FontWeight.Medium),
)

/** Section headers: labelMedium with +0.5 tracking, sentence case (never all-caps). */
val Typography.sectionHeader: TextStyle get() = labelMedium.copy(letterSpacing = 0.5.sp)

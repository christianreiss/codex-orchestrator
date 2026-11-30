package io.uggs.orchestrator.ui.theme

import kotlin.math.pow

/** WCAG 2.x contrast (pure; the token test and the avatar colours use it). */
object Contrast {
    /** The plan's floor for text on its container in both themes (WCAG AA, normal text). */
    const val TEXT_MIN = 4.5

    /** The floor for a control's edge against what it sits on (WCAG 1.4.11, non-text contrast). */
    const val BOUNDARY_MIN = 3.0

    private fun channel(value: Long): Double =
        (value / 255.0).let { if (it <= 0.03928) it / 12.92 else ((it + 0.055) / 1.055).pow(2.4) }

    fun relativeLuminance(argb: Long): Double =
        0.2126 * channel(argb shr 16 and 0xFF) + 0.7152 * channel(argb shr 8 and 0xFF) + 0.0722 * channel(argb and 0xFF)

    fun ratio(first: Long, second: Long): Double {
        val a = relativeLuminance(first)
        val b = relativeLuminance(second)
        return (maxOf(a, b) + 0.05) / (minOf(a, b) + 0.05)
    }

    fun ratio(first: Int, second: Int): Double = ratio(first.toLong() and 0xFFFFFFFFL, second.toLong() and 0xFFFFFFFFL)
}

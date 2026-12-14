package io.uggs.orchestrator.ui.theme

import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.hypot
import kotlin.math.pow
import kotlin.math.sin
import kotlin.math.sqrt

/** WCAG 2.x contrast (pure; the token test and the avatar colours use it). */
object Contrast {
    /** The plan's floor for text on its container in both themes (WCAG AA, normal text). */
    const val TEXT_MIN = 4.5

    /** The floor for the colour distance between an engine colour and a status colour, the muted ink or another engine (CIEDE2000). */
    const val DELTA_E_MIN = 15.0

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

    /** CIELAB (D65) of an sRGB ARGB value. */
    private fun lab(argb: Long): Triple<Double, Double, Double> {
        val r = channel(argb shr 16 and 0xFF); val g = channel(argb shr 8 and 0xFF); val b = channel(argb and 0xFF)
        val x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047
        val y = 0.2126729 * r + 0.7151522 * g + 0.0721750 * b
        val z = (0.0193339 * r + 0.1191920 * g + 0.9503041 * b) / 1.08883
        fun f(t: Double) = if (t > 216.0 / 24389.0) Math.cbrt(t) else (24389.0 / 27.0 * t + 16.0) / 116.0
        return Triple(116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z)))
    }

    /** CIEDE2000 colour difference (Sharma, Wu and Dalal 2005): what "looks like the same colour" is measured in. */
    fun deltaE2000(first: Long, second: Long): Double {
        val (l1, a1, b1) = lab(first); val (l2, a2, b2) = lab(second)
        val cBar = (hypot(a1, b1) + hypot(a2, b2)) / 2
        val g = 0.5 * (1 - sqrt(cBar.pow(7) / (cBar.pow(7) + 25.0.pow(7))))
        val a1p = (1 + g) * a1; val a2p = (1 + g) * a2
        val c1 = hypot(a1p, b1); val c2 = hypot(a2p, b2)
        fun hue(b: Double, a: Double) = if (a == 0.0 && b == 0.0) 0.0 else Math.toDegrees(atan2(b, a)).let { if (it < 0) it + 360 else it }
        val h1 = hue(b1, a1p); val h2 = hue(b2, a2p)
        val dl = l2 - l1; val dc = c2 - c1
        val dh = if (c1 * c2 == 0.0) 0.0 else (h2 - h1).let { if (it > 180) it - 360 else if (it < -180) it + 360 else it }
        val dH = 2 * sqrt(c1 * c2) * sin(Math.toRadians(dh / 2))
        val lBar = (l1 + l2) / 2; val cBarP = (c1 + c2) / 2
        val hBar = if (c1 * c2 == 0.0) h1 + h2 else if (kotlin.math.abs(h1 - h2) <= 180) (h1 + h2) / 2 else if (h1 + h2 < 360) (h1 + h2 + 360) / 2 else (h1 + h2 - 360) / 2
        val t = 1 - 0.17 * cos(Math.toRadians(hBar - 30)) + 0.24 * cos(Math.toRadians(2 * hBar)) + 0.32 * cos(Math.toRadians(3 * hBar + 6)) - 0.20 * cos(Math.toRadians(4 * hBar - 63))
        val dTheta = 30 * exp(-((hBar - 275) / 25).pow(2))
        val rc = 2 * sqrt(cBarP.pow(7) / (cBarP.pow(7) + 25.0.pow(7)))
        val sl = 1 + 0.015 * (lBar - 50).pow(2) / sqrt(20 + (lBar - 50).pow(2))
        val sc = 1 + 0.045 * cBarP
        val sh = 1 + 0.015 * cBarP * t
        val rt = -sin(Math.toRadians(2 * dTheta)) * rc
        return sqrt((dl / sl).pow(2) + (dc / sc).pow(2) + (dH / sh).pow(2) + rt * (dc / sc) * (dH / sh))
    }
}

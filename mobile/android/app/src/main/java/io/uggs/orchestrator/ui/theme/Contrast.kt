package io.uggs.orchestrator.ui.theme

import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.hypot
import kotlin.math.pow
import kotlin.math.sin
import kotlin.math.sqrt

/** WCAG 2.x contrast and CIEDE2000 colour difference (pure; the token test and the avatar colours use them). */
object Contrast {
    /** The plan's floor for text on its container in both themes (WCAG AA, normal text). */
    const val TEXT_MIN = 4.5

    /** The floor for a control's edge against what it sits on (WCAG 1.4.11, non-text contrast). */
    const val BOUNDARY_MIN = 3.0

    /** The floor for an engine colour against every status colour, muted ink, primary and every other engine (phase 6 criterion 4). */
    const val PERSONA_DELTA_E_MIN = 15.0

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

    /** CIE L*a*b* (D65) of an sRGB colour. */
    data class Lab(val l: Double, val a: Double, val b: Double)

    /** sRGB to linear light with the IEC 61966-2-1 knee (0.04045), as the console and terminal palette tests use it. */
    private fun linear(channel: Long): Double = (channel / 255.0).let { if (it <= 0.04045) it / 12.92 else ((it + 0.055) / 1.055).pow(2.4) }

    fun lab(argb: Long): Lab = labOfLinear(linear(argb shr 16 and 0xFF), linear(argb shr 8 and 0xFF), linear(argb and 0xFF))

    private fun labOfLinear(r: Double, g: Double, b: Double): Lab {
        val x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047
        val y = 0.2126729 * r + 0.7151522 * g + 0.0721750 * b
        val z = (0.0193339 * r + 0.1191920 * g + 0.9503041 * b) / 1.08883
        fun f(t: Double) = if (t > 216.0 / 24389.0) Math.cbrt(t) else (24389.0 / 27.0 * t + 16.0) / 116.0
        val fx = f(x); val fy = f(y); val fz = f(z)
        return Lab(116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz))
    }

    /** A full-severity colour-vision deficiency (Machado, Oliveira and Fernandes 2009, severity 1.0). */
    enum class Cvd(val matrix: Array<DoubleArray>) {
        Protan(arrayOf(doubleArrayOf(0.152286, 1.052583, -0.204868), doubleArrayOf(0.114503, 0.786281, 0.099216), doubleArrayOf(-0.003882, -0.048116, 1.051998))),
        Deutan(arrayOf(doubleArrayOf(0.367322, 0.860646, -0.227968), doubleArrayOf(0.280085, 0.672501, 0.047413), doubleArrayOf(-0.011820, 0.042940, 0.968881))),
        Tritan(arrayOf(doubleArrayOf(1.255528, -0.076749, -0.178779), doubleArrayOf(-0.078411, 0.930809, 0.147602), doubleArrayOf(0.004733, 0.691367, 0.303900))),
    }

    /** [argb] as seen with [cvd]: the matrix on linear RGB, clamped to [0, 1], straight to CIELAB (no 8-bit rounding). */
    fun labSeenWith(argb: Long, cvd: Cvd): Lab {
        val rgb = doubleArrayOf(linear(argb shr 16 and 0xFF), linear(argb shr 8 and 0xFF), linear(argb and 0xFF))
        val out = cvd.matrix.map { row -> (row[0] * rgb[0] + row[1] * rgb[1] + row[2] * rgb[2]).coerceIn(0.0, 1.0) }
        return labOfLinear(out[0], out[1], out[2])
    }

    /** CIEDE2000 between two colours as seen with [cvd]. */
    fun deltaE2000(first: Long, second: Long, cvd: Cvd): Double = deltaE2000(labSeenWith(first, cvd), labSeenWith(second, cvd))

    /** The smallest CIEDE2000 between two colours over protanopia, deuteranopia and tritanopia. */
    fun worstCvdDeltaE(first: Long, second: Long): Double = Cvd.entries.minOf { deltaE2000(first, second, it) }

    /** CIEDE2000 (Sharma, Wu, Dalal 2005) between two sRGB colours: about 2.3 is one just-noticeable difference. */
    fun deltaE2000(first: Long, second: Long): Double = deltaE2000(lab(first), lab(second))

    fun deltaE2000(c1: Lab, c2: Lab): Double {
        fun deg(rad: Double) = Math.toDegrees(rad)
        fun rad(deg: Double) = Math.toRadians(deg)
        val cBar = (hypot(c1.a, c1.b) + hypot(c2.a, c2.b)) / 2
        val g = 0.5 * (1 - sqrt(cBar.pow(7) / (cBar.pow(7) + 25.0.pow(7))))
        val a1 = (1 + g) * c1.a; val a2 = (1 + g) * c2.a
        val cp1 = hypot(a1, c1.b); val cp2 = hypot(a2, c2.b)
        fun hue(b: Double, a: Double) = if (a == 0.0 && b == 0.0) 0.0 else deg(atan2(b, a)).let { if (it < 0) it + 360 else it }
        val h1 = hue(c1.b, a1); val h2 = hue(c2.b, a2)
        val dL = c2.l - c1.l
        val dC = cp2 - cp1
        val dh = when {
            cp1 * cp2 == 0.0 -> 0.0
            abs(h2 - h1) <= 180 -> h2 - h1
            h2 - h1 > 180 -> h2 - h1 - 360
            else -> h2 - h1 + 360
        }
        val dH = 2 * sqrt(cp1 * cp2) * sin(rad(dh / 2))
        val lBar = (c1.l + c2.l) / 2
        val cpBar = (cp1 + cp2) / 2
        val hBar = when {
            cp1 * cp2 == 0.0 -> h1 + h2
            abs(h1 - h2) <= 180 -> (h1 + h2) / 2
            h1 + h2 < 360 -> (h1 + h2 + 360) / 2
            else -> (h1 + h2 - 360) / 2
        }
        val t = 1 - 0.17 * cos(rad(hBar - 30)) + 0.24 * cos(rad(2 * hBar)) + 0.32 * cos(rad(3 * hBar + 6)) - 0.20 * cos(rad(4 * hBar - 63))
        val dTheta = 30 * exp(-((hBar - 275) / 25).pow(2))
        val rc = 2 * sqrt(cpBar.pow(7) / (cpBar.pow(7) + 25.0.pow(7)))
        val sl = 1 + 0.015 * (lBar - 50).pow(2) / sqrt(20 + (lBar - 50).pow(2))
        val sc = 1 + 0.045 * cpBar
        val sh = 1 + 0.015 * cpBar * t
        val rt = -sin(rad(2 * dTheta)) * rc
        return sqrt((dL / sl).pow(2) + (dC / sc).pow(2) + (dH / sh).pow(2) + rt * (dC / sc) * (dH / sh))
    }
}

package io.uggs.orchestrator.ui.components

import io.uggs.orchestrator.ui.theme.Contrast
import kotlin.math.abs

// Carried from 0.x ChatAvatars.kt (pure parts; PLAN §2.7). The JSON-based composables were dropped with the old UI.

private fun initialsSource(name: String): String = name.filter { it.isLetterOrDigit() }.ifEmpty { "?" }

private fun formatInitials(prefix: String) = prefix.lowercase().replaceFirstChar { it.uppercaseChar() }

/**
 * Initials for each member: the shortest prefix of the member's name (1–3 letters or digits) that no other
 * member's name starts with. Identical names keep three letters; the colour still tells them apart.
 */
fun memberInitials(names: Map<String, String>): Map<String, String> {
    val sources = names.mapValues { initialsSource(it.value).lowercase() }
    return sources.mapValues { (id, source) ->
        val others = sources.filterKeys { it != id }.values
        val length = (1..3).firstOrNull { length -> source.length >= length && others.none { it.startsWith(source.take(length)) } } ?: 3
        formatInitials(source.take(length))
    }
}

/**
 * Initials stay fixed for a room once shown: a member joining later must not re-letter people the operator
 * has already learned to recognise. New members get the shortest prefix that is unique among everyone and unused.
 */
fun freezeInitials(previous: Map<String, String>, names: Map<String, String>): Map<String, String> {
    val kept = previous.filterKeys { it in names }
    val fresh = memberInitials(names)
    val used = kept.values.map { it.lowercase() }.toMutableSet()
    val result = LinkedHashMap(kept)
    names.keys.filter { it !in kept }.forEach { id ->
        val source = initialsSource(names.getValue(id)).lowercase()
        val candidate = fresh.getValue(id).lowercase()
        val choice = (candidate.length..3).map { source.take(it) }.distinct().firstOrNull { it !in used } ?: candidate
        used += choice
        result[id] = formatInitials(choice)
    }
    return result
}

private fun hslToArgb(hue: Double, saturation: Double, lightness: Double): Int {
    val c = (1 - abs(2 * lightness - 1)) * saturation
    val x = c * (1 - abs((hue / 60) % 2 - 1))
    val m = lightness - c / 2
    val (r, g, b) = when {
        hue < 60 -> Triple(c, x, 0.0); hue < 120 -> Triple(x, c, 0.0); hue < 180 -> Triple(0.0, c, x)
        hue < 240 -> Triple(0.0, x, c); hue < 300 -> Triple(x, 0.0, c); else -> Triple(c, 0.0, x)
    }
    fun byte(v: Double) = ((v + m) * 255).toInt().coerceIn(0, 255)
    return (0xFF shl 24) or (byte(r) shl 16) or (byte(g) shl 8) or byte(b)
}

/** A stable colour per agent: hue from the id, darkened until white initials reach WCAG AA (4.5:1). */
fun avatarColorArgb(id: String): Int {
    var hash = 0x811C9DC5.toInt()
    id.lowercase().forEach { hash = (hash xor it.code) * 0x01000193 }
    val hue = ((hash.toLong() and 0xFFFFFFFFL) % 360).toDouble()
    var lightness = 0.45
    var color = hslToArgb(hue, 0.55, lightness)
    while (Contrast.ratio(color, 0xFFFFFFFF.toInt()) < Contrast.TEXT_MIN && lightness > 0.1) {
        lightness -= 0.02
        color = hslToArgb(hue, 0.55, lightness)
    }
    return color
}

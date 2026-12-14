package io.uggs.orchestrator.ui.components


// Carried from 0.x ChatAvatars.kt (pure parts). The JSON-based composables were dropped with the old UI.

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

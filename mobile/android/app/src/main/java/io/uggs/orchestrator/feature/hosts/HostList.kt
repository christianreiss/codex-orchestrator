package io.uggs.orchestrator.feature.hosts

import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.listSaver
import io.uggs.orchestrator.domain.HostGroup
import io.uggs.orchestrator.feature.search.normalizeQuery
import io.uggs.orchestrator.feature.search.wordsIn

/*
 * What stands in the Hosts list and in which order. Pure, so the filter, the groups and the orders are unit tested;
 * [HostsEntry] draws it.
 */

/** Which hosts are shown. Needs you are the calls to action of both groups. */
enum class HostShow { All, Online, Offline, NeedsYou }

/** By state is the list's own order, in its groups; the other two have none. */
enum class HostSort { State, Name, LastContact }

data class HostFilter(val query: String = "", val show: HostShow = HostShow.All, val sort: HostSort = HostSort.State) {
    val words: String get() = normalizeQuery(query)
}

/** Keeps the filter over a turned window and a closed process; a word this version does not know counts as the first choice. */
val HostFilterSaver: Saver<HostFilter, Any> = listSaver(
    save = { listOf(it.query, it.show.name, it.sort.name) },
    restore = { (query, show, sort) -> HostFilter(query, HostShow.entries.firstOrNull { it.name == show } ?: HostShow.All, HostSort.entries.firstOrNull { it.name == sort } ?: HostSort.State) },
)

/** A heading or a host. [key] is stable, so rows glide to their new place. */
sealed interface HostListItem {
    val key: String

    data class Group(val group: HostGroup, val count: Int) : HostListItem { override val key get() = "group:${group.name}" }

    /** [first]: nothing of its kind stands above it, so it needs no line. [grouped]: a heading says whether it is there. */
    data class Row(val host: HostRowModel, val first: Boolean, val grouped: Boolean) : HostListItem { override val key get() = "host:${host.id}" }
}

fun HostRowModel.passes(show: HostShow): Boolean = when (show) {
    HostShow.All -> true
    HostShow.Online -> online
    HostShow.Offline -> offline
    HostShow.NeedsYou -> needsYou
}

fun hostListItems(model: HostsModel, filter: HostFilter): List<HostListItem> {
    val words = filter.words
    // The name, and the engines a host has: "kimi" finds every host that runs it.
    val rows = model.hosts.filter { it.passes(filter.show) && wordsIn((it.name + "\n" + it.engines.joinToString("\n")).lowercase(), words) }
    return when (filter.sort) {
        HostSort.State -> rows.groupBy { it.group }.flatMap { (group, hosts) ->
            listOf(HostListItem.Group(group, hosts.size)) + hosts.mapIndexed { index, host -> HostListItem.Row(host, first = index == 0, grouped = true) }
        }
        HostSort.Name -> plain(rows.sortedWith(compareBy({ it.name.lowercase() }, { it.id })))
        // The one heard of last first; who never was in contact stands at the end.
        HostSort.LastContact -> plain(rows.sortedWith(compareByDescending<HostRowModel> { it.lastSeenAt ?: Long.MIN_VALUE }.thenBy { it.name.lowercase() }))
    }
}

private fun plain(rows: List<HostRowModel>) = rows.mapIndexed { index, host -> HostListItem.Row(host, first = index == 0, grouped = false) }

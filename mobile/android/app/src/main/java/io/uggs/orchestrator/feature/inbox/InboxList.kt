package io.uggs.orchestrator.feature.inbox

import androidx.annotation.StringRes
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.listSaver
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.data.SearchRepository
import io.uggs.orchestrator.domain.ChatSection
import io.uggs.orchestrator.domain.InboxEntry
import io.uggs.orchestrator.domain.InlineChoice
import io.uggs.orchestrator.domain.NeedsYouItem
import io.uggs.orchestrator.domain.PendingStartInfo
import io.uggs.orchestrator.domain.takesAnswer
import io.uggs.orchestrator.feature.search.agentHaystack
import io.uggs.orchestrator.feature.search.normalizeQuery
import io.uggs.orchestrator.feature.search.roomHaystack
import io.uggs.orchestrator.feature.search.wordsIn
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.StatusTone

/*
 * What stands in the Agents list and in which order: one list for agents and rooms. Pure, so the order, the filters and
 * what a filter hides are unit tested; [InboxEntry] draws it.
 */

/** Agents, rooms or both. The page is called Agents and begins with them alone. */
enum class ChatKind { All, Agents, Rooms }

/** What the operator narrowed the list to. [recentOpen]: Recent is unfolded at the end. */
data class ListFilter(val query: String = "", val kind: ChatKind = ChatKind.Agents, val engine: String? = null, val recentOpen: Boolean = false) {
    /** The words as searched for: a query is matched and sent without extra spaces. */
    val words: String get() = normalizeQuery(query)
    /** The filter menu's own part: how many of its groups are narrowed. */
    val chosen: Int get() = (if (kind == ChatKind.Rooms) 1 else 0) + (if (engine == null) 0 else 1)
    val narrowed: Boolean get() = words.isNotEmpty() || chosen > 0
    /** Who types a name looks for it everywhere: a search opens Recent by itself. */
    val showsRecent: Boolean get() = recentOpen || words.isNotEmpty()
    /** And finds a room by its name too. */
    val showsRooms: Boolean get() = kind != ChatKind.Agents || words.isNotEmpty()
}

/** Keeps the filter over a turned window and a closed process; a word this version does not know counts as the default. */
val ListFilterSaver: Saver<ListFilter, Any> = listSaver(
    save = { listOf(it.query, it.kind.name, it.engine.orEmpty(), it.recentOpen.toString()) },
    restore = { (query, kind, engine, recent) ->
        ListFilter(query, ChatKind.entries.firstOrNull { it.name == kind } ?: ChatKind.Agents, engine.ifEmpty { null }, recent.toBoolean())
    },
)

/** A row, a heading or a notice of the list. [key] is stable, so rows glide to their new place. */
sealed interface ListItem {
    val key: String
    data class Error(val error: ScopeError) : ListItem { override val key get() = "error:${error.scope}" }
    data object PortalOff : ListItem { override val key get() = "portal-off" }
    /** Looks for the words in the messages themselves. */
    data class SearchMessages(val words: String) : ListItem { override val key get() = "search-messages" }
    data class Header(val section: ListSection, val count: Int?, val open: Boolean? = null) : ListItem { override val key get() = "section:${section.name}" }
    data class Needs(val item: NeedsYouItem) : ListItem { override val key get() = item.key }
    data class Starting(val start: PendingStartInfo) : ListItem { override val key get() = "starting:${start.clientMessageId}" }
    data class Row(val entry: InboxEntry, val recent: Boolean = false) : ListItem { override val key get() = entry.key }
    /** Somebody who needs the operator is hidden by the filter: never silently. */
    data class HiddenNeeds(val count: Int) : ListItem { override val key get() = "hidden-needs" }
    data object NoAgent : ListItem { override val key get() = "no-agent" }
    data object NoMatch : ListItem { override val key get() = "no-match" }
    data object RecentLoading : ListItem { override val key get() = "recent-loading" }
    data object RecentEmpty : ListItem { override val key get() = "recent-empty" }
    data object RecentFailed : ListItem { override val key get() = "recent-failed" }
}

/** The headings in the order shown: Needs you, then the console's Working, Ready and Recent. */
enum class ListSection(@param:StringRes val title: Int, val tone: StatusTone = StatusTone.Neutral) {
    NeedsYou(R.string.inbox_section_needs_you, StatusTone.Attention),
    Working(R.string.inbox_section_working),
    Ready(R.string.inbox_section_ready),
    Recent(R.string.inbox_section_recent),
}

/**
 * What of "needs you" belongs into this list: an agent that waits and what the operator sent or started themselves. Access
 * requests stand on Overview and Hosts, sign-ins on Overview and Accounts, with their owners.
 */
fun chatNeeds(state: InboxUiState): List<NeedsYouItem> =
    state.model.needsYou.filter { it is NeedsYouItem.Agent || it is NeedsYouItem.FailedSend || it is NeedsYouItem.UnknownStart }

private fun InboxEntry.passes(filter: ListFilter, rooms: Boolean): Boolean = when (this) {
    is InboxEntry.AgentRow -> filter.kind != ChatKind.Rooms && (filter.engine == null || agent.engine == filter.engine) && wordsIn(agentHaystack(agent), filter.words)
    is InboxEntry.RoomRow -> rooms && (filter.engine == null || room.agentMembers.any { it.engine == filter.engine }) && wordsIn(roomHaystack(room), filter.words)
}

private fun NeedsYouItem.passes(filter: ListFilter): Boolean = when (this) {
    is NeedsYouItem.Agent -> filter.kind != ChatKind.Rooms && (filter.engine == null || agent.engine == filter.engine) &&
        wordsIn(agentHaystack(agent) + "\n" + (agent.pendingPrompt?.question ?: needs.summary).orEmpty().lowercase(), filter.words)
    // What the operator sent or started has no name to search for.
    else -> !filter.narrowed
}

/** The list for [filter]. [searchable]: messages can be searched on this server and device. */
fun listItems(state: InboxUiState, filter: ListFilter, searchable: Boolean = false): List<ListItem> = buildList {
    // Who may not see agents has rooms alone: the default must not leave the page empty.
    val rooms = filter.showsRooms || Capability.PORTAL_READ !in state.capabilities
    state.errors.filter { it.scope != InboxScope.Approvals && (rooms || it.scope != InboxScope.Rooms) }.forEach { add(ListItem.Error(it)) }
    if (state.portalDisabled) add(ListItem.PortalOff)
    if (searchable && filter.words.length >= SearchRepository.MIN_QUERY) add(ListItem.SearchMessages(filter.words))

    val waiting = chatNeeds(state)
    val needs = waiting.filter { it.passes(filter) }
    if (waiting.size > needs.size) add(ListItem.HiddenNeeds(waiting.size - needs.size))
    if (needs.isNotEmpty()) {
        add(ListItem.Header(ListSection.NeedsYou, needs.size))
        needs.forEach { add(ListItem.Needs(it)) }
    }
    val starting = if (filter.narrowed) emptyList() else state.starting
    val sections = state.model.sections.mapValues { (_, rows) -> rows.filter { it.passes(filter, rooms) } }
    var listed = needs.size + starting.size
    for (section in listOf(ChatSection.Working, ChatSection.Ready)) {
        val rows = sections[section].orEmpty()
        val begins = if (section == ChatSection.Working) starting else emptyList()
        if (rows.isEmpty() && begins.isEmpty()) continue
        listed += rows.size
        add(ListItem.Header(ListSection.valueOf(section.name), rows.size + begins.size))
        begins.forEach { add(ListItem.Starting(it)) }
        rows.forEach { add(ListItem.Row(it)) }
    }
    val recent = (state.recent + state.model.sections[ChatSection.Recent].orEmpty()).filter { it.passes(filter, rooms) }
    val main = if (Capability.PORTAL_READ in state.capabilities) InboxScope.Agents else InboxScope.Rooms
    if (listed == 0 && waiting.isEmpty() && !filter.narrowed && !state.neverRead(main)) add(ListItem.NoAgent)
    if (listed == 0 && filter.narrowed && recent.isEmpty() && !state.recentLoading) { add(ListItem.NoMatch); return@buildList }

    // Folded under a filter it says how many it holds, or the page would look empty. A search has it open and nothing to fold.
    val counted = (filter.showsRecent || filter.narrowed) && !state.recentLoading
    add(ListItem.Header(ListSection.Recent, recent.size.takeIf { counted }, open = filter.showsRecent.takeIf { filter.words.isEmpty() }))
    if (!filter.showsRecent) return@buildList
    recent.forEach { add(ListItem.Row(it, recent = true)) }
    if (state.recentFailed) add(ListItem.RecentFailed)
    else if (state.recentLoading) add(ListItem.RecentLoading)
    else if (recent.isEmpty()) add(ListItem.RecentEmpty)
}

/** The engines the list can be narrowed to: those of its agents, in the fleet's order. */
fun listEngines(state: InboxUiState): List<String> =
    (state.model.agents.map { it.agent.engine } + state.recent.filterIsInstance<InboxEntry.AgentRow>().map { it.agent.engine })
        .filterNotNull().filter { it.isNotBlank() }.distinct().sortedBy { Engine.of(it).ordinal }

/** From here on a question is read and answered in its chat: choices never stand under half a question. */
const val LONG_QUESTION = 200

/** What a waiting agent asks, and the answers that may stand below it. */
data class Ask(val text: String?, val choices: List<InlineChoice>)

/** A question as a row shows it: every word and number, without Markdown's marks. */
fun questionWords(text: String): String = text.replace(Regex("\\*\\*|`"), "").replace(Regex("\\s+"), " ").trim()

/** [item]'s question with its answers when the whole question fits [limit], this device may answer and the agent takes it now; else its summary alone. */
fun askOf(item: NeedsYouItem.Agent, canAnswer: Boolean, limit: Int = LONG_QUESTION): Ask {
    val prompt = item.agent.pendingPrompt?.question?.let(::questionWords)?.takeIf { it.isNotEmpty() }
    val summary = item.needs.summary?.let(::questionWords)?.takeIf { it.isNotEmpty() }
    val whole = (prompt ?: summary?.takeUnless { it.endsWith("…") })?.takeIf { it.length <= limit }
    return if (canAnswer && takesAnswer(item.agent) && item.choices.isNotEmpty() && whole != null) Ask(whole, item.choices) else Ask(prompt ?: summary, emptyList())
}

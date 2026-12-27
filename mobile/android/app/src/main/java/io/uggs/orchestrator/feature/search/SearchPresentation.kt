package io.uggs.orchestrator.feature.search

import androidx.compose.runtime.Immutable
import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.AgentsSnapshot
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.model.Room
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.time.epochMillis
import io.uggs.orchestrator.data.Resource
import io.uggs.orchestrator.data.SearchRepository
import io.uggs.orchestrator.data.SearchState
import io.uggs.orchestrator.data.UnreadSnapshot
import io.uggs.orchestrator.data.outbox.ConversationKeys
import io.uggs.orchestrator.data.rooms.RoomDirectory
import io.uggs.orchestrator.domain.AgentState
import io.uggs.orchestrator.domain.agentState
import io.uggs.orchestrator.domain.isLiveRoom
import java.util.Locale

/*
 * Pure derivation of the Search screen: one full-screen surface whose empty query is
 * "Recent" (the history the Inbox no longer lists) and whose query shows two groups, local conversation
 * matches and the server's message hits. Nothing here acknowledges a reply.
 */

/** Everything the screen derives from. */
data class SearchSources(
    val me: Me? = null,
    val agents: Resource<AgentsSnapshot> = Resource(),
    /** The Inbox's room directory (live rooms); read, never swapped to another view. */
    val liveRooms: Resource<RoomDirectory> = Resource(),
    /** Search's own `view=all` read ([SearchRepository.recentRooms]). */
    val recentRooms: Resource<List<Room>> = Resource(),
    val results: SearchState = SearchState(),
    val unread: UnreadSnapshot = UnreadSnapshot(),
    val now: Long = 0,
)

/** One conversation in Recent or in the local matches. */
@Immutable
sealed interface ConversationItem {
    /** The conversation key the route opens (agent session id or `room:<id>`). */
    val key: String
    val lastActivity: Long?

    data class AgentItem(val agent: AgentSession, val state: AgentState, val unread: Int, override val lastActivity: Long?) : ConversationItem {
        override val key: String get() = agent.id
    }

    data class RoomItem(val room: Room, val live: Boolean, override val lastActivity: Long?) : ConversationItem {
        override val key: String get() = ConversationKeys.room(room.id)
        val online: Int get() = room.onlineCount ?: room.agentMembers.count { it.reachable }
        val members: Int get() = room.memberCount ?: room.agentMembers.size
    }
}

/** What the "Messages" group shows for the current query. */
@Immutable
sealed interface MessagesState {
    /** No server search on this server or device (no `search_protocol` or no `messaging.content`). */
    data object Unavailable : MessagesState
    /** The query is shorter than [SearchRepository.MIN_QUERY]. */
    data object TooShort : MessagesState
    /** Waiting for the debounce or the first answer of this query. */
    data object Searching : MessagesState
    /** The server asked to wait (429) until [retryAt]. */
    data class RateLimited(val retryAt: Long) : MessagesState
    data class Failed(val error: AppError) : MessagesState
    data class Hits(val state: SearchState) : MessagesState
}

@Immutable
data class SearchUiState(
    /** The query as sent ([normalizeQuery]); blank shows Recent. */
    val query: String = "",
    val recent: List<ConversationItem> = emptyList(),
    val recentLoading: Boolean = false,
    val recentError: AppError? = null,
    val matches: List<ConversationItem> = emptyList(),
    val messages: MessagesState = MessagesState.TooShort,
    /** The known conversation of each message hit, by route key (engine and presence of its avatar). */
    val targets: Map<String, ConversationItem> = emptyMap(),
    val now: Long = 0,
) {
    val showsRecent: Boolean get() = query.isBlank()
}

/** The server's normalisation (`searchQuerySchema`): whitespace collapsed, trimmed, at most 200 characters. */
fun normalizeQuery(text: String): String = text.replace(Regex("\\s+"), " ").trim().take(SearchRepository.MAX_QUERY)

private fun agentActivity(agent: AgentSession): Long? =
    listOf(agent.lastEventAt, agent.preview?.createdAt, agent.endedAt, agent.startedAt).firstNotNullOfOrNull { epochMillis(it) }

private fun roomActivity(room: Room): Long? =
    listOf(room.lastActivityAt, room.lastEvent?.at, room.createdAt).firstNotNullOfOrNull { epochMillis(it) }

private fun unreadOf(agent: AgentSession, unread: UnreadSnapshot): Int = unread.counts[agent.id] ?: 0

/**
 * Every conversation Search knows: all agents of the snapshot (any state) and the rooms of both reads,
 * each room once (the live directory wins, it is the fresher read).
 */
fun conversations(sources: SearchSources): List<ConversationItem> {
    val now = sources.now
    val agents = sources.agents.data?.agents.orEmpty().filter { it.id.isNotBlank() }.map { agent ->
        ConversationItem.AgentItem(agent, agentState(agent, now), unreadOf(agent, sources.unread), agentActivity(agent))
    }
    val canRooms = sources.me?.can(Capability.MESSAGING_READ) == true
    val live = if (canRooms) sources.liveRooms.data?.takeIf { it.enabled && it.supported }?.listed(now).orEmpty() else emptyList()
    val liveIds = live.map { it.id }.toSet()
    val recent = if (canRooms) sources.recentRooms.data.orEmpty().filter { it.id !in liveIds } else emptyList()
    val rooms = live.map { ConversationItem.RoomItem(it, true, roomActivity(it)) } +
        recent.map { ConversationItem.RoomItem(it, isLiveRoom(it, now), roomActivity(it)) }
    return agents + rooms
}

private val RECENT_STATES = setOf(AgentState.Offline, AgentState.Ended, AgentState.Sleeping)

/**
 * Recent (empty query): offline, ended and sleeping chats and rooms without an online member, newest
 * first. Live chats are in the Inbox and do not repeat here.
 */
fun recentItems(all: List<ConversationItem>): List<ConversationItem> = all.filter {
    when (it) {
        is ConversationItem.AgentItem -> it.state in RECENT_STATES
        is ConversationItem.RoomItem -> !it.live
    }
}.sortedWith(compareByDescending<ConversationItem> { it.lastActivity ?: 0L }.thenBy { it.key })

/** The words an agent is found by: names, host, folder, summary and engine. */
fun agentHaystack(agent: AgentSession): String = listOfNotNull(
    agent.launchName, agent.taskTitle, agent.sessionName, agent.host, agent.fqdn, agent.cwd,
    agent.preview?.summary, agent.engine, agent.username,
).joinToString("\n").lowercase(Locale.ROOT)

/** The words a room is found by: title, description, kind, member names and the last message. */
fun roomHaystack(room: Room): String = listOfNotNull(
    room.title, room.description, room.kind, room.lastEvent?.snippet, room.lastEvent?.authorName,
    *room.agentMembers.mapNotNull { it.name }.toTypedArray(),
).joinToString("\n").lowercase(Locale.ROOT)

/** Whether every word of [query] occurs in [haystack] (lower case), in any order; an empty query is in everything. */
fun wordsIn(haystack: String, query: String): Boolean =
    query.lowercase(Locale.ROOT).split(' ').filter { it.isNotBlank() }.all { haystack.contains(it) }

/** True when every word of [query] occurs in the conversation (case-insensitive, any order). */
fun matches(item: ConversationItem, query: String): Boolean = query.isNotBlank() && wordsIn(when (item) {
    is ConversationItem.AgentItem -> agentHaystack(item.agent)
    is ConversationItem.RoomItem -> roomHaystack(item.room)
}, query)

private fun ConversationItem.active(): Boolean = when (this) {
    is ConversationItem.AgentItem -> state == AgentState.Working || state == AgentState.Ready || state == AgentState.Busy || state == AgentState.Sleeping
    is ConversationItem.RoomItem -> live
}

/** Local matches: active conversations first, then by last activity. */
fun localMatches(all: List<ConversationItem>, query: String): List<ConversationItem> =
    all.filter { matches(it, query) }.sortedWith(
        compareByDescending<ConversationItem> { it.active() }.thenByDescending { it.lastActivity ?: 0L }.thenBy { it.key },
    )

/** The Messages group for [query] from the repository's state; [available] is [SearchRepository.available]. */
fun messagesState(query: String, results: SearchState, available: Boolean, now: Long): MessagesState = when {
    !available -> MessagesState.Unavailable
    query.length < SearchRepository.MIN_QUERY -> MessagesState.TooShort
    results.query != query -> results.retryAt?.takeIf { it > now }?.let { MessagesState.RateLimited(it) } ?: MessagesState.Searching
    results.error is AppError.RateLimited && results.hits.isEmpty() && (results.retryAt ?: 0) > now -> MessagesState.RateLimited(results.retryAt ?: now)
    results.error != null && results.hits.isEmpty() -> MessagesState.Failed(results.error)
    results.loading && results.hits.isEmpty() -> MessagesState.Searching
    else -> MessagesState.Hits(results)
}

/** The screen state for [query] (already normalised). */
fun buildSearchUi(sources: SearchSources, query: String, available: Boolean): SearchUiState {
    val all = conversations(sources)
    val roomsPermitted = sources.me?.can(Capability.MESSAGING_READ) == true
    val recentLoading = (sources.agents.data == null && sources.agents.error == null) ||
        (roomsPermitted && sources.recentRooms.data == null && sources.recentRooms.error == null)
    val recentError = listOf(sources.agents.error, sources.recentRooms.error.takeIf { roomsPermitted })
        .firstOrNull { it != null && it !is AppError.Local }
    val messages = if (query.isBlank()) MessagesState.TooShort else messagesState(query, sources.results, available, sources.now)
    val hitKeys = (messages as? MessagesState.Hits)?.state?.hits.orEmpty().mapNotNull { hitKey(it.scope, it.conversationKey, it.conversationId) }.toSet()
    return SearchUiState(
        query = query,
        targets = if (hitKeys.isEmpty()) emptyMap() else all.filter { it.key in hitKeys }.associateBy { it.key },
        recent = if (query.isBlank()) recentItems(all) else emptyList(),
        recentLoading = recentLoading,
        recentError = recentError,
        matches = if (query.isBlank()) emptyList() else localMatches(all, query),
        messages = messages,
        now = sources.now,
    )
}

/** The route key a message hit opens: rooms by `room:<id>`, direct chats by their session id. */
fun hitKey(scope: String?, conversationKey: String?, conversationId: String?): String? = when {
    scope == "room" -> conversationKey?.takeIf { ConversationKeys.isRoom(it) } ?: conversationId?.let { ConversationKeys.room(it) }
    else -> conversationId?.takeIf { it.isNotBlank() } ?: conversationKey?.removePrefix("agent:")?.takeIf { it.isNotBlank() }
}

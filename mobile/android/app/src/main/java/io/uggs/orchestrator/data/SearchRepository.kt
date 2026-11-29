package io.uggs.orchestrator.data

import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.model.SearchHit
import io.uggs.orchestrator.core.model.SearchResponse
import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.Endpoints
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** The search screen's state for one query. */
data class SearchState(
    val query: String = "",
    val hits: List<SearchHit> = emptyList(),
    val nextCursor: String? = null,
    /** The server stopped early (time or row budget): more may exist than shown. */
    val truncated: Boolean = false,
    val loading: Boolean = false,
    val error: AppError? = null,
) {
    val canLoadMore: Boolean get() = nextCursor != null && !loading
}

/**
 * Bounded conversation search (`GET /search`, `agent_messaging.reveal_content`, `search_protocol` 1). The
 * server allows 20 searches per minute per device, so the feature debounces typing; a newer query always
 * wins over an older answer that arrives late.
 */
class SearchRepository(private val api: ApiClient, private val me: () -> Me?) {
    private val state = MutableStateFlow(SearchState())
    val results: StateFlow<SearchState> = state.asStateFlow()
    private val lock = Mutex()
    private var generation = 0L

    /** True when this server and device can search at all. */
    val available: Boolean get() = me()?.let { it.searchProtocol >= 1 && it.can(Capability.MESSAGING_CONTENT) } ?: false

    /** Runs [query] from the start; blank clears. Shorter than [MIN_QUERY] characters is not sent. */
    suspend fun search(query: String) {
        val text = query.replace(Regex("\\s+"), " ").trim().take(MAX_QUERY)
        val mine = lock.withLock { ++generation }
        if (text.length < MIN_QUERY || !available) { state.value = SearchState(query = text); return }
        state.value = SearchState(query = text, loading = true)
        val answer = api.get(Endpoints.search(text), SearchResponse.serializer())
        lock.withLock {
            if (mine != generation) return
            state.value = when (answer) {
                is ApiResult.Ok -> SearchState(text, answer.value.results, answer.value.nextCursor, answer.value.truncated)
                is ApiResult.Err -> SearchState(text, error = answer.error)
            }
        }
    }

    /** The next page of the current query. */
    suspend fun loadMore() {
        val (current, mine) = lock.withLock { state.value to generation }
        val cursor = current.nextCursor?.takeIf { !current.loading } ?: return
        state.value = current.copy(loading = true, error = null)
        val answer = api.get(Endpoints.search(current.query, cursor), SearchResponse.serializer())
        lock.withLock {
            if (mine != generation) return
            state.value = when (answer) {
                is ApiResult.Ok -> current.copy(hits = (current.hits + answer.value.results).distinctBy { listOf(it.conversationKey, it.eventId, it.eventCursor) },
                    nextCursor = answer.value.nextCursor, truncated = answer.value.truncated, loading = false)
                is ApiResult.Err -> current.copy(loading = false, error = answer.error)
            }
        }
    }

    suspend fun clear() { lock.withLock { generation++ }; state.value = SearchState() }

    companion object {
        /** The server's bounds (`searchQuerySchema`). */
        const val MIN_QUERY = 2
        const val MAX_QUERY = 200
    }
}

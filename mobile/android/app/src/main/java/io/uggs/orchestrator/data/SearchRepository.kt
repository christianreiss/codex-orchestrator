package io.uggs.orchestrator.data

import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.model.Room
import io.uggs.orchestrator.core.model.RoomView
import io.uggs.orchestrator.core.model.RoomsPage
import io.uggs.orchestrator.core.model.SearchHit
import io.uggs.orchestrator.core.model.SearchResponse
import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.AppException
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
    /** Wall-clock ms until which the server asked to wait (429 `Retry-After`); null when not limited. */
    val retryAt: Long? = null,
) {
    val canLoadMore: Boolean get() = nextCursor != null && !loading
}

/**
 * Bounded conversation search (`GET /search`, `agent_messaging.reveal_content`, `search_protocol` 1). The
 * server allows 20 searches per minute per device, so the feature debounces typing; a newer query always
 * wins over an older answer that arrives late.
 */
class SearchRepository(private val api: ApiClient, private val me: () -> Me?) {
    /** Wall clock of the 429 back-off and of Recent's `loadedAt` (tests pass their own). */
    private var clock: () -> Long = System::currentTimeMillis

    constructor(api: ApiClient, me: () -> Me?, clock: () -> Long) : this(api, me) { this.clock = clock }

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
                is ApiResult.Err -> SearchState(text, error = answer.error, retryAt = retryAt(answer.error))
            }
        }
    }

    private fun retryAt(error: AppError): Long? = (error as? AppError.RateLimited)?.let { clock() + (it.retryAfterSeconds ?: DEFAULT_RETRY_S).coerceIn(1, MAX_RETRY_S) * 1000L }

    /** Wall-clock ms the next search may go out (after a 429); null when it may go now. */
    fun blockedUntil(): Long? = state.value.retryAt?.takeIf { it > clock() }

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
                is ApiResult.Err -> current.copy(loading = false, error = answer.error, retryAt = retryAt(answer.error))
            }
        }
    }

    suspend fun clear() { lock.withLock { generation++ }; state.value = SearchState() }

    private val recentResource = RefreshingResource({ clock() }) { loadRecentRooms() }

    /**
     * Rooms for Search › Recent: the newest rooms of every kind (`view=all`, one page of 50), read apart from
     * the Inbox's live directory so opening Search never changes what the Inbox lists. The screen keeps
     * only the ones without an online member (ended conferences, quiet groups and scopes).
     */
    val recentRooms: StateFlow<Resource<List<Room>>> = recentResource.flow

    suspend fun refreshRecent(reason: RefreshReason) = recentResource.refresh(reason)

    private suspend fun loadRecentRooms(): Result<List<Room>> {
        val me = me() ?: return Result.failure(AppException(AppError.Local(IllegalStateException("no /me yet"))))
        if (!me.can(Capability.MESSAGING_READ)) return Result.success(emptyList())
        return when (val answer = api.get(Endpoints.rooms(RoomView.All), RoomsPage.serializer())) {
            is ApiResult.Ok -> Result.success(if (answer.value.enabled) answer.value.rooms.filter { it.id.isNotBlank() } else emptyList())
            is ApiResult.Err -> when {
                answer.error.httpStatus == 404 || answer.error is AppError.Forbidden -> Result.success(emptyList())
                else -> Result.failure(AppException(answer.error))
            }
        }
    }

    companion object {
        /** The server's bounds (`searchQuerySchema`). */
        const val MIN_QUERY = 2
        const val MAX_QUERY = 200
        /** A 429 without `Retry-After` waits this long; a longer one is capped (the server's window is a minute). */
        const val DEFAULT_RETRY_S = 10
        const val MAX_RETRY_S = 60
    }
}

package io.uggs.orchestrator.feature.search

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.time.Clock
import io.uggs.orchestrator.core.time.tick
import io.uggs.orchestrator.data.RefreshReason
import io.uggs.orchestrator.data.SearchRepository
import io.uggs.orchestrator.data.UnreadSnapshot
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

/** Typing pauses this long before a server search goes out (the server allows 20 a minute). */
const val SEARCH_DEBOUNCE_MS = 500L

/** How often one query waits out a 429 before the screen shows it as failed to wait. */
private const val RATE_LIMIT_ATTEMPTS = 3

/**
 * The Search screen (PLAN decision #7). Reads the shared agent snapshot and room directory, its own
 * `view=all` room read for Recent and the server's message search. It never opens a transcript and never
 * moves a read cursor: searching is not reading.
 */
class SearchViewModel(
    private val session: SessionGraph,
    unread: Flow<UnreadSnapshot>,
    initialQuery: String,
    private val clock: Clock = Clock.System,
) : ViewModel() {
    private val repo: SearchRepository get() = session.search

    private val textState = MutableStateFlow(initialQuery)
    /** The field's text as typed. */
    val text: StateFlow<String> = textState.asStateFlow()

    /** The query a retry asks to run again now (bumped to restart the search pipeline). */
    private val retries = MutableStateFlow(0)

    private val refreshingState = MutableStateFlow(false)
    val refreshing: StateFlow<Boolean> = refreshingState.asStateFlow()

    private val sources: Flow<SearchSources> = combine(
        combine(session.me.me, session.agents.snapshot, session.rooms.directory, repo.recentRooms) { me, agents, live, recent ->
            SearchSources(me = me.data, agents = agents, liveRooms = live, recentRooms = recent)
        },
        repo.results, unread, tick(clock, 15_000),
    ) { s, results, ledger, now -> s.copy(results = results, unread = ledger, now = now) }

    val state: StateFlow<SearchUiState> = combine(sources, textState.map(::normalizeQuery).distinctUntilChanged()) { s, query ->
        buildSearchUi(s, query, repo.available)
    }.distinctUntilChanged().stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), SearchUiState(query = normalizeQuery(initialQuery), recentLoading = true))

    init {
        viewModelScope.launch { pipeline() }
        viewModelScope.launch {
            // Recent needs /me (capabilities) first; the agent snapshot is normally already fresh.
            session.me.me.first { it.data != null }
            coroutineScope {
                launch { repo.refreshRecent(RefreshReason.Open) }
                if (session.agents.snapshot.value.data == null) launch { session.agents.refresh(RefreshReason.Open) }
            }
        }
    }

    /** Debounces typing, waits out a 429 and keeps the hits of a query that is already answered. */
    private suspend fun pipeline() {
        var handled = 0
        // /me decides availability: a search opened before /me (deep link) runs once it arrives.
        val available = session.me.me.map { repo.available }.distinctUntilChanged()
        combine(textState.map(::normalizeQuery).distinctUntilChanged(), retries, available) { query, attempt, on -> Triple(query, attempt, on) }
            .collectLatest { (query, attempt, on) ->
                if (query.length < SearchRepository.MIN_QUERY || !on) {
                    if (repo.results.value.query.isNotEmpty()) repo.clear()
                    return@collectLatest
                }
                val current = repo.results.value
                val retry = attempt != handled
                handled = attempt
                if (!retry) {
                    // Back from a conversation (or the same text again): the answer is still current.
                    if (current.query == query && current.error == null) return@collectLatest
                    delay(SEARCH_DEBOUNCE_MS)
                }
                // A 429 is waited out and the same query goes again, as the screen promises ("Searching again in 12 s").
                repeat(RATE_LIMIT_ATTEMPTS) {
                    repo.blockedUntil()?.let { until -> delay((until - clock.now()).coerceAtLeast(0)) }
                    repo.search(query)
                    if (repo.results.value.error !is AppError.RateLimited) return@collectLatest
                }
            }
    }

    fun setText(value: String) { textState.value = value.take(SearchRepository.MAX_QUERY * 2) }

    fun clear() = setText("")

    /** Runs the current query again now (after an error), still waiting out a 429. */
    fun retry() { retries.value += 1 }

    fun loadMore() { viewModelScope.launch { repo.loadMore() } }

    /** Pull to refresh on Recent: the room history and the agent snapshot, in parallel. */
    fun refresh() {
        if (refreshingState.value) return
        refreshingState.value = true
        viewModelScope.launch {
            try {
                coroutineScope {
                    launch { session.agents.refresh(RefreshReason.Pull) }
                    if (session.me.current?.can(Capability.MESSAGING_READ) == true) launch { repo.refreshRecent(RefreshReason.Pull) }
                }
            } finally { refreshingState.value = false }
        }
    }
}

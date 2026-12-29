package io.uggs.orchestrator.chat.ui

import androidx.compose.runtime.Immutable
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.chat.data.ChatStatus
import io.uggs.orchestrator.chat.data.Conversation
import io.uggs.orchestrator.chat.data.MessageHit
import io.uggs.orchestrator.chat.data.Outcome
import io.uggs.orchestrator.chat.data.Project
import io.uggs.orchestrator.chat.data.outcome
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.data.RefreshReason
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** What a search or the archive shows in place of the list. */
@Immutable
private data class Found(
    val query: String = "",
    val archived: Boolean = false,
    val rows: List<Conversation> = emptyList(),
    val hits: List<MessageHit> = emptyList(),
    val complete: Boolean = true,
    val searching: Boolean = false,
    val error: AppError? = null,
)

@Immutable
internal data class ChatListUi(
    val status: ChatStatus? = null,
    val query: String = "",
    val archived: Boolean = false,
    /** Null until the server or the cache has said something. */
    val rows: List<Conversation>? = null,
    /** Messages a search found; one per conversation. */
    val hits: List<MessageHit> = emptyList(),
    val complete: Boolean = true,
    val searching: Boolean = false,
    val more: Boolean = false,
    val loadingMore: Boolean = false,
    val projects: List<Project> = emptyList(),
    val error: AppError? = null,
)

/** The list of conversations: one for the drawer, the pane and the pages that belong to them. */
internal class ChatListViewModel(private val session: SessionGraph) : ViewModel() {
    private val chat get() = session.chat
    private val found = MutableStateFlow(Found())
    private val projects = MutableStateFlow<List<Project>>(emptyList())
    private val loadingMore = MutableStateFlow(false)
    private var search: Job? = null

    val ui: StateFlow<ChatListUi> = combine(chat.status, chat.list, found, projects, loadingMore) { status, list, found, projects, more ->
        val special = found.query.isNotBlank() || found.archived
        ChatListUi(
            status.data, found.query, found.archived,
            rows = if (special) found.rows.takeIf { !found.searching || it.isNotEmpty() } else list.data?.rows,
            hits = found.hits, complete = found.complete, searching = found.searching,
            more = !special && list.data?.nextCursor != null, loadingMore = more, projects = projects,
            error = if (special) found.error else list.error.takeIf { list.data == null },
        )
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), ChatListUi(chat.status.value.data, rows = chat.list.value.data?.rows))

    init {
        viewModelScope.launch { if (chat.status.value.data == null) chat.refreshStatus(); chat.refreshList() }
        viewModelScope.launch { loadProjects() }
        // A change of a conversation may be one of a project, or of what is found.
        viewModelScope.launch { chat.list.drop(1).collect { if (!it.isLoading) { loadProjects(); if (found.value.archived || found.value.query.isNotBlank()) look(0) } } }
    }

    private suspend fun loadProjects() { (chat.api.projects() as? ApiResult.Ok)?.let { projects.value = it.value.projects } }
    fun refresh() { viewModelScope.launch { chat.refreshStatus(RefreshReason.Pull); chat.refreshList(RefreshReason.Pull); loadProjects() } }
    fun loadMore() { if (loadingMore.value) return; loadingMore.value = true; viewModelScope.launch { chat.loadMore(); loadingMore.value = false } }

    fun setQuery(query: String) { found.update { it.copy(query = query, searching = query.isNotBlank() || it.archived, hits = if (query.isBlank()) emptyList() else it.hits, rows = if (query.isBlank() && !it.archived) emptyList() else it.rows) }; look(TYPING_MS) }
    fun setArchived(on: Boolean) { found.update { it.copy(archived = on, rows = emptyList(), hits = emptyList(), searching = on || it.query.isNotBlank()) }; look(0) }

    private fun look(after: Long) {
        search?.cancel()
        val wanted = found.value
        if (wanted.query.isBlank() && !wanted.archived) { found.update { Found() }; return }
        search = viewModelScope.launch {
            delay(after)
            val hits = async { if (wanted.query.isBlank() || wanted.archived) null else chat.api.search(wanted.query.trim()) }
            val rows = chat.api.conversations(wanted.archived, wanted.query.trim())
            found.update { it.copy(rows = (rows as? ApiResult.Ok)?.value?.conversations ?: it.rows, error = (rows as? ApiResult.Err)?.error, searching = !wanted.archived) }
            val messages = hits.await()
            // A conversation whose title already stands above needs no second row.
            val named = found.value.rows.mapTo(mutableSetOf()) { it.id }
            found.update { it.copy(searching = false, hits = (messages as? ApiResult.Ok)?.value?.results.orEmpty().filter { hit -> hit.conversationId !in named }, complete = (messages as? ApiResult.Ok)?.value?.complete ?: true) }
        }
    }

    private val problemState = MutableStateFlow<AppError?>(null)
    val problem: StateFlow<AppError?> = problemState
    fun problemShown() { problemState.value = null }
    private fun act(work: suspend () -> AppError?) { viewModelScope.launch { work()?.let { problemState.value = it }; if (found.value.archived) look(0) } }
    fun rename(id: String, title: String) = act { chat.rename(id, title) }
    fun pin(row: Conversation) = act { chat.pin(row.id, !row.pinned) }
    fun archive(row: Conversation) = act { chat.archive(row.id, !row.archived) }
    fun move(id: String, project: String?) = act { chat.move(id, project) }
    fun delete(id: String, done: () -> Unit) = act { chat.delete(id).also { if (it == null) { session.chatDrafts.forget(id); done() } } }

    fun createProject(name: String, done: (Outcome<Project>) -> Unit) { viewModelScope.launch { val made = chat.api.createProject(name).outcome(); if (made is Outcome.Done) loadProjects(); done(made) } }

    private companion object { const val TYPING_MS = 300L }
}

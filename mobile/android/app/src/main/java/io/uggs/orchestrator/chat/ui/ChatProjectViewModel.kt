package io.uggs.orchestrator.chat.ui

import androidx.compose.runtime.Immutable
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.chat.data.ChatApi
import io.uggs.orchestrator.chat.data.ChatLimits
import io.uggs.orchestrator.chat.data.ChatMemory
import io.uggs.orchestrator.chat.data.Conversation
import io.uggs.orchestrator.chat.data.Project
import io.uggs.orchestrator.chat.data.ProjectDetail
import io.uggs.orchestrator.chat.data.ProjectFile
import io.uggs.orchestrator.core.model.obj
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.errorOrNull
import io.uggs.orchestrator.core.network.getOrNull
import io.uggs.orchestrator.data.RefreshReason
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.io.File

/** A file from this device whose name the project has already; [replaces] is the one that would go. */
@Immutable
internal data class TakenFile(val file: File, val name: String, val mediaType: String, val replaces: String)

@Immutable
internal data class ProjectUi(
    val detail: ProjectDetail? = null,
    /** Null until they were read. */
    val chats: List<Conversation>? = null,
    val nextChats: Int? = null,
    val error: AppError? = null,
    /** Names of files on their way. */
    val uploading: List<String> = emptyList(),
    val taken: List<TakenFile> = emptyList(),
    /** The file that became the instructions, until the next one is added. */
    val becameInstructions: String? = null,
    val refused: List<Pair<String, AppError>> = emptyList(),
    val tooLarge: List<String> = emptyList(),
    val problem: PlaceProblem? = null,
    val deleting: Boolean = false,
    val undeleted: AppError? = null,
) {
    val project: Project? get() = detail?.project
    val missing: Boolean get() = error is AppError.NotFound
    /** Files and instructions are there to read: those of a shared project may be out of this user's reach. */
    val readable: Boolean get() = project?.let { it.fleet == null || it.fleet.slug != null } == true
}

/** One project. It is read while the page is seen, and again whenever something of the chat changes. */
internal class ProjectViewModel(private val session: SessionGraph, private val id: String) : ViewModel() {
    private val chat get() = session.chat
    private val api get() = chat.api
    private val state = MutableStateFlow(ProjectUi())
    val ui: StateFlow<ProjectUi> = state.asStateFlow()
    /** How large one file may be; the server says so. */
    val fileBytes: Long get() = (chat.status.value.data?.limits ?: ChatLimits()).fileBytes
    private var gone = false

    val instructions = Writer(viewModelScope) { writing ->
        when (val saved = api.patchProject(id, instructionsChange(writing))) {
            is ApiResult.Ok -> { show(saved.value); null }
            is ApiResult.Err -> theirInstructions(api, id, saved.error)?.let { writing.copy(theirs = it) } ?: writing.copy(error = saved.error)
        }
    }
    val memory = Writer(viewModelScope) { writing ->
        val error = writing.of?.let { api.editMemory(it, writing.text.trim()).errorOrNull() }
        if (error == null) { load(); null } else writing.copy(error = error)
    }

    suspend fun watch() {
        load()
        chat.list.drop(1).collect { if (!it.isLoading) load() }
    }
    fun refresh() { viewModelScope.launch { load() } }

    private suspend fun load() = coroutineScope {
        val chats = async { readChats(state.value.chats?.size ?: 0) }
        when (val answer = api.project(id)) {
            is ApiResult.Ok -> {
                val project = answer.value.project
                state.update { it.copy(detail = answer.value, error = null) }
                instructions.change { it.against(Theirs(project.instructions, project.instructionsVersion)) }
            }
            is ApiResult.Err -> state.update { it.copy(error = answer.error, detail = if (answer.error is AppError.NotFound) null else it.detail) }
        }
        chats.await()?.let { (rows, next) -> state.update { it.copy(chats = rows, nextChats = next) } }
        Unit
    }
    /** As many pages as are on show. */
    private suspend fun readChats(wanted: Int): Pair<List<Conversation>, Int?>? {
        val first = api.conversations(project = id).getOrNull() ?: return null
        var rows = first.conversations
        var next = first.nextCursor
        while (next != null && rows.size < wanted) { val page = api.conversations(cursor = next, project = id).getOrNull() ?: break; rows = rows + page.conversations; next = page.nextCursor }
        return rows.distinctBy { it.id } to next
    }
    fun moreChats() {
        val cursor = state.value.nextChats ?: return
        viewModelScope.launch {
            val page = api.conversations(cursor = cursor, project = id).getOrNull() ?: return@launch
            state.update { it.copy(chats = (it.chats.orEmpty() + page.conversations).distinctBy { row -> row.id }, nextChats = page.nextCursor) }
        }
    }

    private fun show(project: Project) = state.update { it.copy(detail = it.detail?.copy(project = project)) }
    private fun act(at: String, say: Int, work: suspend () -> ApiResult<*>) {
        state.update { it.copy(problem = null) }
        viewModelScope.launch {
            work().errorOrNull()?.takeIf { it !is AppError.NotFound }?.let { error -> state.update { it.copy(problem = PlaceProblem(at, say, error)) } }
            load()
        }
    }

    fun rename(name: String) = act("project", R.string.ichat_not_saved) {
        api.patchProject(id, JsonObject(mapOf("name" to JsonPrimitive(name)))).also { if (it is ApiResult.Ok) { show(it.value); toList() } }
    }
    fun write() { state.value.project?.let { instructions.open(it.instructions, version = it.instructionsVersion) } }
    /** Theirs stays; nothing is left to save. */
    fun takeTheirs() { instructions.drop(); refresh() }

    fun removeFile(file: ProjectFile) = act("files", R.string.ichat_p_not_removed) { api.removeProjectFile(id, file.id) }
    fun forget(memory: ChatMemory) = act("memory", R.string.ichat_p_not_deleted) { api.deleteMemory(memory.id) }

    /** Files are about to come: what was said about earlier ones is over. */
    fun picking() = state.update { it.copy(becameInstructions = null, refused = emptyList(), tooLarge = emptyList()) }
    /** Takes [file] over and sends it. An upload goes on when the page is left. */
    fun add(file: File, name: String, mediaType: String) {
        if (file.length() > fileBytes) { file.delete(); state.update { it.copy(tooLarge = it.tooLarge + name) } } else send(file, name, mediaType, null)
    }
    private fun send(file: File, name: String, mediaType: String, replaces: String?) {
        state.update { it.copy(uploading = it.uploading + name) }
        session.scope.launch {
            val answer = api.addProjectFile(id, file, name, mediaType, replaces)
            val taken = answer.errorOrNull()?.let(::takenBy)
            if (taken != null && !gone) state.update { it.copy(taken = it.taken + TakenFile(file, name, mediaType, taken)) } else file.delete()
            state.update { now ->
                now.copy(
                    uploading = now.uploading - name,
                    becameInstructions = if (answer is ApiResult.Ok && answer.value == null) name else now.becameInstructions,
                    refused = answer.errorOrNull()?.takeIf { taken == null }?.let { now.refused + (name to it) } ?: now.refused,
                )
            }
            if (!gone) load()
        }
    }
    fun replaceTaken() { val files = clearTaken(); files.forEach { send(it.file, it.name, it.mediaType, it.replaces) } }
    fun keepTaken() = clearTaken().forEach { it.file.delete() }
    private fun clearTaken(): List<TakenFile> = state.value.taken.also { files -> state.update { it.copy(taken = it.taken - files.toSet()) } }

    fun delete(done: () -> Unit) {
        state.update { it.copy(deleting = true, undeleted = null) }
        viewModelScope.launch {
            val error = api.deleteProject(id).errorOrNull()?.takeIf { it !is AppError.NotFound }
            state.update { it.copy(deleting = false, undeleted = error) }
            if (error == null) { toList(); done() }
        }
    }
    fun forgetDelete() = state.update { it.copy(undeleted = null) }

    /** The list beside the page, or in the drawer, names the projects too. */
    private fun toList() { session.scope.launch { chat.refreshList(RefreshReason.Action) } }

    override fun onCleared() { gone = true; keepTaken() }
}

/** The change names the state it was made on, so that nobody overwrites what they have not seen. */
internal fun instructionsChange(writing: Writing) = JsonObject(mapOf("instructions" to JsonPrimitive(writing.text), "instructions_version" to JsonPrimitive(writing.version)))

/** What stands there now, when that is why the server refused. It says so itself, except where an agent was faster by a moment. */
internal suspend fun theirInstructions(api: ChatApi, project: String, error: AppError): Theirs? {
    if (error.errorCode != "chat_project_changed") return null
    val body = (error as? AppError.Conflict)?.body
    body?.str("instructions")?.let { return Theirs(it, body.str("instructions_version").orEmpty()) }
    return api.project(project).getOrNull()?.project?.let { Theirs(it.instructions, it.instructionsVersion) }
}

/** The file that has the name already, when that is why an upload was refused. */
internal fun takenBy(error: AppError): String? = (error as? AppError.Conflict)?.takeIf { it.code == "chat_project_file_exists" }?.body?.obj("file")?.str("id")

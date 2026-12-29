package io.uggs.orchestrator.chat.ui

import androidx.compose.runtime.Immutable
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.chat.data.ChatStatus
import io.uggs.orchestrator.chat.data.ChatTask
import io.uggs.orchestrator.chat.data.Mode
import io.uggs.orchestrator.chat.data.Project
import io.uggs.orchestrator.chat.data.Selection
import io.uggs.orchestrator.chat.data.TaskInput
import io.uggs.orchestrator.chat.data.Timing
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.errorOrNull
import io.uggs.orchestrator.core.network.getOrNull
import io.uggs.orchestrator.data.RefreshReason
import io.uggs.orchestrator.data.Resource
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.time.LocalDate
import java.time.ZoneId

@Immutable
internal data class TasksUi(
    /** Null until they were read. */
    val tasks: List<ChatTask>? = null,
    val projects: List<Project> = emptyList(),
    val error: AppError? = null,
    /** Tasks something is being done with. */
    val busy: Set<String> = emptySet(),
    /** The part is the task's id. */
    val problem: PlaceProblem? = null,
)

/** A task as it is being written; [id] is null for a new one. */
@Immutable
internal data class TaskForm(
    val id: String? = null,
    val name: String = "",
    val prompt: String = "",
    val timing: TimingForm,
    /** Whose clock the times follow. A task keeps the zone it was made in. */
    val zone: String,
    /** Null: the model a new chat starts with. */
    val selection: Selection? = null,
    val webSearch: Boolean = true,
    val research: Boolean = false,
    val project: String? = null,
    val sameChat: Boolean = false,
    val enabled: Boolean = true,
    /** What the server makes of the times; null while it was not asked. */
    val next: List<String>? = null,
    val impossible: AppError? = null,
    val saving: Boolean = false,
    val error: AppError? = null,
) {
    fun timing(device: ZoneId): Timing? = timingOf(timing, zone, device)
    /** What is sent; null while something is missing. A research searches the web in any case. */
    fun input(device: ZoneId): TaskInput? {
        val timing = timing(device) ?: return null
        if (name.isBlank() || prompt.isBlank() || prompt.length > TASK_CHARS) return null
        return TaskInput(name.trim(), prompt.trim(), timing, selection, webSearch || research, if (research) Mode.RESEARCH else Mode.CHAT, project, sameChat, enabled)
    }
}

internal fun taskForm(task: ChatTask?, device: ZoneId, today: LocalDate): TaskForm {
    val timing = timingForm(task?.timing, device, today)
    if (task == null) return TaskForm(timing = timing, zone = device.id)
    // Whoever changes a task whose one time is over wants it to run again.
    return TaskForm(task.id, task.name, task.prompt, timing, task.timing.timeZone, task.selection, task.webSearch, task.mode == Mode.RESEARCH, task.projectId, task.sameChat, task.enabled || task.done)
}

/** What the chat asks by itself: the list, and the one task that is being written. */
internal class ChatTasksViewModel(private val session: SessionGraph) : ViewModel() {
    private val chat get() = session.chat
    private val api get() = chat.api
    private val state = MutableStateFlow(TasksUi())
    val ui: StateFlow<TasksUi> = state.asStateFlow()
    val status: StateFlow<Resource<ChatStatus>> get() = chat.status
    private val formState = MutableStateFlow<TaskForm?>(null)
    val form: StateFlow<TaskForm?> = formState.asStateFlow()
    /** A new task whose sheet was swiped away half written. */
    private var parked: TaskForm? = null
    private val opened = Channel<String>(Channel.BUFFERED)
    /** The conversation a run began. */
    val started: Flow<String> = opened.receiveAsFlow()
    private val device: ZoneId get() = ZoneId.systemDefault()

    init {
        viewModelScope.launch { formState.map { it?.timing(device) }.distinctUntilChanged().collectLatest { if (it != null) foresee(it) } }
    }

    suspend fun watch() {
        load()
        chat.list.drop(1).collect { if (!it.isLoading) load() }
    }
    fun refresh() { viewModelScope.launch { load() } }
    private suspend fun load() {
        if (chat.status.value.data == null) viewModelScope.launch { chat.refreshStatus() }
        when (val answer = api.tasks()) {
            is ApiResult.Ok -> state.update { it.copy(tasks = answer.value.tasks, error = null) }
            is ApiResult.Err -> state.update { it.copy(error = answer.error) }
        }
        api.projects().getOrNull()?.let { answer -> state.update { it.copy(projects = answer.projects) } }
    }

    // ---- What is done with a task in the list ----

    private fun act(task: ChatTask, say: Int, work: suspend () -> AppError?) {
        if (task.id in state.value.busy) return
        state.update { it.copy(busy = it.busy + task.id, problem = null) }
        viewModelScope.launch {
            val error = work()
            state.update { it.copy(busy = it.busy - task.id, problem = error?.let { why -> PlaceProblem(task.id, say, why) }) }
        }
    }
    fun switch(task: ChatTask, on: Boolean) = act(task, R.string.ichat_not_saved) {
        val saved = api.saveTask(task.id, task.input.copy(enabled = on))
        if (saved is ApiResult.Ok) put(saved.value)
        saved.errorOrNull()
    }
    fun run(task: ChatTask) = act(task, R.string.ichat_p_not_started) {
        val ran = api.runTask(task.id)
        if (ran is ApiResult.Ok) { opened.send(ran.value.conversationId); session.scope.launch { chat.refreshList(RefreshReason.Action) } }
        ran.errorOrNull()
    }
    fun delete(task: ChatTask) = act(task, R.string.ichat_p_not_deleted) {
        api.deleteTask(task.id).errorOrNull()?.takeIf { it !is AppError.NotFound }.also { error -> if (error == null) state.update { it.copy(tasks = it.tasks?.filterNot { row -> row.id == task.id }) } }
    }
    private fun put(task: ChatTask) = state.update { now -> now.copy(tasks = now.tasks?.map { if (it.id == task.id) task else it }) }

    // ---- The one that is being written ----

    fun write(task: ChatTask?) { formState.value = parked.takeIf { task == null } ?: taskForm(task, device, LocalDate.now(device)) }
    fun edit(change: (TaskForm) -> TaskForm) = formState.update { it?.let(change)?.copy(error = null) }
    /** Swiped away: a new task waits until the next one is begun, or the page is left. */
    fun close() { parked = formState.value?.takeIf { it.id == null && (it.name.isNotBlank() || it.prompt.isNotBlank()) && !it.saving }; formState.value = null }
    fun drop() { parked = null; formState.value = null }

    /** Asks for the next times once the typing pauses. */
    private suspend fun foresee(timing: Timing) {
        delay(TYPING_MS)
        val answer = api.nextTimes(timing)
        formState.update { it?.copy(next = answer.getOrNull()?.next, impossible = answer.errorOrNull()) }
    }

    fun save() {
        val form = formState.value?.takeIf { !it.saving } ?: return
        val input = form.input(device) ?: return
        formState.value = form.copy(saving = true, error = null)
        viewModelScope.launch {
            when (val saved = api.saveTask(form.id, input)) {
                is ApiResult.Ok -> { drop(); load() }
                // Also when the sheet was swiped away meanwhile: nobody else would say that it was not saved.
                is ApiResult.Err -> formState.value = form.copy(error = saved.error)
            }
        }
    }

    private companion object { const val TYPING_MS = 350L }
}

internal const val TASK_CHARS = 30_000

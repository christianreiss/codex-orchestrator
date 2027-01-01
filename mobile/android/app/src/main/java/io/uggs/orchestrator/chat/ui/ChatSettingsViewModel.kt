package io.uggs.orchestrator.chat.ui

import androidx.compose.runtime.Immutable
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.chat.data.ChatApi
import io.uggs.orchestrator.chat.data.ChatMemory
import io.uggs.orchestrator.chat.data.ChatPrefs
import io.uggs.orchestrator.chat.data.ChatRecap
import io.uggs.orchestrator.chat.data.ChatSettings
import io.uggs.orchestrator.chat.data.ChatStatus
import io.uggs.orchestrator.chat.data.Memories
import io.uggs.orchestrator.chat.data.Selection
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.errorOrNull
import io.uggs.orchestrator.core.network.getOrNull
import io.uggs.orchestrator.data.RefreshReason
import io.uggs.orchestrator.data.Resource
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.time.ZoneId

@Immutable
internal data class SettingsUi(
    /** Null until they were read. */
    val settings: ChatSettings? = null,
    val memories: List<ChatMemory>? = null,
    /** What later chats know of earlier ones; null until it was read, or on a server that has none. */
    val recaps: List<ChatRecap>? = null,
    val error: AppError? = null,
    val problem: PlaceProblem? = null,
    /** The download of the speech models is being asked for. */
    val preparing: Boolean = false,
)

/** What holds for every chat of this user, and the voice of this device. */
internal class ChatSettingsViewModel(private val session: SessionGraph) : ViewModel() {
    private val chat get() = session.chat
    private val api get() = chat.api
    private val state = MutableStateFlow(SettingsUi())
    val ui: StateFlow<SettingsUi> = state.asStateFlow()
    val status: StateFlow<Resource<ChatStatus>> get() = chat.status
    val voice: StateFlow<ChatPrefs.Voice> get() = session.chatPrefs.voice
    fun setVoice(voice: ChatPrefs.Voice) = session.chatPrefs.setVoice(voice)
    private val saving = Mutex()

    val instructions = Writer(viewModelScope) { writing -> save { it.copy(instructions = writing.text) }?.let { writing.copy(error = it) } }
    val memory = Writer(viewModelScope) { writing ->
        val text = writing.text.trim()
        remembered(if (writing.of == null) api.addMemory(text) else api.editMemory(writing.of, text))?.let { writing.copy(error = it) }
    }

    /** Reads the page while it is seen. A download sends no events, so while one runs it is asked about, two seconds after each answer. */
    suspend fun watch() = coroutineScope {
        launch { chat.refreshStatus() }
        launch { load() }
        chat.status.map { it.data?.voice?.state == DOWNLOADING }.distinctUntilChanged().collectLatest { running ->
            while (running) { delay(ASK_AGAIN_MS); chat.refreshStatus(RefreshReason.Action) }
        }
    }
    fun refresh() { viewModelScope.launch { load() } }
    private suspend fun load() = coroutineScope {
        val memories = async { api.memories() }
        launch { loadRecaps() }
        val settings = api.settings()
        val known = memories.await()
        state.update {
            it.copy(
                settings = (settings as? ApiResult.Ok)?.value ?: it.settings, memories = (known as? ApiResult.Ok)?.value?.memories ?: it.memories,
                error = settings.errorOrNull() ?: known.errorOrNull(),
            )
        }
    }

    /** All of them, page by page; beyond that the console shows more. */
    private suspend fun loadRecaps() {
        val all = mutableListOf<ChatRecap>()
        var cursor: Int? = 0
        repeat(RECAP_PAGES) {
            val page = api.recaps(cursor ?: return@repeat).getOrNull() ?: return
            all += page.recaps
            cursor = page.nextCursor
        }
        state.update { it.copy(recaps = all) }
    }

    private suspend fun save(change: (ChatSettings) -> ChatSettings): AppError? = saving.withLock {
        when (val saved = changeSettings(api, ZoneId.systemDefault(), change)) {
            is ApiResult.Ok -> { state.update { it.copy(settings = saved.value) }; null }
            is ApiResult.Err -> saved.error
        }
    }
    /** Shows the change at once and takes it back when the server refuses. */
    private fun put(at: String, change: (ChatSettings) -> ChatSettings) {
        val before = state.value.settings ?: return
        state.update { it.copy(settings = change(before), problem = null) }
        viewModelScope.launch { save(change)?.let { error -> state.update { it.copy(settings = before, problem = PlaceProblem(at, R.string.ichat_not_saved, error)) } } }
    }
    fun setMemory(on: Boolean) = put("memory") { it.copy(memoryEnabled = on) }
    fun setRecaps(on: Boolean) = put("recaps") { it.copy(recapsEnabled = on) }
    fun setModel(selection: Selection) = put("model") { it.copy(selection = selection) }

    /** Every change of the memory answers with all of it. */
    private fun remembered(answer: ApiResult<Memories>): AppError? {
        if (answer is ApiResult.Ok) state.update { it.copy(memories = answer.value.memories) }
        return answer.errorOrNull()
    }
    fun forget(memory: ChatMemory) {
        state.update { it.copy(problem = null) }
        viewModelScope.launch { remembered(api.deleteMemory(memory.id))?.let { error -> state.update { it.copy(problem = PlaceProblem("memory", R.string.ichat_p_not_deleted, error)) } } }
    }

    fun forget(recap: ChatRecap) {
        state.update { it.copy(problem = null) }
        viewModelScope.launch {
            val error = api.deleteRecap(recap.conversationId).errorOrNull()
            state.update { if (error == null) it.copy(recaps = it.recaps?.minus(recap)) else it.copy(problem = PlaceProblem("recaps", R.string.ichat_p_not_deleted, error)) }
        }
    }
    fun prepareVoice() {
        if (state.value.preparing) return
        state.update { it.copy(preparing = true, problem = null) }
        viewModelScope.launch {
            val error = api.prepareVoice().errorOrNull()
            chat.refreshStatus(RefreshReason.Action)
            state.update { it.copy(preparing = false, problem = error?.let { why -> PlaceProblem("voice", R.string.ichat_p_not_started, why) }) }
        }
    }

    internal companion object {
        const val DOWNLOADING = "downloading"
        const val ASK_AGAIN_MS = 2_000L
        const val RECAP_PAGES = 10
    }
}

/**
 * The settings are saved as a whole. So the change is made on what is there now, not on what the page read once: a switch
 * turned here must not bring back instructions that were changed on another device. Every save says where this device is.
 */
internal suspend fun changeSettings(api: ChatApi, zone: ZoneId, change: (ChatSettings) -> ChatSettings): ApiResult<ChatSettings> = when (val now = api.settings()) {
    is ApiResult.Err -> now
    is ApiResult.Ok -> {
        val next = change(now.value).copy(timeZone = zone.id)
        when (val saved = api.saveSettings(next)) { is ApiResult.Err -> saved; is ApiResult.Ok -> ApiResult.Ok(next) }
    }
}

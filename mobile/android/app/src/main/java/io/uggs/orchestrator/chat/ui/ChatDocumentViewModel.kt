package io.uggs.orchestrator.chat.ui

import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.Stable
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import io.uggs.orchestrator.chat.data.ChatDocument
import io.uggs.orchestrator.chat.data.ChatRepository
import io.uggs.orchestrator.chat.data.KeptDocument
import io.uggs.orchestrator.chat.data.Part
import io.uggs.orchestrator.chat.data.Project
import io.uggs.orchestrator.chat.data.TakenFile
import io.uggs.orchestrator.chat.data.Thread
import io.uggs.orchestrator.chat.data.document
import io.uggs.orchestrator.chat.data.documentPage
import io.uggs.orchestrator.chat.data.keepDocument
import io.uggs.orchestrator.chat.data.saveDocument
import io.uggs.orchestrator.chat.data.takenFile
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.ServedPage
import io.uggs.orchestrator.core.network.getOrNull
import io.uggs.orchestrator.core.network.map
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.util.WeakHashMap

/** The text of version [base] while somebody changes it. */
@Stable
internal class Editing(val base: Int, val original: String) {
    val typed = TextFieldState(original)
    val dirty: Boolean get() = !typed.text.contentEquals(original)
}

/** The isolated preview of the version on show. */
internal sealed interface DocumentFrame {
    /** Text from outside had a say: it starts only after a tap. */
    data object Asks : DocumentFrame
    data object Loading : DocumentFrame
    data class Ready(val page: ServedPage) : DocumentFrame
    data class Failed(val error: AppError) : DocumentFrame
}

@Immutable
internal data class DocumentUi(
    val document: ChatDocument? = null,
    /** Why it could not be read; what is on show stays. */
    val error: AppError? = null,
    /** The newest version anybody has heard of. */
    val latest: Int = 0,
    val source: Boolean = false,
    val frame: DocumentFrame? = null,
    val editing: Editing? = null,
    val saving: Boolean = false,
    /** Somebody else made a newer version while this one was edited. */
    val overtaken: Boolean = false,
    val notSaved: AppError? = null,
    /** The project of the conversation, if this user may put files there. */
    val project: Project? = null,
    val keeping: Boolean = false,
    val taken: TakenFile? = null,
) {
    val old: Boolean get() = document != null && document.version < latest
}

internal sealed interface DocumentEffect {
    data class Kept(val document: KeptDocument) : DocumentEffect
    data class NotKept(val error: AppError) : DocumentEffect
}

/** Kinds that run or draw in the isolated preview; the app draws the others itself. */
internal fun isolated(kind: String): Boolean = kind != "markdown" && kind != "code"

/** The newest version of a document that the conversation knows, a running answer included. */
internal fun newestVersion(thread: Thread, id: String): Int = maxOf(
    thread.detail?.documents?.firstOrNull { it.id == id }?.version ?: 0,
    thread.messages.maxOfOrNull { message -> message.parts.maxOfOrNull { if (it is Part.Document && it.document.id == id) it.document.version else 0 } ?: 0 } ?: 0,
)

/** What was typed and not saved when a document was left without a question, for example by a tap on the list beside it. In memory only, and gone with the pairing. */
private object LeftBehind {
    private val texts = WeakHashMap<ChatRepository, MutableMap<String, Editing>>()
    @Synchronized fun keep(chat: ChatRepository, id: String, editing: Editing) { texts.getOrPut(chat) { mutableMapOf() }[id] = editing }
    @Synchronized fun take(chat: ChatRepository, id: String): Editing? = texts[chat]?.remove(id)
}

/** A document beside its conversation. It follows the newest version unless the reader chose another one ([wanted]) or is editing. */
internal class ChatDocumentViewModel(private val chat: ChatRepository, private val conversation: String, private val id: String, wanted: Int?) : ViewModel() {
    private val state = MutableStateFlow(DocumentUi(editing = LeftBehind.take(chat, id)))
    val ui: StateFlow<DocumentUi> = state.asStateFlow()
    private val effects = Channel<DocumentEffect>(Channel.BUFFERED)
    val effect: Flow<DocumentEffect> = effects.receiveAsFlow()

    /** The version the reader chose; null follows the newest. */
    private var chosen: Int? = wanted
    /** The version whose preview was started by a tap. */
    private var started: Int? = null
    private var reading: Job? = null
    private var framing: Job? = null

    init {
        read()
        if (conversation.isNotBlank()) viewModelScope.launch {
            chat.watch(conversation).map { newestVersion(it, id) }.distinctUntilChanged().collect { known ->
                state.update { it.copy(latest = maxOf(it.latest, known)) }
                follow()
            }
        }
        if (conversation.isNotBlank()) viewModelScope.launch {
            chat.watch(conversation).map { it.detail?.conversation?.projectId }.distinctUntilChanged().collect { project ->
                state.update { it.copy(project = null) }
                if (project != null) chat.api.projects().getOrNull()?.projects?.firstOrNull { it.id == project && it.writable }?.let { found -> state.update { it.copy(project = found) } }
            }
        }
    }

    fun read() {
        reading?.cancel()
        reading = viewModelScope.launch {
            do {
                val heard = state.value.latest
                val asked = chosen
                state.update { it.copy(error = null) }
                when (val answer = chat.api.document(id, asked)) {
                    is ApiResult.Err -> state.update { it.copy(error = answer.error) }
                    is ApiResult.Ok -> show(answer.value)
                }
                // Who opened the newest version goes on with what comes after it.
                if (asked != null && asked >= state.value.latest) chosen = null
                // A version that was announced meanwhile may be missing in this answer.
            } while (state.value.latest > heard && state.value.error == null && behind())
        }
    }
    private fun behind(): Boolean = state.value.let { it.document != null && chosen == null && it.editing == null && it.latest > it.document.version }
    private fun follow() { if (reading?.isActive != true && behind()) read() }
    private fun show(document: ChatDocument) {
        val newest = maxOf(document.version, document.versions.maxOfOrNull { it.version } ?: 0)
        state.update { it.copy(document = document, latest = maxOf(it.latest, newest), error = null) }
        frame(document)
    }

    fun choose(version: Int) {
        chosen = version.takeIf { it < state.value.latest }
        read()
    }
    fun setSource(on: Boolean) = state.update { it.copy(source = on) }

    // ---- The preview ----

    private fun frame(document: ChatDocument) {
        framing?.cancel()
        if (!isolated(document.kind)) { state.update { it.copy(frame = null) }; return }
        if (!document.trusted && started != document.version) { state.update { it.copy(frame = DocumentFrame.Asks) }; return }
        state.update { it.copy(frame = DocumentFrame.Loading) }
        framing = viewModelScope.launch {
            val frame = when (val page = chat.api.documentPage(id, document.version)) {
                is ApiResult.Err -> DocumentFrame.Failed(page.error)
                is ApiResult.Ok -> if (isolates(page.value.policy)) DocumentFrame.Ready(page.value) else DocumentFrame.Failed(AppError.Local(IllegalStateException("a page without its policy")))
            }
            state.update { it.copy(frame = frame) }
        }
    }
    /** The tap that lets a page run which text from outside had a say in, and the one that loads it again. */
    fun startPreview() { val document = state.value.document ?: return; started = document.version; frame(document) }

    // ---- Changing it ----

    fun edit() {
        val document = state.value.document ?: return
        state.update { it.copy(editing = Editing(document.version, document.content), overtaken = false, notSaved = null) }
    }
    fun stopEditing() { state.update { it.copy(editing = null, overtaken = false, notSaved = null) }; follow() }
    /** Gives up what was typed for the version that overtook it. */
    fun takeNewest() { stopEditing(); chosen = null; read() }

    fun save() {
        val editing = state.value.editing ?: return
        if (editing.dirty) put(editing.typed.text.toString()) { ApiResult.Ok(editing.base) } else stopEditing()
    }
    /** An older version becomes the newest again. */
    fun restore() { state.value.document?.let { old -> put(old.content) { chat.api.document(id, null).map { it.version } } } }

    private fun put(content: String, base: suspend () -> ApiResult<Int>) {
        if (state.value.saving) return
        state.update { it.copy(saving = true, overtaken = false, notSaved = null) }
        viewModelScope.launch {
            when (val saved = when (val on = base()) { is ApiResult.Err -> on; is ApiResult.Ok -> chat.api.saveDocument(id, on.value, content) }) {
                is ApiResult.Err -> {
                    val overtaken = saved.error.errorCode == "chat_document_changed"
                    state.update { it.copy(saving = false, overtaken = overtaken, notSaved = saved.error.takeUnless { overtaken }) }
                }
                is ApiResult.Ok -> {
                    reading?.cancel()
                    chosen = null
                    state.update { it.copy(saving = false, editing = null) }
                    show(saved.value)
                    if (conversation.isNotBlank()) chat.load(conversation)
                }
            }
        }
    }

    // ---- Into the project ----

    /** Keeps the version on show as a file of the project; [replaces] names the file that has to go for it. */
    fun keep(replaces: String? = null) {
        val document = state.value.document ?: return
        if (state.value.keeping) return
        state.update { it.copy(keeping = true, taken = null) }
        viewModelScope.launch {
            val kept = chat.api.keepDocument(id, document.version, replaces)
            val taken = (kept as? ApiResult.Err)?.error?.takenFile()
            state.update { it.copy(keeping = false, taken = taken) }
            if (kept is ApiResult.Ok) effects.send(DocumentEffect.Kept(kept.value)) else if (kept is ApiResult.Err && taken == null) effects.send(DocumentEffect.NotKept(kept.error))
        }
    }
    fun leaveTaken() = state.update { it.copy(taken = null) }

    override fun onCleared() { state.value.editing?.takeIf { it.dirty }?.let { LeftBehind.keep(chat, id, it) } }
}

package io.uggs.orchestrator.chat.ui

import androidx.compose.runtime.Immutable
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.chat.data.AttachProblem
import io.uggs.orchestrator.chat.data.ChatDrafts
import io.uggs.orchestrator.chat.data.ChatStatus
import io.uggs.orchestrator.chat.data.CreateRequest
import io.uggs.orchestrator.chat.data.Draft
import io.uggs.orchestrator.chat.data.FileRef
import io.uggs.orchestrator.chat.data.Message
import io.uggs.orchestrator.chat.data.Mode
import io.uggs.orchestrator.chat.data.Outcome
import io.uggs.orchestrator.chat.data.Part
import io.uggs.orchestrator.chat.data.Selection
import io.uggs.orchestrator.chat.data.SendRequest
import io.uggs.orchestrator.chat.data.Thread
import io.uggs.orchestrator.chat.data.resolveSelection
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.getOrNull
import io.uggs.orchestrator.data.RefreshReason
import io.uggs.orchestrator.data.Resource
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.transform
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.io.File

/** What did not work, said above the field. */
internal sealed interface ChatProblem {
    data class NotSent(val error: AppError) : ChatProblem
    data class NotSaved(val error: AppError) : ChatProblem
    data class NotStopped(val error: AppError) : ChatProblem
    /** Files that were not taken, all of one pick. */
    data class Files(val problems: List<AttachProblem>) : ChatProblem
}

internal sealed interface ChatEffect {
    /** The first message made the conversation. */
    data class Opened(val id: String) : ChatEffect
    /** The conversation was deleted here. */
    data object Gone : ChatEffect
    data class ToMessage(val id: String) : ChatEffect
}

/** What belongs to the next message or to a conversation that does not exist yet. */
@Immutable
private data class Choices(
    val picked: Selection? = null,
    val research: Boolean = false,
    val temporary: Boolean = false,
    /** Of a new conversation; an existing one has its own on the server. */
    val fleetAdmin: Boolean = false,
    val memoryOff: Boolean = false,
    /** An answer is being asked for again. */
    val asking: Boolean = false,
    val problem: ChatProblem? = null,
    val deciding: Map<String, Boolean> = emptyMap(),
    val undecided: Map<String, AppError> = emptyMap(),
)

@Immutable
internal data class ChatUi(
    val id: String? = null,
    val status: Resource<ChatStatus> = Resource(),
    val thread: Thread? = null,
    val draft: Draft = Draft(),
    val selection: Selection? = null,
    val webSearch: Boolean = true,
    val research: Boolean = false,
    val fleetAdmin: Boolean = false,
    val temporary: Boolean = false,
    val asking: Boolean = false,
    val problem: ChatProblem? = null,
    /** Cards whose decision is on its way (true: approved), and those whose decision did not get through. */
    val deciding: Map<String, Boolean> = emptyMap(),
    val undecided: Map<String, AppError> = emptyMap(),
    /** This chat knows nothing of others, and they learn nothing from it. A temporary one never does. */
    val memoryOff: Boolean = false,
) {
    val server: ChatStatus? get() = status.data
    val engine get() = server?.engine(selection?.engine)
    val editing: Message? get() = draft.editing
    val sending: Boolean get() = asking || draft.sending
    val running: Boolean get() = thread?.detail?.run != null
    val title: String get() = thread?.detail?.conversation?.title.orEmpty()
    val missing: Boolean get() = thread?.error is AppError.NotFound
    val canWrite: Boolean get() = server?.enabled == true && server?.available == true
    /** What the next message goes behind is known: in a conversation that was not read yet it would begin a second branch and hide the rest. */
    val current: Boolean get() = id == null || thread?.fresh == true
    val canSend: Boolean get() = canWrite && current && !running && !sending && selection != null && draft.ready && (draft.text.isNotBlank() || draft.files.isNotEmpty()) &&
        draft.text.length <= (server?.limits?.textChars ?: 0)
}

/** One conversation, or with [id] null the one that the first message will make. */
internal class ChatViewModel(private val session: SessionGraph, val id: String?, private val project: String?) : ViewModel() {
    private val chat get() = session.chat
    private val drafts get() = session.chatDrafts
    private val draftKey = id ?: ChatDrafts.NEW
    private val choices = MutableStateFlow(Choices())
    private val effects = Channel<ChatEffect>(Channel.BUFFERED)
    val effect: Flow<ChatEffect> = effects.receiveAsFlow()
    private val memory = MarkdownMemory()

    private val thread: Flow<Thread?> = if (id == null) flowOf(null) else chat.watch(id)
    /** The user's own first choice, from the chat's settings. */
    private val preferred = MutableStateFlow<Selection?>(null)

    val ui: StateFlow<ChatUi> = combine(chat.status, thread, drafts.draft(draftKey), choices, combine(session.chatPrefs.webSearch, preferred) { web, own -> web to own }) { status, thread, draft, own, (webSearch, preferred) ->
        val conversation = thread?.detail?.conversation
        val server = status.data
        val selection = server?.let {
            resolveSelection(it, own.picked, conversation?.selection, thread?.detail?.messages?.lastOrNull { message -> message.selection != null }?.selection, if (id == null) preferred else null)
        }
        ChatUi(
            id, status, thread, draft, selection, webSearch, own.research && server?.engine(selection?.engine)?.webSearch == true,
            fleetAdmin = server?.fleetAdmin == true && (if (id == null) own.fleetAdmin else conversation?.fleetAdmin == true),
            own.temporary, own.asking, own.problem ?: draft.notSent?.let(ChatProblem::NotSent), own.deciding, own.undecided,
            memoryOff = if (id == null) own.memoryOff && !own.temporary else conversation?.memoryOff == true,
        )
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), ChatUi(id, chat.status.value, id?.let(chat::peek), drafts.current(draftKey)))

    /** The conversation as rows; at most one picture per frame, however fast the words arrive. */
    val rows: StateFlow<List<ChatRow>> = thread.map { it?.messages.orEmpty() }.distinctUntilChanged().conflate()
        .transform { emit(chatRows(it, memory)); delay(FRAME_MS) }.flowOn(Dispatchers.Default)
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), id?.let(chat::peek)?.let { chatRows(it.messages, memory) }.orEmpty())

    init {
        viewModelScope.launch {
            if (chat.status.value.data == null) chat.refreshStatus()
        }
    }

    /** A new chat starts with the model from the chat's settings, also when that was changed a moment ago. */
    suspend fun readPreferred() { if (id == null) chat.api.settings().getOrNull()?.let { preferred.value = it.selection } }

    fun refresh() { viewModelScope.launch { chat.refreshStatus(RefreshReason.Action); id?.let { chat.load(it) } } }

    /** What the field holds after a key. */
    fun type(text: String) { drafts.typed(draftKey, text); if (choices.value.problem != null) choices.update { it.copy(problem = null) } }
    /** Words from elsewhere, for example dictation: the field takes them over. */
    fun setText(text: String) = drafts.setText(draftKey, text)
    /** Files are about to come: what was said about earlier ones is over. */
    fun picking() = choices.update { it.copy(problem = null) }
    fun attach(file: File, name: String, mediaType: String) {
        val limits = chat.status.value.data?.limits ?: return
        val problem = drafts.add(draftKey, file, name, mediaType, limits) ?: return
        choices.update { it.copy(problem = ChatProblem.Files((it.problem as? ChatProblem.Files)?.problems.orEmpty().minus(problem) + problem)) }
    }
    fun retryUpload(key: String) = drafts.retry(draftKey, key)
    fun removeUpload(key: String) = drafts.remove(draftKey, key)

    fun select(selection: Selection) {
        choices.update { it.copy(picked = selection) }
        if (id != null) viewModelScope.launch { chat.select(id, selection) }
    }
    fun setWebSearch(on: Boolean) = session.chatPrefs.setWebSearch(on)
    fun setResearch(on: Boolean) = choices.update { it.copy(research = on) }
    fun setTemporary(on: Boolean) = choices.update { it.copy(temporary = on) }
    fun setFleetAdmin(on: Boolean) {
        if (id == null) { choices.update { it.copy(fleetAdmin = on) }; return }
        switch { chat.fleetAdmin(id, on) }
    }
    fun setMemoryOff(off: Boolean) {
        if (id == null) choices.update { it.copy(memoryOff = off) } else switch { chat.memoryOff(id, off) }
    }
    private fun switch(change: suspend () -> AppError?) {
        val before = switching?.takeIf { it.isActive }
        switching = session.scope.async {
            val earlier = before?.await()
            change()?.also { error -> choices.update { it.copy(problem = ChatProblem.NotSaved(error)) } } ?: earlier
        }
    }
    /** What an answer may do has to be settled before it is asked for. */
    private var switching: Deferred<AppError?>? = null

    // ---- Sending ----

    fun send() {
        val now = ui.value
        if (!now.canSend) return
        // The field is a moment ahead of the page.
        val draft = drafts.current(draftKey)
        if (draft.sending || !draft.ready || (draft.text.isBlank() && draft.files.isEmpty())) return
        val editing = draft.editing
        val messages = now.thread?.messages.orEmpty()
        val parent = if (editing != null) editing.parentId else messages.lastOrNull()?.id
        val files = draft.files.mapNotNull { it.file?.id } + editing?.files.orEmpty().map { it.id }
        val mode = when {
            editing != null -> modeOf(messages.getOrNull(messages.indexOfFirst { it.id == editing.id } + 1))
            now.research -> Mode.RESEARCH
            else -> Mode.CHAT
        }
        val selection = now.selection ?: return
        val ids = drafts.ticket(draftKey, listOf(parent, draft.text, files, mode), id)
        val create = if (id != null) null else CreateRequest(ids.conversation, selection, project, now.temporary.takeIf { it }, now.fleetAdmin.takeIf { it }, now.memoryOff.takeIf { it })
        val request = SendRequest(ids.message, parent, draft.text, files, selection, mode == Mode.RESEARCH || searches(now, selection), mode)
        val settled = switching?.takeIf { it.isActive }
        drafts.sending(draftKey)
        choices.update { it.copy(problem = null) }
        // Not in the scope of the page: whoever sends and turns to something else has sent.
        session.scope.launch {
            settled?.await()?.let { error -> return@launch drafts.notSent(draftKey, error) }
            when (val outcome = chat.send(ids.conversation, create, request)) {
                is Outcome.Refused -> drafts.notSent(draftKey, outcome.error)
                is Outcome.Done -> {
                    drafts.sent(draftKey, draft)
                    if (id != null) choices.update { it.copy(research = false) } else { choices.value = Choices(); effects.send(ChatEffect.Opened(ids.conversation)) }
                }
            }
        }
    }
    private fun searches(now: ChatUi, selection: Selection) = now.webSearch && now.server?.engine(selection.engine)?.webSearch == true
    /** Asking again for an answer that was a research is a research again. */
    private fun modeOf(answer: Message?): String = if (answer?.parts?.any { it is Part.Research } == true) Mode.RESEARCH else Mode.CHAT

    fun edit(message: Message) { drafts.edit(draftKey, message); choices.update { it.copy(problem = null) } }
    fun stopEditing() = drafts.stopEditing(draftKey)

    fun retry(message: Message, other: Selection? = null) {
        val now = ui.value
        val selection = other ?: now.selection ?: return
        if (id == null || now.sending || now.running) return
        val settled = switching?.takeIf { it.isActive }
        choices.update { it.copy(asking = true, problem = null) }
        session.scope.launch {
            val mode = modeOf(message)
            val outcome = settled?.await()?.let { Outcome.Refused(it) } ?: chat.retry(id, message.id, selection, mode == Mode.RESEARCH || searches(now, selection), mode)
            choices.update { it.copy(asking = false, problem = (outcome as? Outcome.Refused)?.let { refused -> ChatProblem.NotSent(refused.error) }) }
        }
    }
    fun branch(message: String) = act { chat.branch(id!!, message).error() }
    fun stop() { if (id != null) viewModelScope.launch { chat.stop(id)?.let { error -> choices.update { it.copy(problem = ChatProblem.NotStopped(error)) } } } }

    /** A message that a search found: it may stand on another branch than the one on show. */
    fun reveal(message: String) {
        if (id == null) return
        viewModelScope.launch {
            if (chat.peek(id)?.detail == null) chat.load(id)
            if (chat.peek(id)?.detail?.messages?.none { it.id == message } == true) chat.branch(id, message)
            effects.send(ChatEffect.ToMessage(message))
        }
    }

    // ---- The conversation itself ----

    fun rename(title: String) = act { chat.rename(id!!, title) }
    fun pin(on: Boolean) = act { chat.pin(id!!, on) }
    fun archive(on: Boolean) = act { chat.archive(id!!, on) }
    fun move(project: String?) = act { chat.move(id!!, project) }
    fun keep() = act { chat.keep(id!!) }
    fun delete() = act { chat.delete(id!!).also { if (it == null) { drafts.forget(draftKey); effects.send(ChatEffect.Gone) } } }
    fun seen() { if (id != null) viewModelScope.launch { chat.seen(id) } }

    fun decide(action: String, approve: Boolean, confirmText: String?) {
        if (id == null || action in choices.value.deciding) return
        choices.update { it.copy(deciding = it.deciding + (action to approve), undecided = it.undecided - action) }
        viewModelScope.launch {
            val outcome = chat.decide(id, action, approve, confirmText)
            choices.update { it.copy(deciding = it.deciding - action, undecided = if (outcome is Outcome.Refused) it.undecided + (action to outcome.error) else it.undecided) }
        }
    }

    private fun act(work: suspend () -> AppError?) {
        if (id == null) return
        viewModelScope.launch { work()?.let { error -> choices.update { it.copy(problem = ChatProblem.NotSaved(error)) } } }
    }
    private fun Outcome<Unit>.error(): AppError? = (this as? Outcome.Refused)?.error

    /** The files of the message that is written again, which go with it. */
    val editedFiles: List<FileRef> get() = drafts.current(draftKey).editing?.files.orEmpty()

    private companion object { const val FRAME_MS = 32L }
}

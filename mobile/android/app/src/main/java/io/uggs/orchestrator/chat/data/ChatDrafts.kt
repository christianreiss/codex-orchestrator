package io.uggs.orchestrator.chat.data

import androidx.compose.runtime.Immutable
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.Idempotency
import io.uggs.orchestrator.core.store.BlobWriter
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import java.io.File

enum class AttachmentState { Uploading, Ready, Failed }

/** A file of the next message. The server reads it when it arrives; [file] is what it became there. */
@Immutable
data class Attachment(
    val key: String,
    val name: String,
    val mediaType: String,
    val size: Long,
    val local: File?,
    val state: AttachmentState = AttachmentState.Uploading,
    val sent: Long = 0,
    val file: FileRef? = null,
    val error: AppError? = null,
) {
    val progress: Float get() = if (size <= 0) 0f else (sent.toFloat() / size).coerceIn(0f, 1f)
    /** The server writes a recording down before it answers. */
    val isAudio: Boolean get() = mediaType.startsWith("audio/")
}

@Immutable
data class Draft(
    val text: String = "",
    val files: List<Attachment> = emptyList(),
    /** Counts the changes of [text] that did not come from the field itself: only those are written into it, never the echo of its own typing. */
    val revision: Int = 0,
    /** The question that is being asked again in other words, and the words that wait meanwhile. */
    val editing: Message? = null,
    val aside: String = "",
    /** On its way, also after the page was left. */
    val sending: Boolean = false,
    val notSent: AppError? = null,
) {
    val uploading: Boolean get() = files.any { it.state == AttachmentState.Uploading }
    val ready: Boolean get() = files.all { it.state == AttachmentState.Ready }
}

/** Why a file was not taken. */
sealed interface AttachProblem {
    data class Empty(val name: String) : AttachProblem
    data class TooLarge(val name: String, val megabytes: Long) : AttachProblem
    data class TooMany(val most: Int) : AttachProblem
}

@Serializable
private data class DraftFile(val version: Int = 1, val owner: String = "", val texts: Map<String, String> = emptyMap())

/**
 * What is written and not sent, per conversation ([NEW] before the first message). The words survive a restart of the app,
 * the files only while it runs: the server drops what was never sent.
 */
class ChatDrafts(
    private val scope: CoroutineScope, private val api: ChatApi, private val writer: BlobWriter, private val owner: String,
    /** A temporary conversation leaves no words on the device. */
    private val temporary: (String) -> Boolean = { false },
) {
    private val state = MutableStateFlow<Map<String, Draft>>(emptyMap())
    private val uploads = mutableMapOf<String, Job>()
    private val tickets = mutableMapOf<String, Ticket>()
    private var saving: Job? = null

    fun draft(key: String): Flow<Draft> = state.map { it[key] ?: Draft() }.distinctUntilChanged()
    fun current(key: String): Draft = state.value[key] ?: Draft()

    /** The words as they stand in the field right now. */
    fun typed(key: String, text: String) { edit(key) { it.copy(text = text, notSent = null) }; save() }
    /** Words from elsewhere: a question that is edited, dictation, another app. */
    fun setText(key: String, text: String) { edit(key) { it.copy(text = text, revision = it.revision + 1) }; save() }

    /** Asks [question] again in other words. What stood in the field waits. */
    fun edit(key: String, question: Message) {
        edit(key) { it.copy(text = question.text, revision = it.revision + 1, editing = question, aside = if (it.editing == null) it.text else it.aside, notSent = null) }
        save()
    }
    fun stopEditing(key: String) {
        edit(key) { if (it.editing == null) it else it.copy(text = it.aside, revision = it.revision + 1, editing = null, aside = "", notSent = null) }
        save()
    }

    /** Takes [local] over and sends it at once; the answer says why it was not taken. */
    fun add(key: String, local: File, name: String, mediaType: String, limits: ChatLimits): AttachProblem? {
        val size = local.length()
        val refused = when {
            size == 0L -> AttachProblem.Empty(name)
            size > limits.fileBytes -> AttachProblem.TooLarge(name, limits.fileBytes / 1024 / 1024)
            current(key).files.size >= limits.files -> AttachProblem.TooMany(limits.files)
            else -> null
        }
        if (refused != null) { local.delete(); return refused }
        val item = Attachment(Idempotency.newKey(), name, mediaType, size, local)
        edit(key) { it.copy(files = it.files + item) }
        upload(key, item)
        return null
    }
    fun retry(key: String, attachment: String) {
        val item = current(key).files.firstOrNull { it.key == attachment && it.state == AttachmentState.Failed } ?: return
        change(key, attachment) { it.copy(state = AttachmentState.Uploading, sent = 0, error = null) }
        upload(key, item)
    }
    fun remove(key: String, attachment: String) {
        val item = current(key).files.firstOrNull { it.key == attachment } ?: return
        synchronized(uploads) { uploads.remove(attachment)?.cancel() }
        edit(key) { it.copy(files = it.files.filterNot { file -> file.key == attachment }) }
        item.local?.delete()
        item.file?.let { file -> scope.launch { api.discard(file.id) } }
    }

    private fun upload(key: String, item: Attachment) {
        val local = item.local ?: return
        val job = scope.launch {
            when (val answer = api.upload(local, item.name, item.mediaType) { sent -> change(key, item.key) { if (sent - it.sent < PROGRESS_STEP && sent < it.size) it else it.copy(sent = sent) } }) {
                is ApiResult.Ok -> {
                    local.delete()
                    change(key, item.key) { it.copy(state = AttachmentState.Ready, file = answer.value, local = null) }
                }
                is ApiResult.Err -> change(key, item.key) { it.copy(state = AttachmentState.Failed, error = answer.error) }
            }
            synchronized(uploads) { uploads.remove(item.key) }
        }
        synchronized(uploads) { if (job.isActive) uploads[item.key] = job }
    }
    private fun change(key: String, attachment: String, change: (Attachment) -> Attachment) = edit(key) { draft -> draft.copy(files = draft.files.map { if (it.key == attachment) change(it) else it }) }

    /** The ids of a send that may or may not have arrived. */
    data class Ticket(val content: List<Any?>, val conversation: String, val message: String)
    /** The same [content] goes again under the same ids, so nothing is there twice; [conversation] is null for a new one. */
    fun ticket(key: String, content: List<Any?>, conversation: String?): Ticket = synchronized(tickets) {
        tickets[key]?.takeIf { it.content == content } ?: Ticket(content, conversation ?: Idempotency.newKey(), Idempotency.newKey()).also { tickets[key] = it }
    }
    fun sending(key: String) = edit(key) { it.copy(sending = true, notSent = null) }
    fun notSent(key: String, error: AppError) = edit(key) { it.copy(sending = false, notSent = error) }
    /** The message went out: what was typed meanwhile stays, and what waited comes back. */
    fun sent(key: String, draft: Draft) {
        synchronized(tickets) { tickets.remove(key) }
        val gone = draft.files.mapTo(mutableSetOf()) { it.key }
        edit(key) { now ->
            val rest = listOf(now.aside, if (now.text == draft.text) "" else now.text).filter { it.isNotBlank() }.joinToString("\n\n")
            now.copy(files = now.files.filterNot { it.key in gone }, text = rest, revision = if (rest == now.text) now.revision else now.revision + 1, editing = null, aside = "", sending = false, notSent = null)
        }
        save()
    }
    fun forget(key: String) {
        current(key).files.forEach { remove(key, it.key) }
        synchronized(tickets) { tickets.remove(key) }
        state.update { it - key }
        save()
    }

    private fun edit(key: String, change: (Draft) -> Draft) = state.update { all ->
        val next = change(all[key] ?: Draft())
        // An empty one keeps its count as long as the app runs: a page that saw it must notice the next words from elsewhere.
        // The one that was touched last stands last.
        if (next == Draft()) all - key else all - key + (key to next)
    }
    private fun save() = synchronized(uploads) {
        saving?.cancel()
        saving = scope.launch { delay(SAVE_AFTER_MS); write() }
    }
    private fun write() {
        var room = MAX_SAVED
        val texts = state.value.entries.filterNot { temporary(it.key) }.map { (key, draft) -> key to if (draft.editing == null) draft.text else draft.aside }
            .filter { (_, text) -> text.isNotBlank() }.takeLast(MAX_DRAFTS).asReversed().takeWhile { (_, text) -> room -= text.length; room >= 0 }.asReversed().toMap()
        writer.persist(if (texts.isEmpty()) null else AppJson.encodeToString(DraftFile.serializer(), DraftFile(owner = owner, texts = texts)))
    }
    fun saveNow() { synchronized(uploads) { saving?.cancel(); saving = null }; write() }

    fun restore() {
        val saved = runCatching { writer.read()?.let { AppJson.decodeFromString(DraftFile.serializer(), it) } }.getOrNull()?.takeIf { it.version == 1 && it.owner == owner } ?: return
        state.update { now -> saved.texts.mapValues { Draft(it.value, revision = 1) } + now }
    }
    fun clear() {
        synchronized(uploads) { uploads.values.forEach { it.cancel() }; uploads.clear(); saving?.cancel() }
        state.value.values.forEach { draft -> draft.files.forEach { it.local?.delete() } }
        state.value = emptyMap()
        synchronized(tickets) { tickets.clear() }
        writer.discard()
    }

    companion object {
        const val NEW = "new"
        const val FILE = "iris-chat-drafts.bin"
        const val MAX_BYTES = 2 * 1024 * 1024
        /** Characters of all drafts together, the newest first; one message may have half of them. */
        private const val MAX_SAVED = 400_000
        private const val MAX_DRAFTS = 20
        private const val SAVE_AFTER_MS = 500L
        private const val PROGRESS_STEP = 128 * 1024
    }
}

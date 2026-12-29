package io.uggs.orchestrator.chat.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import io.uggs.orchestrator.chat.data.ChatApi
import io.uggs.orchestrator.chat.data.ChatFileStore
import io.uggs.orchestrator.chat.data.FileRef
import io.uggs.orchestrator.chat.data.SheetRows
import io.uggs.orchestrator.chat.data.filePage
import io.uggs.orchestrator.chat.data.preview
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

/** What the page shows of a file. */
internal sealed interface FileView {
    data object Loading : FileView
    data class Picture(val file: File) : FileView
    data class Pages(val count: Int) : FileView
    /** [blocks] are pieces of the text that a list can draw one by one. */
    data class Words(val blocks: List<String>, val code: Boolean, val truncated: Boolean) : FileView
    data class Table(val sheets: List<SheetRows>) : FileView
    data object None : FileView
    data class Failed(val error: AppError) : FileView
}

internal class ChatFileViewModel(private val files: ChatFileStore, private val api: ChatApi, private val file: FileRef) : ViewModel() {
    private val state = MutableStateFlow<FileView>(FileView.Loading)
    val view: StateFlow<FileView> = state.asStateFlow()
    private var loading: Job? = null

    init { load() }

    fun load() {
        loading?.cancel()
        state.value = FileView.Loading
        // A picture needs no answer about how it can be shown.
        loading = viewModelScope.launch { state.value = if (file.kind == "image") picture() else shown() }
    }
    private suspend fun picture(): FileView = when (val got = files.file(file)) { is ApiResult.Ok -> FileView.Picture(got.value); is ApiResult.Err -> FileView.Failed(got.error) }
    private suspend fun shown(): FileView = when (val answer = api.preview(file.id)) {
        is ApiResult.Err -> FileView.Failed(answer.error)
        is ApiResult.Ok -> answer.value.let { preview ->
            when (preview.type) {
                "image" -> picture()
                "text" -> FileView.Words(withContext(Dispatchers.Default) { textBlocks(preview.text) }, code = isCode(file.name), preview.truncated)
                "table" -> if (preview.sheets.isEmpty()) FileView.None else FileView.Table(preview.sheets)
                "pages" -> if (preview.count > 0) FileView.Pages(preview.count) else FileView.None
                else -> FileView.None
            }
        }
    }

    /** Page [number], from 1, as a picture in the cache. */
    suspend fun page(number: Int): ApiResult<File> = files.kept("${file.id}-page-$number.png") { api.filePage(file.id, number, it) }
}

/** A text in pieces of at most [BLOCK_LINES] lines and [BLOCK_CHARS] characters: half a million characters in one piece would stand still while they are measured. */
internal fun textBlocks(text: String): List<String> {
    val out = mutableListOf<String>()
    val block = StringBuilder()
    var lines = 0
    fun close() { if (lines > 0) out += block.toString(); block.clear(); lines = 0 }
    for (line in text.lineSequence()) for (piece in if (line.length <= BLOCK_CHARS) listOf(line) else line.chunked(BLOCK_CHARS)) {
        if (lines == BLOCK_LINES || block.length + piece.length > BLOCK_CHARS) close()
        if (lines > 0) block.append('\n')
        block.append(piece)
        lines++
    }
    close()
    return out
}
private const val BLOCK_LINES = 40
private const val BLOCK_CHARS = 4_000

private val PROSE = setOf("txt", "text", "md", "markdown", "rst", "docx", "doc", "odt", "rtf", "epub", "pdf", "pptx", "ppt", "odp")
/** Everything that is not written to be read is shown letter under letter; a name without an ending is a script or a setting. */
internal fun isCode(name: String): Boolean = name.substringAfterLast('/').substringAfterLast('.', "").lowercase() !in PROSE

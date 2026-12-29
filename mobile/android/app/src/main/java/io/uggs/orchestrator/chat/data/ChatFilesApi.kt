package io.uggs.orchestrator.chat.data

import androidx.compose.runtime.Immutable
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.obj
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.ServedPage
import io.uggs.orchestrator.core.network.map
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.io.File
import java.util.UUID

/*
 * Files and documents of the chat (docs/chat.md, "Files and code", "Documents"): their shapes, the routes of [ChatApi] for
 * them, and the way a file takes out of the app.
 */

@Immutable @Serializable
data class SheetRows(val name: String = "", val rows: List<List<String>> = emptyList(), val more: Boolean = false)

/** How far the server can show a file; [type] is `image`, `text`, `table`, `pages` or `none`, and says which of the others count. */
@Immutable @Serializable
data class FilePreview(val type: String = "none", val text: String = "", val truncated: Boolean = false, val sheets: List<SheetRows> = emptyList(), val count: Int = 0)

/** A document that is now a file of a project. */
@Serializable
data class KeptDocument(val name: String = "", @SerialName("project_id") val projectId: String = "", val project: String = "")

/** The file that has the name already; naming its id replaces it. */
@Immutable @Serializable
data class TakenFile(val id: String, val name: String = "")

fun AppError.takenFile(): TakenFile? = (this as? AppError.Conflict)?.takeIf { it.code == "chat_project_file_exists" }?.body?.obj("file")
    ?.let { runCatching { AppJson.decodeFromJsonElement(TakenFile.serializer(), it) }.getOrNull() }

/** Pages, a built app or a Word document are made while the request waits; the sandbox gives up after 200 s. */
private const val WORK_SECONDS = 210

suspend fun ChatApi.preview(file: String): ApiResult<FilePreview> = client.get(path("/files/${seg(file)}/preview"), FilePreview.serializer(), WORK_SECONDS)
/** One page as a picture, from 1. */
suspend fun ChatApi.filePage(file: String, page: Int, to: File): ApiResult<File> = client.download(path("/files/${seg(file)}/pages/$page"), to, ChatFileStore.MAX_FILE, WORK_SECONDS)

/** Without [version] the newest one. */
suspend fun ChatApi.document(id: String, version: Int?): ApiResult<ChatDocument> = client.get(path("/documents/${seg(id)}" + (version?.let { "?version=$it" } ?: "")))
suspend fun ChatApi.saveDocument(id: String, base: Int, content: String): ApiResult<ChatDocument> =
    client.put(path("/documents/${seg(id)}"), JsonObject(mapOf("base_version" to JsonPrimitive(base), "content" to JsonPrimitive(content))))
/** The isolated page of a document and the policy it must be shown under. */
suspend fun ChatApi.documentPage(id: String, version: Int): ApiResult<ServedPage> = page("/documents/${seg(id)}/view?version=$version")
suspend fun ChatApi.keepDocument(id: String, version: Int, replaces: String?): ApiResult<KeptDocument> =
    client.post(path("/documents/${seg(id)}/project"), JsonObject(buildMap { put("version", JsonPrimitive(version)); replaces?.let { put("replaces", JsonPrimitive(it)) } }))

/** An agent that can take work now. */
@Immutable @Serializable
data class Taker(val id: String, val name: String = "", val engine: String = "", val host: String = "", val task: String? = null)
/** A host where a new agent can start. */
@Immutable @Serializable
data class StartPlace(val id: Long, val name: String = "", val engines: List<String> = emptyList(), val directory: String? = null)
@Immutable @Serializable
data class Takers(val agents: List<Taker> = emptyList(), val hosts: List<StartPlace> = emptyList())

/** Who gets a document: an agent that runs, or a new one. */
@Immutable
sealed interface Recipient {
    data class Running(val agent: String) : Recipient
    data class New(val host: Long, val engine: String, val title: String, val directory: String?) : Recipient
}

suspend fun ChatApi.takers(): ApiResult<Takers> = client.get(path("/agents"))
/** [id] is the click's: the same one sent again hands nothing over twice. */
suspend fun ChatApi.handOver(document: String, version: Int, id: String, task: String, to: Recipient): ApiResult<ChatAction> =
    client.post(path("/documents/${seg(document)}/handover"), JsonObject(buildMap {
        put("id", JsonPrimitive(id)); put("version", JsonPrimitive(version)); put("task", JsonPrimitive(task))
        when (to) {
            is Recipient.Running -> put("to", JsonPrimitive(to.agent))
            is Recipient.New -> put("start", JsonObject(buildMap {
                put("host_id", JsonPrimitive(to.host)); put("engine", JsonPrimitive(to.engine)); put("title", JsonPrimitive(to.title))
                to.directory?.let { put("directory", JsonPrimitive(it)) }
            }))
        }
    }), id)

/** A file on its way out of the app, under the [name] it carries there. */
class OutFile(val file: File, val name: String, val mediaType: String)

/**
 * Something made for the way out. It is not kept for the next time, which may give something else, but it stays for a day:
 * the app it went to may read it later.
 */
private suspend fun ChatFileStore.made(name: String, mediaType: String, fetch: suspend (File, (String) -> Unit) -> ApiResult<File>): ApiResult<OutFile> {
    val target = withContext(Dispatchers.IO) {
        val out = File(dir, "out").apply { mkdirs() }
        val old = System.currentTimeMillis() - A_DAY_MS
        out.listFiles().orEmpty().forEach { if (it.lastModified() < old) it.delete() }
        File(out, UUID.randomUUID().toString())
    }
    var given = name
    return fetch(target) { given = it }.map { OutFile(it, given, mediaType) }
}
private const val A_DAY_MS = 24 * 60 * 60 * 1000L

/** [format] is `pdf`, `docx` or `md`. */
suspend fun ChatFileStore.conversation(api: ChatApi, id: String, title: String, format: String): ApiResult<OutFile> = made(outName(title) + ".$format", typeOf(format)) { to, named ->
    api.client.download(api.path("/conversations/${api.seg(id)}/export?format=$format"), to, ChatFileStore.MAX_FILE, WORK_SECONDS, named)
}
/** Every file one answer made. */
suspend fun ChatFileStore.answerFiles(api: ChatApi, conversation: String, message: String): ApiResult<OutFile> = made("files.zip", "application/zip") { to, named ->
    api.client.download(api.path("/conversations/${api.seg(conversation)}/files.zip?message=${api.seg(message)}"), to, MAX_ARCHIVE, WORK_SECONDS, named)
}
/** [format] is `source`, or for a text also `docx` and `pdf`. */
suspend fun ChatFileStore.document(api: ChatApi, document: ChatDocument, format: String): ApiResult<OutFile> = made(outName(document.title), typeOf(format)) { to, named ->
    api.client.download(api.path("/documents/${api.seg(document.id)}/download?version=${document.version}&format=$format"), to, ChatFileStore.MAX_FILE, WORK_SECONDS, named)
}
/** A file of the chat itself. In a project its name may be a path; outside only its last part counts. */
suspend fun ChatFileStore.original(ref: FileRef): ApiResult<OutFile> = file(ref).map { OutFile(it, outName(ref.name.substringAfterLast('/'), 200), ref.mediaType) }

/** One conversation holds up to 500 MiB. */
private const val MAX_ARCHIVE = 500L * 1024 * 1024

/** A title as a file name: nothing a file system refuses. */
internal fun outName(title: String, limit: Int = 120): String = title.replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001f\\s]+"), " ").trim().take(limit).trim().ifEmpty { "chat" }

internal fun typeOf(format: String): String = when (format) {
    "pdf" -> "application/pdf"
    "docx" -> "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    else -> "text/plain"
}

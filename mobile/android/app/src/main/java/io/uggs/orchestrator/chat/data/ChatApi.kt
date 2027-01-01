package io.uggs.orchestrator.chat.data

import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.model.with
import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.Endpoints
import io.uggs.orchestrator.core.network.ServedPage
import io.uggs.orchestrator.core.network.ServerEvent
import kotlinx.coroutines.flow.Flow
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.io.File
import java.net.URLEncoder

/** Every route of Iris Chat the app calls (`api/src/routes/companion/chat.ts`), one function each. Reads and writes only: state lives in [ChatRepository]. */
class ChatApi(private val api: ApiClient) {
    private val root = Endpoints.CHAT
    internal fun seg(value: String) = URLEncoder.encode(value, "UTF-8").replace("+", "%20")
    private fun q(value: String) = URLEncoder.encode(value, "UTF-8")
    private val nothing = JsonObject(emptyMap())

    suspend fun status(): ApiResult<ChatStatus> = api.get("$root/status")

    suspend fun conversations(archived: Boolean = false, query: String = "", cursor: Int? = null, project: String? = null): ApiResult<ConversationPage> =
        api.get("$root/conversations?archived=${if (archived) 1 else 0}" + (if (query.isBlank()) "" else "&query=${q(query)}") +
            (cursor?.let { "&cursor=$it" } ?: "") + (project?.let { "&project=${seg(it)}" } ?: ""))
    suspend fun create(request: CreateRequest): ApiResult<JsonObject> = api.post("$root/conversations", request)
    suspend fun conversation(id: String): ApiResult<ConversationDetail> = api.get("$root/conversations/${seg(id)}")
    /** [change] holds only the fields to change (`title`, `pinned`, `archived`, `selection`, `project_id`, `temporary`, `fleet_admin`, `memory_off`); a null is sent as null. */
    suspend fun patch(id: String, change: JsonObject): ApiResult<JsonObject> = api.patch("$root/conversations/${seg(id)}", change)
    suspend fun delete(id: String): ApiResult<JsonObject> = api.delete("$root/conversations/${seg(id)}", JsonObject.serializer())
    /** The first message has no parent, and says so: the server wants the field. */
    suspend fun send(id: String, request: SendRequest): ApiResult<Sent> {
        val body = AppJson.encodeToJsonElement(SendRequest.serializer(), request) as JsonObject
        return api.post("$root/conversations/${seg(id)}/messages", if (request.parentId == null) body.with("parent_id", JsonNull as JsonElement) else body, request.clientMessageId)
    }
    suspend fun retry(id: String, message: String, request: RetryRequest): ApiResult<Retried> =
        api.post("$root/conversations/${seg(id)}/messages/${seg(message)}/retry", request, request.clientMessageId)
    suspend fun branch(id: String, message: String): ApiResult<ConversationDetail> =
        api.post("$root/conversations/${seg(id)}/branch", JsonObject(mapOf("message_id" to JsonPrimitive(message))))
    suspend fun seen(id: String): ApiResult<JsonObject> = api.post("$root/conversations/${seg(id)}/seen", nothing)
    suspend fun search(query: String): ApiResult<MessageHits> = api.get("$root/search?query=${q(query)}")

    fun events(run: String, lastEventId: Long?): Flow<ServerEvent> = api.events("$root/runs/${seg(run)}/events", lastEventId)
    suspend fun stop(run: String): ApiResult<JsonObject> = api.post("$root/runs/${seg(run)}/stop", nothing)
    suspend fun decide(action: String, approve: Boolean, confirmText: String? = null): ApiResult<ChatAction> =
        api.post("$root/actions/${seg(action)}/decision", JsonObject(buildMap { put("approve", JsonPrimitive(approve)); confirmText?.let { put("confirm_text", JsonPrimitive(it)) } }))

    suspend fun upload(file: File, name: String, mediaType: String, onSent: (Long) -> Unit): ApiResult<FileRef> =
        api.upload("$root/files?name=${q(name)}", file, mediaType, FileRef.serializer(), onSent)
    suspend fun discard(file: String): ApiResult<JsonObject> = api.delete("$root/files/${seg(file)}", JsonObject.serializer())
    suspend fun file(id: String, to: File, maxBytes: Long): ApiResult<File> = api.download("$root/files/${seg(id)}", to, maxBytes)

    suspend fun settings(): ApiResult<ChatSettings> = api.get("$root/settings")
    suspend fun saveSettings(settings: ChatSettings): ApiResult<JsonObject> = api.put("$root/settings", settings)

    suspend fun projects(): ApiResult<Projects> = api.get("$root/projects")
    suspend fun createProject(name: String): ApiResult<Project> = api.post("$root/projects", text("name", name))
    suspend fun project(id: String): ApiResult<ProjectDetail> = api.get("$root/projects/${seg(id)}")
    /** [change] holds `name`, or `instructions` with the `instructions_version` they were changed on. */
    suspend fun patchProject(id: String, change: JsonObject): ApiResult<Project> = api.patch("$root/projects/${seg(id)}", change)
    suspend fun deleteProject(id: String): ApiResult<JsonObject> = api.delete("$root/projects/${seg(id)}", JsonObject.serializer())
    /** Null when the file became the project's instructions. [replaces] is the file of this name that may go. */
    suspend fun addProjectFile(project: String, file: File, name: String, mediaType: String, replaces: String?): ApiResult<FileRef?> {
        val path = "$root/files?name=${q(name)}&project=${q(project)}" + (replaces?.let { "&replaces=${q(it)}" } ?: "")
        return when (val answer = api.upload(path, file, mediaType, JsonObject.serializer())) {
            is ApiResult.Err -> answer
            // The answer of an upload without a file is `data: null`, which the client hands on as the envelope itself.
            is ApiResult.Ok -> ApiResult.Ok(answer.value.takeIf { it.str("id") != null }?.let { AppJson.decodeFromJsonElement(FileRef.serializer(), it) })
        }
    }
    suspend fun removeProjectFile(project: String, file: String): ApiResult<JsonObject> = api.delete("$root/projects/${seg(project)}/files/${seg(file)}", JsonObject.serializer())

    suspend fun tasks(): ApiResult<Tasks> = api.get("$root/tasks")
    /** Changes the task [id], or creates one without it. */
    suspend fun saveTask(id: String?, task: TaskInput): ApiResult<ChatTask> = if (id == null) api.post("$root/tasks", task) else api.put("$root/tasks/${seg(id)}", task)
    suspend fun deleteTask(id: String): ApiResult<JsonObject> = api.delete("$root/tasks/${seg(id)}", JsonObject.serializer())
    suspend fun runTask(id: String): ApiResult<TaskRun> = api.post("$root/tasks/${seg(id)}/run", nothing)
    suspend fun nextTimes(timing: Timing): ApiResult<NextTimes> = api.post("$root/tasks/preview", timing)

    /** Every change of the memory answers with all of it. */
    suspend fun memories(): ApiResult<Memories> = api.get("$root/memories")
    suspend fun addMemory(text: String): ApiResult<Memories> = api.post("$root/memories", text("text", text))
    suspend fun editMemory(id: String, text: String): ApiResult<Memories> = api.patch("$root/memories/${seg(id)}", text("text", text))
    suspend fun deleteMemory(id: String): ApiResult<Memories> = api.delete("$root/memories/${seg(id)}", Memories.serializer())
    suspend fun recaps(cursor: Int): ApiResult<Recaps> = api.get("$root/recaps?cursor=$cursor")
    suspend fun deleteRecap(conversation: String): ApiResult<JsonObject> = api.delete("$root/recaps/${seg(conversation)}", JsonObject.serializer())
    private fun text(field: String, value: String) = JsonObject(mapOf(field to JsonPrimitive(value)))

    /** Speaking, dictation and reading out (docs/chat.md, "Speaking"). */
    fun voice(listener: WebSocketListener): WebSocket = api.callSocket("$root/voice/session", listener)
    suspend fun prepareVoice(): ApiResult<ChatVoice> = api.post("$root/voice/prepare", nothing)

    /** For the pages that are not part of a conversation: documents, files, projects, tasks, memory. */
    val client: ApiClient get() = api
    fun path(relative: String): String = root + relative
    suspend fun page(relative: String): ApiResult<ServedPage> = api.page(root + relative)
}

package io.uggs.orchestrator.chat.data

import io.uggs.orchestrator.core.model.AppJson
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
    /** [change] holds only the fields to change (`title`, `pinned`, `archived`, `selection`, `project_id`, `temporary`, `fleet_admin`); a null is sent as null. */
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

    /** Speaking, dictation and reading out (docs/chat.md, "Speaking"). */
    fun voice(listener: WebSocketListener): WebSocket = api.callSocket("$root/voice/session", listener)
    suspend fun prepareVoice(): ApiResult<ChatVoice> = api.post("$root/voice/prepare", nothing)

    /** For the pages that are not part of a conversation: documents, files, projects, tasks, memory. */
    val client: ApiClient get() = api
    fun path(relative: String): String = root + relative
    suspend fun page(relative: String): ApiResult<ServedPage> = api.page(root + relative)
}

package io.uggs.orchestrator.chat.data

import androidx.compose.runtime.Immutable
import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.JsonTransformingSerializer

/*
 * Iris Chat as `/companion/v1/chat` speaks it (docs/chat.md, "Shapes"). States and kinds stay strings: a new one from a
 * newer server is shown as what it is not, never a crash.
 */

@Immutable @Serializable
data class Selection(val engine: String, val model: String, val effort: String? = null)

@Immutable @Serializable
data class ChatModel(val id: String, val label: String = id, val efforts: List<String> = emptyList(), @SerialName("default_effort") val defaultEffort: String? = null)

@Immutable @Serializable
data class ChatEngine(
    val engine: String,
    val available: Boolean = false,
    val reason: String? = null,
    val images: Boolean = false,
    val documents: Boolean = false,
    @SerialName("web_search") val webSearch: Boolean = false,
    val models: List<ChatModel> = emptyList(),
)

@Immutable @Serializable
data class ChatLimits(
    @SerialName("text_chars") val textChars: Int = 200_000,
    val files: Int = 10,
    @SerialName("file_bytes") val fileBytes: Long = 30L * 1024 * 1024,
    val accept: List<String> = emptyList(),
)

@Immutable @Serializable
data class ChatVoice(val state: String = "off", val bytes: Long = 0, val done: Long = 0, val error: String? = null, val voices: List<String> = emptyList()) {
    /** Speaking exists here, whether or not its models were downloaded yet. */
    val offered: Boolean get() = state != "off" && state != "unreachable"
    val ready: Boolean get() = state == "ready"
}

@Immutable @Serializable
data class ChatStatus(
    val enabled: Boolean = false,
    val available: Boolean = false,
    val reason: String? = null,
    val engines: List<ChatEngine> = emptyList(),
    val default: Selection? = null,
    val limits: ChatLimits = ChatLimits(),
    val voice: ChatVoice = ChatVoice(),
    /** This user has the switch "Fleet admin". */
    @SerialName("fleet_admin") val fleetAdmin: Boolean = false,
) {
    fun engine(name: String?): ChatEngine? = engines.firstOrNull { it.engine == name }
}

@Immutable @Serializable
data class Conversation(
    val id: String,
    val title: String = "",
    val selection: Selection? = null,
    val pinned: Boolean = false,
    val archived: Boolean = false,
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
    val running: Boolean = false,
    /** Something arrived by itself since the user last looked. */
    val unread: Boolean = false,
    /** Names of agents that still owe an answer. */
    @SerialName("waiting_for") val waitingFor: List<String> = emptyList(),
    @SerialName("project_id") val projectId: String? = null,
    /** A temporary chat is deleted then. */
    @SerialName("temporary_until") val temporaryUntil: String? = null,
    @SerialName("fleet_admin") val fleetAdmin: Boolean = false,
    /** Uses no memory and nothing from other chats, and leaves nothing for them. */
    @SerialName("memory_off") val memoryOff: Boolean = false,
)

@Immutable @Serializable
data class WebHit(val url: String = "", val title: String = "")

@Immutable @Serializable
data class FileRef(
    val id: String,
    val name: String = "",
    @SerialName("media_type") val mediaType: String = "application/octet-stream",
    @SerialName("size_bytes") val sizeBytes: Long = 0,
    /** `image`, `pdf`, `text`, `table`, `office`, `archive` or `other`. */
    val kind: String = "other",
)

@Immutable @Serializable
data class DocumentRef(
    val id: String,
    val title: String = "",
    /** `markdown`, `code`, `html`, `svg`, `react` or `mermaid`. */
    val kind: String = "markdown",
    val language: String? = null,
    val version: Int = 1,
)

@Immutable @Serializable
data class DocumentVersion(val version: Int, val by: String = "assistant", @SerialName("created_at") val createdAt: String = "")

@Immutable @Serializable
data class ChatDocument(
    val id: String,
    val title: String = "",
    val kind: String = "markdown",
    val language: String? = null,
    val version: Int = 1,
    val content: String = "",
    /** False when a page, a search or an agent had a say: a preview then starts only after a tap. */
    val trusted: Boolean = false,
    val versions: List<DocumentVersion> = emptyList(),
)

@Immutable @Serializable
data class ActionRow(val label: String = "", val value: String = "")

/** Something the chat wants to do with the user's authority; it waits for a tap. */
@Immutable @Serializable
data class ChatAction(
    val id: String,
    val kind: String = "",
    val title: String = "",
    val detail: List<ActionRow> = emptyList(),
    /** Exactly what is sent or saved. */
    val text: String = "",
    val confirm: String = "",
    /** Only `admin_change`: before and after, the risk and the name to type (docs/chatty.md). */
    val change: ChangePreview? = null,
    /** `pending`, `running`, `done`, `failed`, `declined` or `expired`. */
    val state: String = "pending",
    val result: String? = null,
)

@Immutable @Serializable
data class ChangeField(val field: String = "", val label: String = "", val before: String = "", val after: String = "")

@Immutable @Serializable
data class ChangeTarget(val label: String = "", val name: String = "")

/** What an `admin_change` card shows: every word is the server's. */
@Immutable @Serializable
data class ChangePreview(
    val title: String = "",
    val target: ChangeTarget? = null,
    val changes: List<ChangeField> = emptyList(),
    val consequences: List<String> = emptyList(),
    /** `confirm` or `danger`. */
    val risk: String = "confirm",
    @SerialName("confirm_label") val confirmLabel: String = "",
    /** The exact text to type for a dangerous change. */
    @SerialName("confirm_text") val confirmText: String? = null,
)

@Immutable @Serializable
data class ResearchQuestion(val question: String = "", val state: String = "waiting", val pages: Int = 0, val findings: Int = 0)

/** A piece of a message, in the order it came. */
@Immutable @Serializable
sealed interface Part {
    @Immutable @Serializable @SerialName("text") data class Text(val text: String = "") : Part
    @Immutable @Serializable @SerialName("thinking") data class Thinking(val text: String = "") : Part
    @Immutable @Serializable @SerialName("search") data class Search(val id: String = "", val query: String = "", val results: List<WebHit> = emptyList()) : Part
    @Immutable @Serializable @SerialName("tool") data class Tool(val id: String = "", val name: String = "", val label: String = "", val state: String = "ok") : Part
    @Immutable @Serializable @SerialName("action") data class Action(val action: ChatAction) : Part
    @Immutable @Serializable @SerialName("code") data class Code(val id: String = "", val language: String = "", val code: String = "", val output: String? = null, val state: String = "ok") : Part
    @Immutable @Serializable @SerialName("file") data class File(val file: FileRef) : Part
    @Immutable @Serializable @SerialName("document") data class Document(val document: DocumentRef) : Part
    @Immutable @Serializable @SerialName("research") data class Research(
        val id: String = "", val title: String = "", val state: String = "planning", val sources: Int = 0, val questions: List<ResearchQuestion> = emptyList(),
    ) : Part
    /** A kind this app does not know; it keeps its place, because the live answer counts parts. */
    @Immutable @Serializable @SerialName("unknown") data object Unknown : Part
}

private val KNOWN_PARTS = setOf("text", "thinking", "search", "tool", "action", "code", "file", "document", "research")
private val UNKNOWN_PART = JsonObject(mapOf("type" to JsonPrimitive("unknown")))
private fun known(part: JsonElement): JsonElement =
    if (((part as? JsonObject)?.get("type") as? JsonPrimitive)?.content in KNOWN_PARTS) part else UNKNOWN_PART

object PartSerializer : JsonTransformingSerializer<Part>(Part.serializer()) {
    override fun transformDeserialize(element: JsonElement): JsonElement = known(element)
}
object PartListSerializer : JsonTransformingSerializer<List<Part>>(ListSerializer(Part.serializer()) as KSerializer<List<Part>>) {
    override fun transformDeserialize(element: JsonElement): JsonElement = (element as? JsonArray)?.let { JsonArray(it.map(::known)) } ?: JsonArray(emptyList())
}

@Immutable @Serializable
data class AgentRef(val address: String = "", val name: String = "", val engine: String = "", val kind: String = "message", val status: String? = null)

@Immutable @Serializable
data class MessageError(val code: String = "", val message: String = "")

@Immutable @Serializable
data class Usage(
    @SerialName("input_tokens") val input: Long? = null,
    @SerialName("output_tokens") val output: Long? = null,
    @SerialName("cache_read_tokens") val cacheRead: Long? = null,
    @SerialName("cache_write_tokens") val cacheWrite: Long? = null,
)

@Immutable @Serializable
data class Message(
    val id: String,
    @SerialName("parent_id") val parentId: String? = null,
    /** `user`, `assistant` or `agent`. */
    val role: String = "assistant",
    @SerialName("created_at") val createdAt: String = "",
    /** `complete`, `running`, `stopped`, `failed` or `interrupted`. */
    val status: String = "complete",
    @Serializable(PartListSerializer::class) val parts: List<Part> = emptyList(),
    val files: List<FileRef> = emptyList(),
    val selection: Selection? = null,
    val usage: Usage? = null,
    val error: MessageError? = null,
    /** All alternatives at this place, this one included, oldest first. */
    val siblings: List<String> = emptyList(),
    val from: AgentRef? = null,
) {
    val text: String get() = parts.filterIsInstance<Part.Text>().joinToString("\n\n") { it.text }
    val running: Boolean get() = status == "running"
}

@Immutable @Serializable
data class Run(val id: String, @SerialName("message_id") val messageId: String, @SerialName("started_at") val startedAt: String = "")

@Immutable @Serializable
data class ConversationDetail(val conversation: Conversation, val messages: List<Message> = emptyList(), val run: Run? = null, val documents: List<DocumentRef> = emptyList())

@Serializable
data class ConversationPage(val conversations: List<Conversation> = emptyList(), @SerialName("next_cursor") val nextCursor: Int? = null)

@Immutable @Serializable
data class MessageHit(
    @SerialName("conversation_id") val conversationId: String,
    @SerialName("message_id") val messageId: String,
    val title: String = "",
    val role: String = "",
    val excerpt: String = "",
    @SerialName("created_at") val createdAt: String = "",
)

@Serializable
data class MessageHits(val results: List<MessageHit> = emptyList(), val complete: Boolean = true)

@Serializable
data class Sent(val message: Message, val answer: Message, val run: Run)

@Serializable
data class Retried(val answer: Message, val run: Run)

/** What a message or an answer is made as. */
object Mode {
    const val CHAT = "chat"
    const val RESEARCH = "research"
}

@Immutable @Serializable
data class ChatSettings(
    val instructions: String = "",
    @SerialName("memory_enabled") val memoryEnabled: Boolean = true,
    /** Later chats know what was told in earlier ones. Null on a server from before this; then it is not sent either. */
    @SerialName("recaps_enabled") val recapsEnabled: Boolean? = null,
    val selection: Selection? = null,
    @SerialName("time_zone") val timeZone: String? = null,
)

/** The fleet project a project is shared through; [state] is `connected`, `archived`, `missing` or `off`. */
@Immutable @Serializable
data class FleetLink(val slug: String? = null, val title: String? = null, val state: String = "connected")

@Immutable @Serializable
data class Project(
    val id: String,
    val name: String = "",
    val conversations: Int = 0,
    val files: Int = 0,
    @SerialName("updated_at") val updatedAt: String = "",
    val fleet: FleetLink? = null,
    val writable: Boolean = true,
    /** Only when one project is read. */
    val instructions: String = "",
    @SerialName("instructions_version") val instructionsVersion: String = "",
)

@Serializable
data class Projects(val projects: List<Project> = emptyList())

@Immutable @Serializable
data class ProjectFile(
    val id: String,
    val name: String = "",
    @SerialName("media_type") val mediaType: String = "application/octet-stream",
    @SerialName("size_bytes") val sizeBytes: Long = 0,
    val kind: String = "other",
    @SerialName("updated_at") val updatedAt: String = "",
    /** Where the agent works that wrote it last. */
    val host: String? = null,
) {
    val ref: FileRef get() = FileRef(id, name, mediaType, sizeBytes, kind)
}

/** What later chats know of one: the heart of it, and the points worth keeping. */
@Immutable @Serializable
data class ChatRecap(
    @SerialName("conversation_id") val conversationId: String,
    val title: String = "",
    val gist: String = "",
    val points: List<String> = emptyList(),
    @SerialName("updated_at") val updatedAt: String = "",
)

@Serializable
data class Recaps(val recaps: List<ChatRecap> = emptyList(), @SerialName("next_cursor") val nextCursor: Int? = null)

/** One thing the chat remembers. */
@Immutable @Serializable
data class ChatMemory(val id: String, val text: String = "")

@Serializable
data class Memories(val memories: List<ChatMemory> = emptyList())

@Immutable @Serializable
data class ProjectDetail(val project: Project, val files: List<ProjectFile> = emptyList(), val memories: List<ChatMemory> = emptyList())

// ---- Requests ----

@Serializable
data class CreateRequest(
    val id: String,
    val selection: Selection? = null,
    @SerialName("project_id") val projectId: String? = null,
    val temporary: Boolean? = null,
    @SerialName("fleet_admin") val fleetAdmin: Boolean? = null,
    @SerialName("memory_off") val memoryOff: Boolean? = null,
)

@Serializable
data class SendRequest(
    @SerialName("client_message_id") val clientMessageId: String,
    @SerialName("parent_id") val parentId: String?,
    val text: String,
    val files: List<String>,
    val selection: Selection,
    @SerialName("web_search") val webSearch: Boolean,
    val mode: String,
)

@Serializable
data class RetryRequest(
    @SerialName("client_message_id") val clientMessageId: String,
    val selection: Selection,
    @SerialName("web_search") val webSearch: Boolean,
    val mode: String,
)

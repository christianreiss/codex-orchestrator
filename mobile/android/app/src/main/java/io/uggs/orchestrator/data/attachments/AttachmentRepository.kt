package io.uggs.orchestrator.data.attachments

import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.Endpoints
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.File
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.util.Base64
import java.util.UUID

/** `GET /agent-chat/limits`; the defaults are the server's built-in limits, used when an older server lacks the route. */
@Serializable
data class ChatLimits(
    @SerialName("max_file_bytes") val maxFileBytes: Long = 100L * 1024 * 1024,
    @SerialName("max_total_bytes") val maxTotalBytes: Long = 250L * 1024 * 1024,
    @SerialName("max_attachments") val maxAttachments: Int = 10,
    @SerialName("max_chunk_bytes") val maxChunkBytes: Int = 4 * 1024 * 1024,
    @SerialName("max_media_seconds") val maxMediaSeconds: Int = 900,
)

/** One attachment as the server describes it (create, chunks, seal and info all answer with it). */
@Serializable
data class AttachmentInfo(
    val id: String,
    val name: String? = null,
    @SerialName("mime_type") val mimeType: String? = null,
    @SerialName("size_bytes") val sizeBytes: Long = 0,
    @SerialName("uploaded_bytes") val uploadedBytes: Long = 0,
    val sha256: String? = null,
    /** `uploading`, `ready`, `linked` (sent), `retired`. */
    val status: String? = null,
    /** Media transcription progress, as the worker publishes it. */
    val processing: JsonObject? = null,
) {
    val sealed: Boolean get() = status == "ready" || status == "linked"
}

enum class UploadState { Uploading, Ready, Failed }

/** A local file being attached to a conversation's next message. */
data class Upload(
    val id: String,
    val conversation: String,
    val file: File,
    val name: String,
    val mime: String,
    val state: UploadState = UploadState.Uploading,
    val uploadedBytes: Long = 0,
    val error: AppError? = null,
) {
    val size: Long get() = file.length()
    val progress: Float get() = if (size == 0L) 0f else (uploadedBytes.toFloat() / size).coerceIn(0f, 1f)
}

/** Why [AttachmentRepository.add] refused a file. */
enum class AttachRefusal { Empty, TooLarge, TooMany, TotalTooLarge }

/**
 * Resumable chat attachment uploads per conversation key (an agent session id or `room:<id>`) and verified
 * downloads (0.x `ChatUploads`). An upload is created with its SHA-256, sent in base64 chunks of at most
 * [ChatLimits.maxChunkBytes], and sealed; the server checks the digest at seal. A retry asks the server how
 * far the upload got and continues from there. Downloads are checked against the server's SHA-256.
 *
 * The local file belongs to the repository once added: [remove], [clear] and [clearWhere] delete it; [drop]
 * (after the message carrying the ids was accepted) hands it back to the caller.
 */
class AttachmentRepository(
    private val api: ApiClient,
    private val scope: CoroutineScope,
    /** This pairing's download cache (`cacheDir/chat-downloads/<owner>`), deleted by [clear]. */
    private val downloads: File,
) {
    private val state = MutableStateFlow<Map<String, List<Upload>>>(emptyMap())
    val uploads: StateFlow<Map<String, List<Upload>>> = state.asStateFlow()
    private val jobs = mutableMapOf<String, Job>()
    @Volatile private var cachedLimits: ChatLimits? = null

    /** The server's limits, read once per session; the built-in defaults when the route is missing or fails. */
    suspend fun limits(): ChatLimits = cachedLimits ?: when (val answer = api.get(Endpoints.CHAT_LIMITS, ChatLimits.serializer())) {
        is ApiResult.Ok -> answer.value.also { cachedLimits = it }
        is ApiResult.Err -> ChatLimits()
    }

    fun uploads(conversation: String): List<Upload> = state.value[conversation].orEmpty()

    /** The ids a send may carry: every upload of [conversation] is sealed. Null while any is still uploading or failed. */
    fun readyIds(conversation: String): List<String>? = uploads(conversation).takeIf { list -> list.all { it.state == UploadState.Ready } }?.map { it.id }

    /** Adds [file] and starts its upload, or refuses it against the limits (the file is then deleted). */
    suspend fun add(conversation: String, file: File, name: String, mime: String): AttachRefusal? {
        val limits = limits()
        val current = uploads(conversation)
        val refusal = when {
            file.length() <= 0 -> AttachRefusal.Empty
            file.length() > limits.maxFileBytes -> AttachRefusal.TooLarge
            current.size >= limits.maxAttachments -> AttachRefusal.TooMany
            current.sumOf { it.size } + file.length() > limits.maxTotalBytes -> AttachRefusal.TotalTooLarge
            else -> null
        }
        if (refusal != null) { file.delete(); return refusal }
        val upload = Upload(UUID.randomUUID().toString(), conversation, file, name.trim().take(255).ifEmpty { "file" }, mime)
        state.update { it + (conversation to (it[conversation].orEmpty() + upload)) }
        start(upload)
        return null
    }

    /** Retries a failed upload from where the server says it got to. */
    fun retry(conversation: String, id: String) {
        uploads(conversation).firstOrNull { it.id == id && it.state == UploadState.Failed }?.let { start(it) }
    }

    /** The user removed an attachment: the upload stops, the server copy is discarded (best effort), the local file goes. */
    fun remove(conversation: String, id: String) {
        synchronized(jobs) { jobs.remove(id) }?.cancel()
        val upload = uploads(conversation).firstOrNull { it.id == id } ?: return
        state.update { it + (conversation to it[conversation].orEmpty().filter { u -> u.id != id }) }
        scope.launch {
            api.delete(Endpoints.attachment(conversation, id), JsonObject.serializer())
            upload.file.delete()
        }
    }

    /** The message carrying [ids] was accepted: forget them; the caller owns their local files now. */
    fun drop(conversation: String, ids: Collection<String>) {
        state.update { it + (conversation to it[conversation].orEmpty().filter { u -> u.id !in ids }) }
    }

    suspend fun info(conversation: String, id: String): ApiResult<AttachmentInfo> =
        api.get(Endpoints.attachment(conversation, id), AttachmentInfo.serializer())

    /** Downloads into the session cache once and verifies the SHA-256; a mismatch deletes the file. */
    suspend fun download(conversation: String, id: String): ApiResult<File> {
        val target = File(downloads, id.filter { it.isLetterOrDigit() || it == '-' })
        if (target.exists()) return ApiResult.Ok(target)
        val info = when (val answer = info(conversation, id)) { is ApiResult.Err -> return answer; is ApiResult.Ok -> answer.value }
        withContext(Dispatchers.IO) { downloads.mkdirs() }
        val file = when (val answer = api.download(Endpoints.attachmentContent(conversation, id), target, limits().maxFileBytes)) {
            is ApiResult.Err -> return answer
            is ApiResult.Ok -> answer.value
        }
        if (info.sha256 != null && sha256(file) != info.sha256) {
            file.delete()
            return ApiResult.Err(AppError.Local(IllegalStateException("attachment checksum mismatch")))
        }
        return ApiResult.Ok(file)
    }

    /** Capability loss or a closed conversation: drops the matching conversations' uploads and their files. */
    fun clearWhere(match: (String) -> Boolean) {
        val gone = state.value.filterKeys(match)
        gone.values.flatten().forEach { upload -> synchronized(jobs) { jobs.remove(upload.id) }?.cancel(); upload.file.delete() }
        state.update { it - gone.keys }
    }

    /** Sign-out: stops every upload and deletes the local copies and the download cache. */
    fun clear() {
        clearWhere { true }
        downloads.deleteRecursively()
    }

    private fun start(upload: Upload) {
        synchronized(jobs) {
            if (jobs[upload.id]?.isActive == true) return
            jobs[upload.id] = scope.launch { run(upload) }
        }
    }

    private suspend fun run(upload: Upload) {
        update(upload.id) { it.copy(state = UploadState.Uploading, error = null) }
        val error = try { upload(upload) } catch (e: CancellationException) { throw e } catch (e: Exception) { AppError.Local(e) }
        update(upload.id) { if (error == null) it.copy(state = UploadState.Ready, uploadedBytes = it.size) else it.copy(state = UploadState.Failed, error = error) }
    }

    /** Null on success, else the failure. */
    private suspend fun upload(upload: Upload): AppError? {
        val conversation = upload.conversation
        val size = upload.size
        // Resume: an upload created before (a retry, or a lost answer) continues where the server got to.
        var info = when (val existing = info(conversation, upload.id)) {
            is ApiResult.Ok -> existing.value
            is ApiResult.Err -> if (existing.error is AppError.NotFound) null else return existing.error
        }
        if (info == null) {
            val body = buildJsonObject {
                put("id", upload.id); put("name", upload.name); put("mime_type", upload.mime); put("size_bytes", size); put("sha256", sha256(upload.file))
            }
            info = when (val created = api.postRaw(Endpoints.attachments(conversation), AppJson.encodeToString(JsonObject.serializer(), body), AttachmentInfo.serializer(), upload.id)) {
                is ApiResult.Ok -> created.value
                is ApiResult.Err -> return created.error
            }
        }
        if (info.sealed) return null
        val chunk = limits().maxChunkBytes.coerceIn(64 * 1024, 4 * 1024 * 1024)
        var offset = info.uploadedBytes
        while (offset < size) {
            val bytes = withContext(Dispatchers.IO) {
                RandomAccessFile(upload.file, "r").use { input -> input.seek(offset); ByteArray(minOf(chunk.toLong(), size - offset).toInt()).also { input.readFully(it) } }
            }
            val body = buildJsonObject { put("offset", offset); put("content_b64", Base64.getEncoder().encodeToString(bytes)) }
            val next = when (val answer = api.postRaw(Endpoints.attachmentChunks(conversation, upload.id), AppJson.encodeToString(JsonObject.serializer(), body), AttachmentInfo.serializer(), null)) {
                is ApiResult.Ok -> answer.value.uploadedBytes
                is ApiResult.Err -> return answer.error
            }
            if (next <= offset) return AppError.Local(IllegalStateException("upload did not advance"))
            offset = next
            update(upload.id) { it.copy(uploadedBytes = offset) }
        }
        return when (val sealed = api.postRaw(Endpoints.attachmentSeal(conversation, upload.id), "{}", AttachmentInfo.serializer(), null)) {
            is ApiResult.Ok -> null
            is ApiResult.Err -> sealed.error
        }
    }

    private fun update(id: String, change: (Upload) -> Upload) = state.update { map ->
        map.mapValues { (_, list) -> list.map { if (it.id == id) change(it) else it } }
    }

    companion object {
        suspend fun sha256(file: File): String = withContext(Dispatchers.IO) {
            val hash = MessageDigest.getInstance("SHA-256")
            file.inputStream().use { input ->
                val buffer = ByteArray(64 * 1024)
                while (true) { val count = input.read(buffer); if (count < 0) break; hash.update(buffer, 0, count) }
            }
            hash.digest().joinToString("") { "%02x".format(it) }
        }
    }
}

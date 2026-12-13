package io.uggs.orchestrator.data.dictation

import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.bool
import io.uggs.orchestrator.core.model.obj
import io.uggs.orchestrator.core.model.present
import io.uggs.orchestrator.core.model.str
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import io.uggs.orchestrator.core.network.UserCaTrust
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.File
import java.io.IOException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.UUID
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException

/**
 * Where dictation goes. The paired server names its speech-to-text service in `/me.dictation_url`;
 * without one there is no dictation and the microphone is hidden. [userCaTrusted] mirrors the pairing's
 * confirmed trust in certificates installed on the phone.
 */
class DictationEndpoint(url: String? = null, userCaTrusted: Boolean = false) {
    @Volatile var url: String? = url?.trim()?.trimEnd('/')?.takeIf { it.isNotEmpty() }; private set
    @Volatile var userCaTrusted: Boolean = userCaTrusted; private set
    @Volatile private var cached: Pair<OkHttpClient, OkHttpClient>? = null

    fun set(url: String?, userCaTrusted: Boolean) { this.url = secureUrl(url); this.userCaTrusted = userCaTrusted }

    /** [base], or [base] that also trusts the user's own CAs when the pairing confirmed it. */
    fun client(base: OkHttpClient): OkHttpClient {
        if (!userCaTrusted) return base
        cached?.let { if (it.first === base) return it.second }
        return UserCaTrust.clientWithUserCas(base).also { cached = base to it }
    }

    companion object {
        /** The address a server names, or null: only a plain `https://` address is used, never a plain-text one. */
        fun secureUrl(value: String?): String? = value?.trim()?.trimEnd('/')?.takeIf { it.startsWith("https://") && it.length > "https://".length }
    }
}

object DictationConfig {
    /** Longest dictation; the service needs roughly 0.6 × the audio length. */
    const val MAX_MS = 300_000
}

class DictationException(val reason: Reason, message: String) : IOException(message) {
    enum class Reason { Unreachable, Busy, NoSpeech, Failed }
}

/** Appends dictated [text] to a draft, separated by one space. */
fun appendDictation(draft: String, text: String): String {
    val spoken = text.trim()
    if (spoken.isEmpty()) return draft
    return if (draft.isBlank()) spoken else draft.trimEnd() + " " + spoken
}

/** True for a failure that means "this network cannot reach the service" (connect phase, DNS, TLS). */
internal fun isUnreachable(e: IOException): Boolean = e is UnknownHostException || e is ConnectException || e is NoRouteToHostException ||
    e is SSLException || (e is SocketTimeoutException && e.message.orEmpty().contains("connect", ignoreCase = true))

/**
 * Uploads a recording, starts a transcription job and waits for its text (carried from 0.x
 * `DictationClient`). The submit waits only briefly and the job is then polled, so a cancel takes effect
 * within one poll; cancelling the coroutine also cancels the job on the server. [key] is the job's
 * idempotency key: a retry of the same clip passes the same key.
 */
class DictationClient(
    private val endpoint: DictationEndpoint,
    private val baseHttp: OkHttpClient = defaultClient,
    private val submitWaitSeconds: Int = 2,
    private val pollMs: Long = 1_500,
    private val deadlineMs: Long = 240_000,
) {
    /** A client for a fixed [server] address (tests, tools). */
    constructor(
        server: String,
        http: OkHttpClient = defaultClient,
        submitWaitSeconds: Int = 2,
        pollMs: Long = 1_500,
        deadlineMs: Long = 240_000,
    ) : this(DictationEndpoint(server), http, submitWaitSeconds, pollMs, deadlineMs)

    companion object {
        val defaultClient: OkHttpClient by lazy {
            OkHttpClient.Builder().connectTimeout(6, TimeUnit.SECONDS).readTimeout(60, TimeUnit.SECONDS).writeTimeout(60, TimeUnit.SECONDS)
                .followRedirects(false).followSslRedirects(false).build()
        }
        private val JSON = "application/json".toMediaType()
    }

    private var rpcId = 0
    private val server: String get() = endpoint.url ?: throw DictationException(DictationException.Reason.Failed, "Dictation is not set up on this server")

    suspend fun transcribe(file: File, mime: String, key: String = UUID.randomUUID().toString()): String = withContext(Dispatchers.IO) {
        val uploadId = upload(file, mime)
        var job = tool("transcribe_submit", buildJsonObject {
            put("upload_id", uploadId); put("idempotency_key", key); put("wait_seconds", submitWaitSeconds); put("filename", file.name)
        })
        val jobId = job.str("job_id").orEmpty()
        try {
            val deadline = System.nanoTime() + deadlineMs * 1_000_000
            while (job.str("status") in setOf("queued", "processing")) {
                if (System.nanoTime() > deadline) throw DictationException(DictationException.Reason.Failed, "Transcription timed out")
                delay(pollMs)
                job = tool("transcribe_status", buildJsonObject { put("job_id", jobId) })
            }
            when (job.str("status")) {
                "done" -> Unit
                "failed" -> throw failure(job.str("error_code").orEmpty(), job.str("error").orEmpty())
                else -> throw DictationException(DictationException.Reason.Failed, "Transcription ended as ${job.str("status")}")
            }
            val text = if (job.present("text")) job.str("text").orEmpty()
                else tool("transcribe_result", buildJsonObject { put("job_id", jobId); put("include_segments", false) }).str("text").orEmpty()
            text.trim().ifEmpty { throw DictationException(DictationException.Reason.NoSpeech, "No speech recognized") }
        } catch (e: CancellationException) {
            if (jobId.isNotEmpty()) withContext(NonCancellable) { runCatching { tool("transcribe_cancel", buildJsonObject { put("job_id", jobId) }) } }
            throw e
        }
    }

    private fun upload(file: File, mime: String): String {
        val body = MultipartBody.Builder().setType(MultipartBody.FORM)
            .addFormDataPart("file", file.name, file.asRequestBody(mime.toMediaType())).build()
        val response = execute(Request.Builder().url("$server/upload").header("Accept", "application/json").post(body).build())
        return response.str("upload_id")?.takeIf { it.isNotEmpty() } ?: throw DictationException(DictationException.Reason.Failed, "Upload returned no id")
    }

    private fun tool(name: String, arguments: JsonObject): JsonObject {
        val call = buildJsonObject {
            put("jsonrpc", "2.0"); put("id", ++rpcId); put("method", "tools/call")
            put("params", buildJsonObject { put("name", name); put("arguments", arguments) })
        }
        val request = Request.Builder().url("$server/mcp").header("Accept", "application/json, text/event-stream")
            .post(call.toString().toRequestBody(JSON)).build()
        val response = execute(request)
        response.obj("error")?.let { throw DictationException(DictationException.Reason.Failed, it.str("message") ?: "Request failed") }
        val result = response.obj("result") ?: throw DictationException(DictationException.Reason.Failed, "Invalid response")
        val content = result.obj("structuredContent") ?: JsonObject(emptyMap())
        if (result.bool("isError") == true) throw failure(content.str("error_code").orEmpty(), content.str("error").orEmpty())
        return content
    }

    /** Runs one request; network and TLS failures mean the service is out of reach from this network. */
    private fun execute(request: Request): JsonObject {
        val (code, type, text) = try {
            endpoint.client(baseHttp).newCall(request).execute().use { Triple(it.code, it.header("Content-Type").orEmpty(), it.body?.string().orEmpty()) }
        } catch (e: IOException) {
            if (isUnreachable(e)) throw DictationException(DictationException.Reason.Unreachable, e.message ?: "Not reachable")
            throw DictationException(DictationException.Reason.Failed, e.message ?: "Request failed")
        }
        val body = if (type.startsWith("text/event-stream")) text.lineSequence().lastOrNull { it.startsWith("data:") }?.removePrefix("data:")?.trim().orEmpty() else text
        val parsed = runCatching { AppJson.parseToJsonElement(body) as? JsonObject }.getOrNull()
        if (code in 200..299 && parsed != null) return parsed
        // Caddy answers 403 "Private endpoint" to any address outside the internal network.
        if (code == 403) throw DictationException(DictationException.Reason.Unreachable, "Only reachable from the internal network")
        if (parsed?.present("error_code") == true) throw failure(parsed.str("error_code").orEmpty(), parsed.str("error").orEmpty())
        if (code == 503) throw DictationException(DictationException.Reason.Busy, "Service not ready")
        throw DictationException(DictationException.Reason.Failed, "Request failed ($code)")
    }

    private fun failure(code: String, message: String): DictationException = DictationException(when (code) {
        "queue_full" -> DictationException.Reason.Busy
        "invalid_audio" -> DictationException.Reason.NoSpeech
        else -> DictationException.Reason.Failed
    }, message.ifEmpty { code.ifEmpty { "Transcription failed" } })
}

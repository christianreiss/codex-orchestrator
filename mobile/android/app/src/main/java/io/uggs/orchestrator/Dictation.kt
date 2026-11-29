package io.uggs.orchestrator

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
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
 * The internal speech-to-text service (VoiceTrans on cnt.eulie.de). It has no login and
 * answers only inside the internal network, so dictation works on the home network or VPN.
 * Its address is fixed because the network security config trusts the private CA per domain.
 */
internal const val DICTATION_SERVER = "https://mcp-voice.eulie.de"

/** Longest dictation; the service needs roughly 0.6 × the audio length, so longer clips would keep the user waiting. */
internal const val DICTATION_MAX_MS = 300_000

internal class DictationException(val reason: Reason, message: String) : IOException(message) {
    enum class Reason { Unreachable, Busy, NoSpeech, Failed }
}

/** Appends dictated [text] to a draft, separated by one space. */
internal fun appendDictation(draft: String, text: String): String {
    val spoken = text.trim()
    if (spoken.isEmpty()) return draft
    return if (draft.isBlank()) spoken else draft.trimEnd() + " " + spoken
}

/**
 * Uploads a recording, starts a transcription job and waits for its text. The submit waits only
 * briefly and the job is then polled, so a cancel takes effect within one poll; cancelling the
 * coroutine also cancels the job on the server.
 */
internal class DictationClient(
    private val server: String = DICTATION_SERVER,
    private val http: OkHttpClient = defaultClient,
    private val submitWaitSeconds: Int = 2,
    private val pollMs: Long = 1_500,
    private val deadlineMs: Long = 240_000,
) {
    companion object {
        internal val defaultClient: OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(6, TimeUnit.SECONDS).readTimeout(60, TimeUnit.SECONDS).writeTimeout(60, TimeUnit.SECONDS)
            .followRedirects(false).followSslRedirects(false).build()
        private val json = "application/json".toMediaType()
    }

    private var rpcId = 0

    suspend fun transcribe(file: File, mime: String, key: String = UUID.randomUUID().toString()): String = withContext(Dispatchers.IO) {
        val uploadId = upload(file, mime)
        var job = tool("transcribe_submit", JSONObject().put("upload_id", uploadId).put("idempotency_key", key)
            .put("wait_seconds", submitWaitSeconds).put("filename", file.name))
        val jobId = job.optString("job_id")
        try {
            val deadline = System.nanoTime() + deadlineMs * 1_000_000
            while (job.optString("status") in setOf("queued", "processing")) {
                if (System.nanoTime() > deadline) throw DictationException(DictationException.Reason.Failed, "Transcription timed out")
                delay(pollMs)
                job = tool("transcribe_status", JSONObject().put("job_id", jobId))
            }
            when (job.optString("status")) {
                "done" -> Unit
                "failed" -> throw failure(job.optString("error_code"), job.optString("error"))
                else -> throw DictationException(DictationException.Reason.Failed, "Transcription ended as ${job.optString("status")}")
            }
            val text = if (job.has("text")) job.optString("text")
                else tool("transcribe_result", JSONObject().put("job_id", jobId).put("include_segments", false)).optString("text")
            text.trim().ifEmpty { throw DictationException(DictationException.Reason.NoSpeech, "No speech recognized") }
        } catch (e: CancellationException) {
            if (jobId.isNotEmpty()) withContext(NonCancellable) { runCatching { tool("transcribe_cancel", JSONObject().put("job_id", jobId)) } }
            throw e
        }
    }

    private fun upload(file: File, mime: String): String {
        val body = MultipartBody.Builder().setType(MultipartBody.FORM)
            .addFormDataPart("file", file.name, file.asRequestBody(mime.toMediaType())).build()
        val response = execute(Request.Builder().url("$server/upload").header("Accept", "application/json").post(body).build())
        return response.optString("upload_id").ifEmpty { throw DictationException(DictationException.Reason.Failed, "Upload returned no id") }
    }

    private fun tool(name: String, arguments: JSONObject): JSONObject {
        val call = JSONObject().put("jsonrpc", "2.0").put("id", ++rpcId).put("method", "tools/call")
            .put("params", JSONObject().put("name", name).put("arguments", arguments))
        val request = Request.Builder().url("$server/mcp").header("Accept", "application/json, text/event-stream")
            .post(call.toString().toRequestBody(json)).build()
        val response = execute(request)
        response.optJSONObject("error")?.let { throw DictationException(DictationException.Reason.Failed, it.optString("message", "Request failed")) }
        val result = response.optJSONObject("result") ?: throw DictationException(DictationException.Reason.Failed, "Invalid response")
        val content = result.optJSONObject("structuredContent") ?: JSONObject()
        if (result.optBoolean("isError")) throw failure(content.optString("error_code"), content.optString("error"))
        return content
    }

    /** Runs one request; network and TLS failures mean the service is out of reach from this network. */
    private fun execute(request: Request): JSONObject {
        val (code, type, text) = try {
            http.newCall(request).execute().use { Triple(it.code, it.header("Content-Type").orEmpty(), it.body?.string().orEmpty()) }
        } catch (e: IOException) {
            if (e is UnknownHostException || e is ConnectException || e is NoRouteToHostException || e is SSLException ||
                (e is SocketTimeoutException && e.message.orEmpty().contains("connect", ignoreCase = true)))
                throw DictationException(DictationException.Reason.Unreachable, e.message ?: "Not reachable")
            throw DictationException(DictationException.Reason.Failed, e.message ?: "Request failed")
        }
        val body = if (type.startsWith("text/event-stream")) text.lineSequence().lastOrNull { it.startsWith("data:") }?.removePrefix("data:")?.trim().orEmpty() else text
        val parsed = runCatching { JSONObject(body) }.getOrNull()
        if (code in 200..299 && parsed != null) return parsed
        // Caddy answers 403 "Private endpoint" to any address outside the internal network.
        if (code == 403) throw DictationException(DictationException.Reason.Unreachable, "Only reachable from the internal network")
        if (parsed?.has("error_code") == true) throw failure(parsed.optString("error_code"), parsed.optString("error"))
        if (code == 503) throw DictationException(DictationException.Reason.Busy, "Service not ready")
        throw DictationException(DictationException.Reason.Failed, "Request failed ($code)")
    }

    private fun failure(code: String, message: String): DictationException = DictationException(when (code) {
        "queue_full" -> DictationException.Reason.Busy
        "invalid_audio" -> DictationException.Reason.NoSpeech
        else -> DictationException.Reason.Failed
    }, message.ifEmpty { code.ifEmpty { "Transcription failed" } })
}

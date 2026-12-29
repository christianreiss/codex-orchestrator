package io.uggs.orchestrator.core.network

import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.str
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.DeserializationStrategy
import kotlinx.serialization.SerializationStrategy
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.serializer
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.BufferedSink
import okio.source
import java.io.File
import java.io.IOException
import java.io.InterruptedIOException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.UUID
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** A repository-facing result: the decoded value, or the mapped [AppError]. */
sealed interface ApiResult<out T> {
    data class Ok<T>(val value: T) : ApiResult<T>
    data class Err(val error: AppError) : ApiResult<Nothing>
}

fun <T> ApiResult<T>.getOrNull(): T? = (this as? ApiResult.Ok)?.value
fun <T> ApiResult<T>.errorOrNull(): AppError? = (this as? ApiResult.Err)?.error
fun <T> ApiResult<T>.getOrThrow(): T = when (this) { is ApiResult.Ok -> value; is ApiResult.Err -> throw AppException(error) }
inline fun <T, R> ApiResult<T>.map(transform: (T) -> R): ApiResult<R> = when (this) { is ApiResult.Ok -> ApiResult.Ok(transform(value)); is ApiResult.Err -> this }

/** Builds the process's HTTP client; tests swap it (`AppGraph.networkFactory`). */
fun interface HttpClientFactory {
    fun create(): OkHttpClient

    companion object {
        /** Redirects are never followed: a paired server answers itself, or the request fails. */
        val Default = HttpClientFactory {
            OkHttpClient.Builder().connectTimeout(10, TimeUnit.SECONDS).readTimeout(25, TimeUnit.SECONDS)
                .followRedirects(false).followSslRedirects(false).build()
        }
    }
}

/** A fresh `Idempotency-Key` / `client_message_id` / `client_request_id`. Create once per operator intent. */
object Idempotency { fun newKey(): String = UUID.randomUUID().toString() }

/**
 * The only HTTP caller (repositories own it). Suspend-based and cancellable; maps HTTP status and transport
 * failures into [AppError] before any body is parsed. Success bodies are the standard envelope: the
 * payload is `data` when that is an object, else the root. Error bodies are `{status:"error", message, code}`
 * (parsed best effort; an `{error:{code,message}}` body is understood too).
 *
 * Every write carries an `Idempotency-Key` header (the given key, else a fresh one); routes that define
 * a body id (`client_message_id`, `client_request_id`) get it in the body from the caller as well.
 */
class ApiClient(
    private val server: String,
    private val token: String?,
    private val http: OkHttpClient,
    private val json: Json = AppJson,
) {
    private val base = server.trimEnd('/') + Endpoints.PREFIX

    suspend fun <T> get(path: String, response: DeserializationStrategy<T>, readTimeoutSeconds: Int? = null): ApiResult<T> =
        execute(request(path, "GET", null, null), response, readTimeoutSeconds)

    /** [readTimeoutSeconds] lifts the read timeout for this call only (a verification can take 25 s). */
    suspend fun <B, T> send(method: String, path: String, body: B, bodySerializer: SerializationStrategy<B>, response: DeserializationStrategy<T>, idempotencyKey: String? = null, readTimeoutSeconds: Int? = null): ApiResult<T> =
        execute(request(path, method, json.encodeToString(bodySerializer, body), idempotencyKey ?: Idempotency.newKey()), response, readTimeoutSeconds)

    /** POSTs [body] byte for byte: an outbox retry repeats the frozen request exactly, with the same key. */
    suspend fun <T> postRaw(path: String, body: String, response: DeserializationStrategy<T>, idempotencyKey: String?): ApiResult<T> =
        execute(request(path, "POST", body, idempotencyKey ?: Idempotency.newKey()), response)

    suspend fun <T> delete(path: String, response: DeserializationStrategy<T>, idempotencyKey: String? = null): ApiResult<T> =
        execute(request(path, "DELETE", null, idempotencyKey ?: Idempotency.newKey()), response)

    suspend inline fun <reified T> get(path: String): ApiResult<T> = get(path, serializer<T>())
    suspend inline fun <reified B, reified T> post(path: String, body: B, idempotencyKey: String? = null): ApiResult<T> =
        send("POST", path, body, serializer<B>(), serializer<T>(), idempotencyKey)
    suspend inline fun <reified B, reified T> put(path: String, body: B, idempotencyKey: String? = null): ApiResult<T> = send("PUT", path, body, serializer<B>(), serializer<T>(), idempotencyKey)
    suspend inline fun <reified B, reified T> patch(path: String, body: B, idempotencyKey: String? = null): ApiResult<T> = send("PATCH", path, body, serializer<B>(), serializer<T>(), idempotencyKey)

    /** Downloads into [output] through a `.part` file; at most [maxBytes]. [onName] gets the name the server gives the file, if it does. */
    suspend fun download(path: String, output: File, maxBytes: Long, readTimeoutSeconds: Int? = null, onName: (String) -> Unit = {}): ApiResult<File> = withContext(Dispatchers.IO) {
        try {
            client(readTimeoutSeconds).newCall(request(path, "GET", null, null)).await().use { response ->
                if (!response.isSuccessful) return@withContext ApiResult.Err(httpError(response.code, response.body?.string(), response.header("Retry-After")))
                servedName(response.header("Content-Disposition"))?.let(onName)
                val temp = File(output.parentFile, output.name + ".part")
                try {
                    response.body!!.byteStream().use { input -> temp.outputStream().use { out ->
                        val buffer = ByteArray(64 * 1024); var bytes = 0L
                        while (true) {
                            val count = input.read(buffer); if (count < 0) break
                            bytes += count; if (bytes > maxBytes) throw IOException("attachment exceeds $maxBytes bytes")
                            out.write(buffer, 0, count)
                        }
                    } }
                    if (!temp.renameTo(output)) throw IOException("cannot move attachment into place")
                    ApiResult.Ok(output)
                } catch (e: IOException) { temp.delete(); ApiResult.Err(AppError.Local(e)) }
            }
        } catch (e: CancellationException) { throw e } catch (e: IOException) { ApiResult.Err(transportError(e)) }
    }

    /** POSTs [file] as the request body itself; [onSent] gets how many bytes are out. The answer may take a while: the server reads the file first. */
    suspend fun <T> upload(path: String, file: File, mediaType: String, response: DeserializationStrategy<T>, onSent: (Long) -> Unit = {}): ApiResult<T> {
        val body = object : RequestBody() {
            override fun contentType() = mediaType.toMediaTypeOrNull() ?: "application/octet-stream".toMediaType()
            override fun contentLength() = file.length()
            override fun writeTo(sink: BufferedSink) {
                file.source().use { source ->
                    var sent = 0L
                    while (true) {
                        val count = source.read(sink.buffer, UPLOAD_STEP); if (count < 0) break
                        sent += count; sink.emitCompleteSegments(); onSent(sent)
                    }
                }
            }
        }
        val request = request(path, "GET", null, Idempotency.newKey()).newBuilder().post(body).build()
        return execute(request, response, UPLOAD_ANSWER_SECONDS)
    }

    /** A document the server wrote for a frame: its bytes and the `Content-Security-Policy` that goes with them. */
    suspend fun page(path: String): ApiResult<ServedPage> = try {
        http.newBuilder().readTimeout(UPLOAD_ANSWER_SECONDS.toLong(), TimeUnit.SECONDS).build().newCall(request(path, "GET", null, null)).await().use { answer ->
            val bytes = withContext(Dispatchers.IO) { answer.body?.bytes() ?: ByteArray(0) }
            if (answer.isSuccessful) ApiResult.Ok(ServedPage(bytes, answer.header("Content-Security-Policy").orEmpty()))
            else ApiResult.Err(httpError(answer.code, bytes.decodeToString(), answer.header("Retry-After")))
        }
    } catch (e: CancellationException) { throw e } catch (e: IOException) { ApiResult.Err(transportError(e)) }

    /** One `text/event-stream` until it ends; fails with an [AppException]. A silent one is given up: the server sends a sign of life every 15 s. */
    fun events(path: String, lastEventId: Long?): Flow<ServerEvent> = callbackFlow {
        val request = request(path, "GET", null, null).newBuilder().header("Accept", "text/event-stream").apply { lastEventId?.let { header("Last-Event-ID", it.toString()) } }.build()
        val call = http.newBuilder().readTimeout(STREAM_SILENCE_SECONDS, TimeUnit.SECONDS).build().newCall(request)
        launch(Dispatchers.IO) {
            try {
                call.await().use { answer ->
                    if (!answer.isSuccessful) throw AppException(httpError(answer.code, answer.body?.string(), answer.header("Retry-After")))
                    val source = answer.body!!.source()
                    val reader = ServerEventReader()
                    while (true) reader.line(source.readUtf8Line() ?: break)?.let { send(it) }
                }
                close()
            } catch (e: IOException) { close(AppException(transportError(e))) } catch (e: AppException) { close(e) }
        }
        // Reading waits in a thread that a cancelled coroutine cannot wake; only the end of the call does.
        awaitClose { call.cancel() }
    }

    /** The native live socket (`GET /companion/v1/ws`, Bearer). */
    fun webSocket(listener: WebSocketListener): WebSocket = socket(http, Endpoints.WS, listener)

    /** The socket of a call. A network that is gone has to show within seconds, so it is asked all the time. */
    fun callSocket(path: String, listener: WebSocketListener): WebSocket = socket(http.newBuilder().pingInterval(CALL_PING_SECONDS, TimeUnit.SECONDS).build(), path, listener)

    private fun socket(client: OkHttpClient, path: String, listener: WebSocketListener): WebSocket =
        client.newWebSocket(Request.Builder().url(base + path).apply { token?.let { header("Authorization", "Bearer $it") } }.build(), listener)

    private fun request(path: String, method: String, body: String?, idempotencyKey: String?): Request {
        require(path.startsWith("/")) { "relative companion path expected" }
        return Request.Builder().url(base + path).header("Accept", "application/json").apply {
            token?.let { header("Authorization", "Bearer $it") }
            idempotencyKey?.let { header("Idempotency-Key", it) }
            val payload = body ?: if (method in setOf("POST", "PUT", "PATCH")) "{}" else null
            method(method, payload?.toRequestBody(JSON))
        }.build()
    }

    private fun client(readTimeoutSeconds: Int?) = if (readTimeoutSeconds == null) http else http.newBuilder().readTimeout(readTimeoutSeconds.toLong(), TimeUnit.SECONDS).build()

    private suspend fun <T> execute(request: Request, response: DeserializationStrategy<T>, readTimeoutSeconds: Int? = null): ApiResult<T> = try {
        client(readTimeoutSeconds).newCall(request).await().use { answer ->
            val text = withContext(Dispatchers.IO) { answer.body?.string().orEmpty() }
            if (!answer.isSuccessful) return ApiResult.Err(httpError(answer.code, text, answer.header("Retry-After")))
            // A long conversation is a megabyte: nobody reads that on the thread that draws.
            withContext(Dispatchers.Default) { decode(text, response) }
        }
    } catch (e: CancellationException) { throw e } catch (e: IOException) { ApiResult.Err(transportError(e)) }

    private fun <T> decode(text: String, response: DeserializationStrategy<T>): ApiResult<T> = try {
        val root = json.parseToJsonElement(text.ifBlank { "{}" })
        val payload: JsonElement = ((root as? JsonObject)?.get("data") as? JsonObject) ?: root
        ApiResult.Ok(json.decodeFromJsonElement(response, payload))
    } catch (e: Exception) {
        ApiResult.Err(AppError.Local(e))
    }

    private fun httpError(status: Int, body: String?, retryAfterHeader: String?): AppError {
        val root = runCatching { json.parseToJsonElement(body.orEmpty()) as? JsonObject }.getOrNull()
        val nested = root?.get("error") as? JsonObject
        val code = (nested?.str("code") ?: root?.str("code"))?.takeIf { it.isNotBlank() }
        val message = (nested?.str("message") ?: root?.str("message"))?.takeIf { it.isNotBlank() }
        return when (status) {
            401 -> AppError.Unauthorized(code, message)
            403 -> AppError.Forbidden(code, message)
            404 -> AppError.NotFound(code, message)
            409 -> AppError.Conflict(code, message, root)
            429 -> AppError.RateLimited(
                retryAfterHeader?.trim()?.toIntOrNull()?.takeIf { it > 0 }
                    ?: (root?.get("retry_after_seconds") as? JsonPrimitive)?.content?.toIntOrNull()?.takeIf { it > 0 },
                code, message)
            in 400..499 -> AppError.Rejected(status, code, message)
            else -> AppError.Server(status, code, message)
        }
    }

    companion object {
        private const val CALL_PING_SECONDS = 4L
        private const val UPLOAD_STEP = 64L * 1024
        /** A recording is written down before the server answers. */
        private const val UPLOAD_ANSWER_SECONDS = 180
        private const val STREAM_SILENCE_SECONDS = 40L
        private val JSON = "application/json".toMediaType()

        fun transportError(e: IOException): AppError = when (e) {
            is SSLException -> AppError.Tls
            is SocketTimeoutException -> AppError.Timeout
            is UnknownHostException, is ConnectException, is NoRouteToHostException -> AppError.Offline
            is InterruptedIOException -> AppError.Timeout
            else -> AppError.Offline
        }
    }
}

/** Awaits an OkHttp call without blocking a thread; cancelling the coroutine cancels the call. */
internal suspend fun Call.await(): Response = suspendCancellableCoroutine { continuation ->
    enqueue(object : Callback {
        override fun onResponse(call: Call, response: Response) { continuation.resume(response) { _, _, _ -> response.close() } }
        override fun onFailure(call: Call, e: IOException) { if (!continuation.isCancelled) continuation.resumeWithException(e) }
    })
    continuation.invokeOnCancellation { runCatching { cancel() } }
}

package io.uggs.orchestrator.core.network

import kotlinx.serialization.json.JsonObject

/**
 * Every failure a repository can report. HTTP status and transport failures are mapped
 * before any body is parsed; [serverMessage] is the server's own text, best effort, for diagnostics
 * and as a last-resort fallback (the UI words errors from [code] first).
 */
sealed class AppError(val serverMessage: String? = null) {
    /** No network, DNS failure or connection refused. */
    data object Offline : AppError()
    data object Timeout : AppError()
    /** TLS handshake or certificate failure (private CA, captive portal). */
    data object Tls : AppError()
    class Unauthorized(val code: String?, message: String? = null) : AppError(message)
    /** [code] is the server code; for a capability refusal it often names the capability. */
    class Forbidden(val code: String?, message: String? = null) : AppError(message)
    class NotFound(val code: String?, message: String? = null) : AppError(message)
    /** [body] is the whole answer: some refusals name what stands in the way, or what stands there now. */
    class Conflict(val code: String?, message: String? = null, val body: JsonObject? = null) : AppError(message)
    class RateLimited(val retryAfterSeconds: Int?, val code: String? = null, message: String? = null) : AppError(message)
    /** Any other 4xx (400, 410, 413, 422, …): the request itself was refused. */
    class Rejected(val status: Int, val code: String?, message: String? = null) : AppError(message)
    /** 5xx, including 503 `api_disabled`, `agent_portal_disabled`, `companion_disabled`. */
    class Server(val status: Int, val code: String?, message: String? = null) : AppError(message)
    /** A local failure: an unreadable response body, a storage error. Never sent anywhere. */
    class Local(val cause: Throwable) : AppError(cause.message)

    /** The HTTP status, when the server answered. */
    val httpStatus: Int? get() = when (this) {
        is Unauthorized -> 401
        is Forbidden -> 403
        is NotFound -> 404
        is Conflict -> 409
        is RateLimited -> 429
        is Rejected -> status
        is Server -> status
        else -> null
    }

    val errorCode: String? get() = when (this) {
        is Unauthorized -> code
        is Forbidden -> code
        is NotFound -> code
        is Conflict -> code
        is RateLimited -> code
        is Rejected -> code
        is Server -> code
        else -> null
    }

    override fun toString(): String = "${this::class.simpleName}(status=$httpStatus, code=$errorCode)"
}

/** How a write that failed with [AppError] is handled by the outbox. */
enum class FailureKind {
    /** The server's final answer: 4xx except 408 and 429. Shown as "Not sent", never retried automatically. */
    Definitive,
    /** Worth retrying: 408, 429 (honour Retry-After), 5xx, offline, timeout, TLS, local. */
    Transient,
    /** 401: hold until the session is resolved (re-verified or ended). */
    HoldForSession,
}

fun AppError.failureKind(): FailureKind = when (this) {
    is AppError.Unauthorized -> FailureKind.HoldForSession
    is AppError.Forbidden, is AppError.NotFound, is AppError.Conflict -> FailureKind.Definitive
    is AppError.Rejected -> if (status == 408) FailureKind.Transient else FailureKind.Definitive
    is AppError.RateLimited, is AppError.Server, AppError.Offline, AppError.Timeout, AppError.Tls, is AppError.Local -> FailureKind.Transient
}

/** The device credential is gone for good (`device_revoked` covers revoked, expired and disabled accounts). */
fun AppError.isDeviceRevoked(): Boolean = this is AppError.Unauthorized && code in DEVICE_GONE_CODES

/** Server codes that end the session after a confirming second `/me`. */
val DEVICE_GONE_CODES = setOf("device_revoked", "device_expired")

/** An exception carrying an [AppError] through coroutine and Flow boundaries. */
class AppException(val error: AppError) : Exception(error.toString(), (error as? AppError.Local)?.cause)

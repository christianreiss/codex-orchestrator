package io.uggs.orchestrator.feature.pairing

import io.uggs.orchestrator.core.model.AppJson
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** Why a scanned or pasted text is not a usable pairing code. */
enum class PairingCodeError { NotACode, Unsupported, UnsafeServer, InvalidToken }

class PairingCodeException(val reason: PairingCodeError) : IllegalArgumentException(reason.name)

/**
 * The console's pairing payload `{version: 1, server, token}` (carried from 0.x `Pairing.parse`): only an
 * HTTPS origin without credentials, path, query or fragment, and a 64-hex one-time token are accepted.
 */
data class PairingCode(val server: String, val token: String) {
    /** The server's host for display ("orchestrator.example.org"). */
    val host: String get() = server.toHttpUrlOrNull()?.host ?: server

    override fun toString(): String = "PairingCode(server=$server)"

    companion object {
        const val MAX_LENGTH = 4096
        private val TOKEN = Regex("[a-f0-9]{64}")

        /** Throws [PairingCodeException]. Surrounding whitespace (a pasted line break) is ignored. */
        fun parse(raw: String): PairingCode {
            val text = raw.trim()
            if (text.isEmpty() || text.length >= MAX_LENGTH) throw PairingCodeException(PairingCodeError.NotACode)
            val json = runCatching { AppJson.parseToJsonElement(text) as JsonObject }.getOrNull() ?: throw PairingCodeException(PairingCodeError.NotACode)
            val version = (json["version"] as? JsonPrimitive)?.intOrNull ?: throw PairingCodeException(PairingCodeError.NotACode)
            if (version != 1) throw PairingCodeException(PairingCodeError.Unsupported)
            val server = (json["server"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: throw PairingCodeException(PairingCodeError.NotACode)
            val url = server.toHttpUrlOrNull() ?: throw PairingCodeException(PairingCodeError.UnsafeServer)
            val safe = url.isHttps && url.username.isEmpty() && url.password.isEmpty() && url.encodedPath == "/" && url.query == null && url.fragment == null &&
                // toHttpUrl drops an empty "?" or "#"; the raw text must not carry them either.
                !server.contains('?') && !server.contains('#') && !server.contains('@')
            if (!safe) throw PairingCodeException(PairingCodeError.UnsafeServer)
            val token = (json["token"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: throw PairingCodeException(PairingCodeError.NotACode)
            if (!token.matches(TOKEN)) throw PairingCodeException(PairingCodeError.InvalidToken)
            return PairingCode(url.toString().trimEnd('/'), token)
        }

        fun parseOrNull(raw: String): PairingCode? = runCatching { parse(raw) }.getOrNull()
    }
}

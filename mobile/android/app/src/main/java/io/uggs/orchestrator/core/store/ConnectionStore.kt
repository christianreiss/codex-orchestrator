package io.uggs.orchestrator.core.store

import io.uggs.orchestrator.core.model.AppJson
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import java.security.MessageDigest
import java.util.Base64

/** One pairing: the server, the device credential and the public Firebase configuration. */
@Serializable
data class Connection(
    val server: String,
    val token: String,
    @SerialName("device_id") val deviceId: String,
    val firebase: JsonObject? = null,
) {
    /**
     * The owner key of every per-pairing file (outbox, caches). Same derivation as 0.x
     * (`ChatHistoryCache.owner`), so files written before the upgrade stay readable.
     */
    val owner: String get() = sha256("${server.trimEnd('/')}\u0000$deviceId\u0000$token")

    /** The unread-ledger scope (0.x `unreadScope`). */
    val unreadScope: String get() = sha256(server.trimEnd('/') + "\n" + deviceId)

    override fun toString(): String = "Connection(server=$server, deviceId=$deviceId)"

    companion object {
        fun sha256(value: String): String = MessageDigest.getInstance("SHA-256")
            .digest(value.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
    }
}

/** What [ConnectionStore.load] found. */
sealed interface StoredConnection {
    data object None : StoredConnection
    data class Paired(val connection: Connection) : StoredConnection
    /**
     * The stored pairing could not be opened (Keystore key lost after a backup restore, a corrupt
     * value). It is kept aside under [ConnectionStore.QUARANTINE_KEY], never wiped, so a later
     * release or a support session can still inspect it; the app treats the device as unpaired.
     */
    data class Quarantined(val reason: String) : StoredConnection
}

/**
 * The pairing, sealed with [SecretCipher] in the `connection` preferences — the exact 0.x format:
 * key `value` holds base64(`iv ‖ AES-GCM(JSON {server, token, device_id, firebase})`), key
 * `pending_start` the unconfirmed start of 0.x (`{device_id, body}`). A 0.10.2 store loads unchanged.
 * No credential is written anywhere else.
 */
class ConnectionStore(private val prefs: KeyValueStore, private val cipher: SecretCipher) {
    @Synchronized fun load(): StoredConnection {
        val encoded = prefs.getString(VALUE_KEY) ?: return StoredConnection.None
        return try {
            val plain = String(cipher.open(Base64.getDecoder().decode(encoded)), Charsets.UTF_8)
            val connection = AppJson.decodeFromString(Connection.serializer(), plain)
            require(connection.server.isNotBlank() && connection.token.isNotBlank() && connection.deviceId.isNotBlank()) { "incomplete pairing" }
            StoredConnection.Paired(connection)
        } catch (e: Exception) {
            val reason = e::class.simpleName ?: "error"
            // Moved aside, not deleted: the value stays recoverable, and the next load reports no pairing.
            prefs.edit { putString(QUARANTINE_KEY, encoded); putString(QUARANTINE_REASON_KEY, reason); remove(VALUE_KEY) }
            StoredConnection.Quarantined(reason)
        }
    }

    @Synchronized fun save(connection: Connection) {
        val sealed = cipher.seal(AppJson.encodeToString(Connection.serializer(), connection).toByteArray(Charsets.UTF_8))
        check(prefs.edit { putString(VALUE_KEY, Base64.getEncoder().encodeToString(sealed)) }) { "pairing not saved" }
    }

    /** The 0.x pending start (`{device_id, body}`) of this device, if any; [StartRepository] migrates it. */
    @Synchronized fun loadLegacyPendingStart(deviceId: String): JsonObject? {
        val encoded = prefs.getString(PENDING_START_KEY) ?: return null
        return runCatching {
            val json = AppJson.parseToJsonElement(String(cipher.open(Base64.getDecoder().decode(encoded)), Charsets.UTF_8)) as JsonObject
            (json["body"] as? JsonObject)?.takeIf { (json["device_id"] as? kotlinx.serialization.json.JsonPrimitive)?.content == deviceId }
        }.getOrNull()
    }

    @Synchronized fun clearLegacyPendingStart() { prefs.edit { remove(PENDING_START_KEY) } }

    /** Sign-out: removes the pairing and everything else in this file, except a quarantined value. */
    @Synchronized fun clear() {
        val quarantined = prefs.getString(QUARANTINE_KEY)
        val reason = prefs.getString(QUARANTINE_REASON_KEY)
        prefs.edit { clear(); quarantined?.let { putString(QUARANTINE_KEY, it); putString(QUARANTINE_REASON_KEY, reason) } }
    }

    companion object {
        const val PREFERENCES = "connection"
        const val VALUE_KEY = "value"
        const val PENDING_START_KEY = "pending_start"
        const val QUARANTINE_KEY = "value_quarantined"
        const val QUARANTINE_REASON_KEY = "value_quarantined_reason"
    }
}

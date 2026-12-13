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
    /** The user confirmed, while pairing, that certificates installed on the phone may vouch for this server. */
    @SerialName("trust_user_ca") val trustUserCa: Boolean = false,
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

    /**
     * Sign-out keeps the old credential sealed here until the server revoke (`DELETE /device`) succeeded,
     * so a sign-out while offline still revokes the device later. Survives [clear].
     */
    @Synchronized fun savePendingRevoke(connection: Connection) {
        val sealed = cipher.seal(AppJson.encodeToString(Connection.serializer(), connection.copy(firebase = null)).toByteArray(Charsets.UTF_8))
        check(prefs.edit { putString(PENDING_REVOKE_KEY, Base64.getEncoder().encodeToString(sealed)); remove(PENDING_REVOKE_TLS_KEY) }) { "revoke not queued" }
    }

    /** One more attempt of the pending revoke failed on the server's certificate; returns how many did so far. */
    @Synchronized fun countRevokeTlsFailure(): Long {
        val count = prefs.getLong(PENDING_REVOKE_TLS_KEY, 0) + 1
        prefs.edit { putLong(PENDING_REVOKE_TLS_KEY, count) }
        return count
    }

    @Synchronized fun loadPendingRevoke(): Connection? = prefs.getString(PENDING_REVOKE_KEY)?.let { encoded ->
        runCatching { AppJson.decodeFromString(Connection.serializer(), String(cipher.open(Base64.getDecoder().decode(encoded)), Charsets.UTF_8)) }
            .getOrElse { prefs.edit { remove(PENDING_REVOKE_KEY) }; null }
    }

    @Synchronized fun clearPendingRevoke() { prefs.edit { remove(PENDING_REVOKE_KEY); remove(PENDING_REVOKE_TLS_KEY) } }

    /**
     * Marks the stored pairing and the pending revoke, where [where] holds, as trusting user-installed authorities
     * ([LegacyUserCaTrust]). A value that does not open is left untouched for [load] to quarantine.
     */
    @Synchronized fun grantUserCaTrust(where: (Connection) -> Boolean) {
        val open = { key: String -> prefs.getString(key)?.let { encoded ->
            runCatching { AppJson.decodeFromString(Connection.serializer(), String(cipher.open(Base64.getDecoder().decode(encoded)), Charsets.UTF_8)) }.getOrNull()
        } }
        open(VALUE_KEY)?.takeIf { !it.trustUserCa && it.server.isNotBlank() && where(it) }?.let { save(it.copy(trustUserCa = true)) }
        open(PENDING_REVOKE_KEY)?.takeIf { !it.trustUserCa && where(it) }?.let { savePendingRevoke(it.copy(trustUserCa = true)) }
    }

    /** Sign-out: removes the pairing and everything else in this file, except a quarantined value and a pending revoke (with its count). */
    @Synchronized fun clear() {
        val kept = listOf(QUARANTINE_KEY, QUARANTINE_REASON_KEY, PENDING_REVOKE_KEY).associateWith { prefs.getString(it) }
        val tlsFailures = prefs.getLong(PENDING_REVOKE_TLS_KEY, 0)
        prefs.edit {
            clear()
            kept.forEach { (key, value) -> if (value != null) putString(key, value) }
            if (tlsFailures > 0) putLong(PENDING_REVOKE_TLS_KEY, tlsFailures)
        }
    }

    companion object {
        const val PREFERENCES = "connection"
        const val VALUE_KEY = "value"
        const val PENDING_START_KEY = "pending_start"
        const val QUARANTINE_KEY = "value_quarantined"
        const val QUARANTINE_REASON_KEY = "value_quarantined_reason"
        const val PENDING_REVOKE_KEY = "pending_revoke"
        /** Attempts of the pending revoke that failed on the server's certificate ([DeviceRevoker][io.uggs.orchestrator.data.DeviceRevoker]). */
        const val PENDING_REVOKE_TLS_KEY = "pending_revoke_tls_failures"
    }
}

package io.uggs.orchestrator.core.store

import io.uggs.orchestrator.core.model.str
import kotlinx.serialization.json.JsonPrimitive
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

/** The 0.10.2 `connection` preferences load unchanged; an unreadable pairing is quarantined, never wiped. */
class ConnectionStoreTest {
    private val key = TestCiphers.newKey()
    private val token = "ab".repeat(32)

    /**
     * The plaintext 0.x `ConnectionStore.save` sealed, as Android's org.json renders
     * `JSONObject().put("server", …).put("token", …).put("device_id", …).put("firebase", firebase)`: insertion
     * order, `/` escaped as `\/`, and a null `firebase` left out (the JVM org.json artifact differs in both
     * order and escaping, so the device form is written out here).
     */
    private fun legacyJson(firebase: String? = null) =
        """{"server":"https:\/\/fleet.example","token":"$token","device_id":"phone-1"${firebase?.let { ",\"firebase\":$it" } ?: ""}}"""

    private fun legacyStore(json: String = legacyJson()) = MemoryStore().apply {
        edit { putString(ConnectionStore.VALUE_KEY, TestCiphers.legacyPrefsValue(key, json)) }
    }

    @Test fun aPairingWrittenBy0102LoadsUnchanged() {
        val store = ConnectionStore(legacyStore(), TestCiphers.cipher(key))
        val paired = store.load() as StoredConnection.Paired
        assertEquals(Connection("https://fleet.example", token, "phone-1", null), paired.connection)
        // The derived file and ledger keys match 0.x, so the outbox and unread state survive the upgrade.
        assertEquals(io.uggs.orchestrator.support.Legacy0102.owner("https://fleet.example", "phone-1", token), paired.connection.owner)
        assertEquals(io.uggs.orchestrator.support.Legacy0102.unreadScope("https://fleet.example/", "phone-1"), paired.connection.unreadScope)

        val firebase = """{"project_id":"fleet-push","application_id":"1:2:android:3"}"""
        val withPush = (ConnectionStore(legacyStore(legacyJson(firebase)), TestCiphers.cipher(key)).load() as StoredConnection.Paired).connection
        assertEquals("fleet-push", withPush.firebase?.str("project_id"))
        assertEquals(StoredConnection.None, ConnectionStore(MemoryStore(), TestCiphers.cipher(key)).load())
    }

    @Test fun theConfirmedTrustInInstalledCertificatesIsKeptWithThePairingAndOffByDefault() {
        val store = ConnectionStore(MemoryStore(), TestCiphers.cipher(key))
        assertFalse((ConnectionStore(legacyStore(), TestCiphers.cipher(key)).load() as StoredConnection.Paired).connection.trustUserCa)
        store.save(Connection("https://fleet.example", token, "phone-1", null, trustUserCa = true))
        assertTrue((store.load() as StoredConnection.Paired).connection.trustUserCa)
        store.save(Connection("https://fleet.example", token, "phone-1"))
        assertFalse((store.load() as StoredConnection.Paired).connection.trustUserCa)
    }

    @Test fun aDecryptErrorQuarantinesTheValueInsteadOfWipingIt() {
        // A Keystore key lost after a backup restore: the sealed value no longer opens.
        val prefs = legacyStore()
        val sealed = prefs.getString(ConnectionStore.VALUE_KEY)
        val store = ConnectionStore(prefs, TestCiphers.cipher(TestCiphers.newKey()))
        val result = store.load()
        assertTrue(result is StoredConnection.Quarantined)
        assertEquals(sealed, prefs.getString(ConnectionStore.QUARANTINE_KEY))
        assertEquals((result as StoredConnection.Quarantined).reason, prefs.getString(ConnectionStore.QUARANTINE_REASON_KEY))
        assertNull(prefs.getString(ConnectionStore.VALUE_KEY))
        assertEquals("the next start is simply unpaired", StoredConnection.None, store.load())
        // The original key still opens the quarantined copy.
        assertEquals(legacyJson(), TestCiphers.legacyOpen(key, Base64.getDecoder().decode(prefs.getString(ConnectionStore.QUARANTINE_KEY))))

        for (bad in listOf("not base64 !!", Base64.getEncoder().encodeToString(ByteArray(10)),
            TestCiphers.legacyPrefsValue(key, "{\"server\":\"https://x\",\"token\":\"\",\"device_id\":\"d\"}"),
            TestCiphers.legacyPrefsValue(key, "[1,2]"))) {
            val p = MemoryStore().apply { edit { putString(ConnectionStore.VALUE_KEY, bad) } }
            assertTrue(bad, ConnectionStore(p, TestCiphers.cipher(key)).load() is StoredConnection.Quarantined)
            assertEquals(bad, p.getString(ConnectionStore.QUARANTINE_KEY))
        }
    }

    @Test fun savedPairingsStayReadableByThe0xFormatAndSignOutKeepsTheQuarantine() {
        val prefs = MemoryStore()
        val store = ConnectionStore(prefs, TestCiphers.cipher(key))
        val connection = Connection("https://fleet.example", token, "phone-2", null)
        store.save(connection)
        assertEquals(StoredConnection.Paired(connection), store.load())
        // The value is still `iv ‖ AES-GCM(JSON)` with the 0.x keys (a downgrade reads it with getString).
        val plain = JSONObject(TestCiphers.legacyOpen(key, Base64.getDecoder().decode(prefs.getString(ConnectionStore.VALUE_KEY))))
        assertEquals("https://fleet.example", plain.getString("server"))
        assertEquals(token, plain.getString("token"))
        assertEquals("phone-2", plain.getString("device_id"))
        assertNull(plain.optJSONObject("firebase"))
        assertFalse("the token never appears in logs", connection.toString().contains(token))

        prefs.edit { putString(ConnectionStore.QUARANTINE_KEY, "sealed"); putString(ConnectionStore.QUARANTINE_REASON_KEY, "AEADBadTagException"); putString(ConnectionStore.PENDING_START_KEY, "x") }
        store.clear()
        assertEquals(mapOf(ConnectionStore.QUARANTINE_KEY to "sealed", ConnectionStore.QUARANTINE_REASON_KEY to "AEADBadTagException"), prefs.snapshot())
        assertEquals(StoredConnection.None, store.load())
    }

    @Test fun theLegacyPendingStartIsReadOnlyForItsOwnDevice() {
        val body = JSONObject().put("host_id", 3).put("engine", "claude").put("client_message_id", "c-1").put("task", "Say hello")
        val prefs = legacyStore().apply {
            edit { putString(ConnectionStore.PENDING_START_KEY, TestCiphers.legacyPrefsValue(key, JSONObject().put("device_id", "phone-1").put("body", body).toString())) }
        }
        val store = ConnectionStore(prefs, TestCiphers.cipher(key))
        val pending = store.loadLegacyPendingStart("phone-1")
        assertNotNull(pending)
        assertEquals(JsonPrimitive("c-1"), pending!!["client_message_id"])
        assertEquals(JsonPrimitive(3), pending["host_id"])
        assertNull("another pairing's start is not migrated", store.loadLegacyPendingStart("phone-9"))
        store.clearLegacyPendingStart()
        assertNull(store.loadLegacyPendingStart("phone-1"))
        assertTrue("the pairing itself stays", store.load() is StoredConnection.Paired)
        prefs.edit { putString(ConnectionStore.PENDING_START_KEY, "garbage") }
        assertNull(store.loadLegacyPendingStart("phone-1"))
    }
}

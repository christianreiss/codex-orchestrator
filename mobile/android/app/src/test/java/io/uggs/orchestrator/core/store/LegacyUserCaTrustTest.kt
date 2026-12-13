package io.uggs.orchestrator.core.store

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The upgrade keeps exactly the trust earlier releases gave: a pairing stored before the update, to a host the
 * old network security config trusted user-installed authorities for, keeps that trust. Nothing else gains it.
 */
class LegacyUserCaTrustTest {
    private val key = TestCiphers.newKey()
    private val token = "ab".repeat(32)
    private val legacyHosts = setOf(Connection.sha256("fleet.example"))
    private val isLegacy: (String) -> Boolean = { Connection.sha256(it) in legacyHosts }

    /** A 0.10.2 store: the sealed JSON had no `trust_user_ca` at all. */
    private fun legacyPrefs(server: String) = MemoryStore().apply {
        edit { putString(ConnectionStore.VALUE_KEY, TestCiphers.legacyPrefsValue(key, """{"server":"$server","token":"$token","device_id":"phone-1"}""")) }
    }

    private fun paired(store: ConnectionStore) = (store.load() as StoredConnection.Paired).connection

    @Test fun aPairingToAHostTheOldConfigTrustedKeepsThatTrustOnce() {
        val prefs = legacyPrefs("https://fleet.example")
        val flags = MemoryStore()
        val store = ConnectionStore(prefs, TestCiphers.cipher(key))
        assertTrue(LegacyUserCaTrust.migrate(store, flags, isLegacy))
        val migrated = paired(store)
        assertTrue(migrated.trustUserCa)
        assertEquals("the per-pairing files keep their names", Connection("https://fleet.example", token, "phone-1").owner, migrated.owner)
        assertFalse("it runs once", LegacyUserCaTrust.migrate(store, flags, isLegacy))
    }

    @Test fun theHostMatchesExactlyLikeTheOldConfig() {
        for (server in listOf("https://FLEET.example/", "https://fleet.example:8443", "https://fleet.example./")) {
            val store = ConnectionStore(legacyPrefs(server), TestCiphers.cipher(key))
            LegacyUserCaTrust.migrate(store, MemoryStore(), isLegacy)
            assertTrue(server, paired(store).trustUserCa)
        }
        // No subdomains, no look-alikes, no plain text.
        for (server in listOf("https://sub.fleet.example", "https://fleet.example.evil.example", "https://evilfleet.example", "http://fleet.example", "https://other.example")) {
            val store = ConnectionStore(legacyPrefs(server), TestCiphers.cipher(key))
            LegacyUserCaTrust.migrate(store, MemoryStore(), isLegacy)
            assertFalse(server, paired(store).trustUserCa)
        }
    }

    @Test fun aFreshInstallMarksTheUpgradeDoneSoALaterPairingNeedsTheConfirmation() {
        val prefs = MemoryStore()
        val flags = MemoryStore()
        val store = ConnectionStore(prefs, TestCiphers.cipher(key))
        assertTrue(LegacyUserCaTrust.migrate(store, flags, isLegacy))
        // Paired after the update, without confirming: the next start leaves it alone.
        store.save(Connection("https://fleet.example", token, "phone-1"))
        assertFalse(LegacyUserCaTrust.migrate(store, flags, isLegacy))
        assertFalse(paired(store).trustUserCa)
        // Signing out does not reset the marker either.
        store.clear()
        store.save(Connection("https://fleet.example", token, "phone-2"))
        assertFalse(LegacyUserCaTrust.migrate(store, flags, isLegacy))
        assertFalse(paired(store).trustUserCa)
    }

    @Test fun aPendingSignOutRevokeToSuchAHostIsMigratedToo() {
        val prefs = MemoryStore()
        val store = ConnectionStore(prefs, TestCiphers.cipher(key))
        store.savePendingRevoke(Connection("https://fleet.example", "old-token", "phone-0"))
        LegacyUserCaTrust.migrate(store, MemoryStore(), isLegacy)
        assertTrue(store.loadPendingRevoke()!!.trustUserCa)
        assertEquals(StoredConnection.None, store.load())

        val other = ConnectionStore(MemoryStore(), TestCiphers.cipher(key))
        other.savePendingRevoke(Connection("https://other.example", "old-token", "phone-0"))
        LegacyUserCaTrust.migrate(other, MemoryStore(), isLegacy)
        assertFalse(other.loadPendingRevoke()!!.trustUserCa)
    }

    @Test fun anUnreadablePairingIsLeftForTheQuarantineOnLoad() {
        val prefs = legacyPrefs("https://fleet.example")
        val sealed = prefs.getString(ConnectionStore.VALUE_KEY)
        val store = ConnectionStore(prefs, TestCiphers.cipher(TestCiphers.newKey()))
        assertTrue(LegacyUserCaTrust.migrate(store, MemoryStore(), isLegacy))
        assertEquals("the migration neither rewrites nor moves it", sealed, prefs.getString(ConnectionStore.VALUE_KEY))
        assertNull(prefs.getString(ConnectionStore.QUARANTINE_KEY))
        assertTrue(store.load() is StoredConnection.Quarantined)
    }

    @Test fun theBuiltInListNamesOnlyTheTwoFormerHostsAndNoExampleHost() {
        assertEquals(2, LegacyUserCaTrust.HOST_DIGESTS.size)
        assertTrue(LegacyUserCaTrust.HOST_DIGESTS.all { it.matches(Regex("[0-9a-f]{64}")) })
        assertFalse(LegacyUserCaTrust.isLegacyHost("fleet.example"))
        assertFalse(LegacyUserCaTrust.isLegacyHost("orchestrator.example.org"))
    }
}

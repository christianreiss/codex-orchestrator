package io.uggs.orchestrator.app

import io.uggs.orchestrator.core.store.Connection
import io.uggs.orchestrator.core.store.ConnectionStore
import io.uggs.orchestrator.core.store.MemoryStore
import io.uggs.orchestrator.core.store.StoredConnection
import io.uggs.orchestrator.support.testCipher
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** A changed `/me.firebase` block is saved for the current session only (a late `/me` after sign-out or a reopen). */
class FirebaseSaveTest {
    private val lock = Any()
    private val store = ConnectionStore(MemoryStore(), testCipher())
    private val paired = Connection("https://orchestrator.example.org", "token", "d1")
    private val firebase = buildJsonObject { put("project_id", JsonPrimitive("p7")) }

    @Test fun theCurrentSessionSavesItsBlock() {
        store.save(paired)
        assertTrue(saveFirebaseIfCurrent(lock, { paired }, store, paired, firebase))
        assertEquals(firebase, (store.load() as StoredConnection.Paired).connection.firebase)
    }

    @Test fun aSignedOutSessionDoesNotStoreThePairingAgain() {
        store.save(paired)
        store.clear()
        assertFalse(saveFirebaseIfCurrent(lock, { null }, store, paired, firebase))
        assertEquals(StoredConnection.None, store.load())
    }

    @Test fun aReplacedSessionDoesNotUndoTheNewPairing() {
        // trustInstalledCertificates reopens the same device with trustUserCa: the old graph's copy must not win.
        val reopened = paired.copy(trustUserCa = true)
        store.save(reopened)
        assertFalse(saveFirebaseIfCurrent(lock, { reopened }, store, paired, firebase))
        assertTrue((store.load() as StoredConnection.Paired).connection.trustUserCa)
    }
}

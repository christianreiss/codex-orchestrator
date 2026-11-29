package io.uggs.orchestrator.data

import io.uggs.orchestrator.core.store.Connection
import io.uggs.orchestrator.core.store.ConnectionStore
import io.uggs.orchestrator.core.store.MemoryStore
import io.uggs.orchestrator.core.store.StoredConnection
import io.uggs.orchestrator.support.MockApi
import io.uggs.orchestrator.support.MockApi.Companion.error
import io.uggs.orchestrator.support.MockApi.Companion.ok
import io.uggs.orchestrator.support.testCipher
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** A sign-out revokes the device on the server even when the phone was offline at the time. */
class DeviceRevokerTest {
    private val api = MockApi()
    private val cipher = testCipher()
    private val prefs = MemoryStore()
    private val store = ConnectionStore(prefs, cipher)
    private val revoker = DeviceRevoker(store, api.http)
    private val connection by lazy { Connection(api.url, "old-token", "d1") }

    @After fun close() = api.close()

    private fun signOutLocally() { assertTrue(revoker.queue(connection)); store.save(connection); store.clear() }

    @Test fun theQueuedRevokeSurvivesTheLocalSignOutAndIsSentWithTheOldToken() = runBlocking {
        signOutLocally()
        assertEquals(StoredConnection.None, store.load())
        api.on("DELETE /device", ok("""{"revoked":true}"""))
        assertTrue(revoker.revokePending())
        assertEquals("Bearer old-token", api.calls("DELETE /device").single().getHeader("Authorization"))
        assertNull(store.loadPendingRevoke())
    }

    @Test fun aTransientFailureKeepsItForTheNextStart() = runBlocking {
        signOutLocally()
        api.on("DELETE /device", MockResponse().setResponseCode(503), ok("{}"))
        assertFalse(revoker.revokePending())
        assertEquals(connection.token, store.loadPendingRevoke()!!.token)
        // The next start (a new process: a new revoker over the same store) sends it again.
        assertTrue(DeviceRevoker(ConnectionStore(prefs, cipher), api.http).revokePending())
        assertEquals(2, api.calls("DELETE /device").size)
        assertNull(store.loadPendingRevoke())
    }

    @Test fun anAlreadyDeadCredentialEndsTheRetries() = runBlocking {
        signOutLocally()
        api.on("DELETE /device", error(401, "device_revoked"))
        assertTrue(revoker.revokePending())
        assertNull(store.loadPendingRevoke())
        assertTrue(revoker.revokePending())
        assertEquals(1, api.calls("DELETE /device").size)
    }

    @Test fun aNewPairingDoesNotDropAnOlderPendingRevoke() = runBlocking {
        signOutLocally()
        store.save(Connection(api.url, "new-token", "d2"))
        assertEquals("old-token", store.loadPendingRevoke()!!.token)
        assertEquals("new-token", (store.load() as StoredConnection.Paired).connection.token)
    }
}

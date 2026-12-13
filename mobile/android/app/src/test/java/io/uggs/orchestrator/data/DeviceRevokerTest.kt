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
import io.uggs.orchestrator.core.network.ServerTrust
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate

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
        assertEquals(RevokeOutcome.Done, revoker.revokePending())
        assertEquals("Bearer old-token", api.calls("DELETE /device").single().getHeader("Authorization"))
        assertNull(store.loadPendingRevoke())
    }

    @Test fun aTransientFailureKeepsItForTheNextStart() = runBlocking {
        signOutLocally()
        api.on("DELETE /device", MockResponse().setResponseCode(503), ok("{}"))
        assertEquals(RevokeOutcome.Pending, revoker.revokePending())
        assertEquals(connection.token, store.loadPendingRevoke()!!.token)
        // The next start (a new process: a new revoker over the same store) sends it again.
        assertEquals(RevokeOutcome.Done, DeviceRevoker(ConnectionStore(prefs, cipher), api.http).revokePending())
        assertEquals(2, api.calls("DELETE /device").size)
        assertNull(store.loadPendingRevoke())
    }

    @Test fun anAlreadyDeadCredentialEndsTheRetries() = runBlocking {
        signOutLocally()
        api.on("DELETE /device", error(401, "device_revoked"))
        assertEquals(RevokeOutcome.Done, revoker.revokePending())
        assertNull(store.loadPendingRevoke())
        assertEquals(RevokeOutcome.Done, revoker.revokePending())
        assertEquals(1, api.calls("DELETE /device").size)
    }

    @Test fun aNewPairingDoesNotDropAnOlderPendingRevoke() = runBlocking {
        signOutLocally()
        store.save(Connection(api.url, "new-token", "d2"))
        assertEquals("old-token", store.loadPendingRevoke()!!.token)
        assertEquals("new-token", (store.load() as StoredConnection.Paired).connection.token)
    }

    /** A server behind an authority the phone's system store does not know: every call fails on the certificate. */
    private fun privateCaServer(): MockWebServer {
        val authority = HeldCertificate.Builder().certificateAuthority(0).commonName("Private test CA").build()
        val key = HeldCertificate.Builder().addSubjectAlternativeName("127.0.0.1").signedBy(authority).build()
        return MockWebServer().apply {
            useHttps(HandshakeCertificates.Builder().heldCertificate(key, authority.certificate).build().sslSocketFactory(), false)
            start()
        }
    }

    @Test fun aServerOnlyAnUnconfirmedInstalledAuthorityVouchesForEndsTheRevokeAtOnce() = runBlocking {
        val tls = privateCaServer()
        try {
            val old = Connection("https://127.0.0.1:${tls.port}", "old-token", "d1")
            val inspected = mutableListOf<Connection>()
            val revoker = DeviceRevoker(store, OkHttpClient()) { inspected += it; ServerTrust("CN=Private test CA", systemTrusted = false, userTrusted = true) }
            assertTrue(revoker.queue(old)); store.clear()
            // The credential is never sent to a server the pairing never trusted; retrying could not change that.
            assertEquals(RevokeOutcome.Abandoned, revoker.revokePending())
            assertNull(store.loadPendingRevoke())
            assertEquals(listOf(old), inspected)
            assertEquals(RevokeOutcome.Done, revoker.revokePending())
            assertEquals(0, tls.requestCount)
        } finally { tls.shutdown() }
    }

    @Test fun anyOtherCertificateFailureIsRetriedOnlyAFewTimes() = runBlocking {
        val tls = privateCaServer()
        try {
            val old = Connection("https://127.0.0.1:${tls.port}", "old-token", "d1")
            assertTrue(revoker.queue(old)); store.clear()
            // A captive portal looks the same for a while; a few later starts try again, then the revoke ends.
            repeat(DeviceRevoker.MAX_TLS_ATTEMPTS - 1) {
                assertEquals(RevokeOutcome.Pending, DeviceRevoker(ConnectionStore(prefs, cipher), OkHttpClient()) { null }.revokePending())
                assertEquals("old-token", store.loadPendingRevoke()!!.token)
            }
            assertEquals(RevokeOutcome.Abandoned, DeviceRevoker(ConnectionStore(prefs, cipher), OkHttpClient()) { null }.revokePending())
            assertNull(store.loadPendingRevoke())
        } finally { tls.shutdown() }
    }

    @Test fun aNewSignOutStartsTheCertificateCountAfresh() = runBlocking {
        val tls = privateCaServer()
        try {
            assertTrue(revoker.queue(Connection("https://127.0.0.1:${tls.port}", "old-token", "d1"))); store.clear()
            val tlsRevoker = DeviceRevoker(store, OkHttpClient())
            repeat(DeviceRevoker.MAX_TLS_ATTEMPTS - 1) { assertEquals(RevokeOutcome.Pending, tlsRevoker.revokePending()) }
            assertTrue(revoker.queue(Connection("https://127.0.0.1:${tls.port}", "newer-token", "d2")))
            assertEquals(RevokeOutcome.Pending, tlsRevoker.revokePending())
            assertEquals("newer-token", store.loadPendingRevoke()!!.token)
        } finally { tls.shutdown() }
    }
}

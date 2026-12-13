package io.uggs.orchestrator.app

import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.ServerTrust
import java.util.concurrent.atomic.AtomicInteger
import io.uggs.orchestrator.core.network.UserCaTrust
import io.uggs.orchestrator.core.store.Connection
import io.uggs.orchestrator.core.store.MemoryStore
import io.uggs.orchestrator.core.time.Clock
import io.uggs.orchestrator.data.RefreshReason
import io.uggs.orchestrator.support.testCipher
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.security.cert.X509Certificate

/**
 * A pairing made before the app asked about private authorities: its server is behind one, every call fails
 * on the certificate, and the user can confirm the trust on the paired device instead of signing out.
 */
class SessionTrustTest {
    @get:Rule val tmp = TemporaryFolder()
    private val authority = HeldCertificate.Builder().certificateAuthority(0).commonName("Private test CA").build()
    private val serverKey = HeldCertificate.Builder().addSubjectAlternativeName("127.0.0.1").signedBy(authority).build()
    private val server = MockWebServer()
    private val graphs = mutableListOf<SessionGraph>()

    @After fun stop() { graphs.forEach { it.close() }; runCatching { server.shutdown() } }

    private fun serve(): String {
        server.useHttps(HandshakeCertificates.Builder().heldCertificate(serverKey, authority.certificate).build().sslSocketFactory(), false)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse =
                if (request.path == "/companion/v1/me") MockResponse().setHeader("Content-Type", "application/json")
                    .setBody("""{"status":"ok","data":{"device_id":"d1","companion_api":2,"capabilities":[]}}""")
                else MockResponse().setResponseCode(404)
        }
        server.start()
        return "https://127.0.0.1:${server.port}"
    }

    private fun graph(connection: Connection, http: OkHttpClient, installed: List<X509Certificate>) =
        graph(connection, http) { UserCaTrust.inspect(OkHttpClient(), it) { installed } }

    private fun graph(connection: Connection, http: OkHttpClient, inspect: suspend (String) -> ServerTrust?) =
        SessionGraph(connection, SessionDeps(http, tmp.root, testCipher(), MutableStateFlow(true), Clock.System, MemoryStore(),
            inspectTrust = inspect)).also { graphs += it }

    private suspend fun until(block: () -> Boolean) = withTimeout(5_000) { while (!block()) delay(20) }

    @Test fun aCertificateOnlyAnInstalledAuthorityVouchesForOffersTheConfirmation() = runBlocking {
        val url = serve()
        val unconfirmed = Connection(url, "token", "d1")
        val graph = graph(unconfirmed, OkHttpClient(), listOf(authority.certificate))
        graph.me.refresh(RefreshReason.Start)
        assertEquals(AppError.Tls, graph.me.me.value.error)
        until { graph.untrusted.value != null }
        assertTrue(graph.untrusted.value!!.issuer.contains("Private test CA"))
        assertEquals("nothing reached the server, not even the token", 0, server.requestCount)

        // Confirmed: the same pairing with the installed authorities counted reaches the server.
        val confirmed = graph(unconfirmed.copy(trustUserCa = true), UserCaTrust.clientWithUserCas(OkHttpClient()) { listOf(authority.certificate) }, listOf(authority.certificate))
        confirmed.me.refresh(RefreshReason.Start)
        assertEquals("d1", confirmed.me.current?.deviceId)
        assertNull(confirmed.untrusted.value)
    }

    @Test fun noOfferWhenNoInstalledAuthorityVouches() = runBlocking {
        val url = serve()
        val graph = graph(Connection(url, "token", "d1"), OkHttpClient(), emptyList())
        graph.me.refresh(RefreshReason.Start)
        assertEquals(AppError.Tls, graph.me.me.value.error)
        delay(500)
        assertNull("confirming would not help: no offer", graph.untrusted.value)
    }

    @Test fun theAppComingToTheForegroundIsEnoughToOfferIt() = runBlocking {
        // On a cold start /me waits for the live link's hello; a link that fails on the certificate must still lead to the offer.
        val url = serve()
        val graph = graph(Connection(url, "token", "d1"), OkHttpClient(), listOf(authority.certificate))
        graph.foreground()
        withTimeout(15_000) { while (graph.untrusted.value == null) delay(50) }
        assertTrue(graph.untrusted.value!!.issuer.contains("Private test CA"))
        assertEquals(0, server.requestCount)
    }

    @Test fun aLaterFailureInspectsAgain() = runBlocking {
        // The first look found nothing to offer (the authority was not installed yet, or a portal answered).
        val url = serve()
        val looks = AtomicInteger()
        val graph = graph(Connection(url, "token", "d1"), OkHttpClient()) { looks.incrementAndGet(); if (looks.get() == 1) null else ServerTrust("CN=Private test CA", systemTrusted = false, userTrusted = true) }
        graph.foreground()
        withTimeout(15_000) { while (graph.untrusted.value == null) delay(50) }
        assertTrue(looks.get() >= 2)
    }
}

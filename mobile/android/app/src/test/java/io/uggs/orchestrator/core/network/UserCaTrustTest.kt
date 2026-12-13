package io.uggs.orchestrator.core.network

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.After
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.assertThrows
import org.junit.Test
import java.io.IOException
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.X509TrustManager

/**
 * A private certificate authority is trusted only through [UserCaTrust], which a pairing opts into after the
 * user confirmed it. The "system store" here accepts nothing, like a phone that does not know the authority.
 */
class UserCaTrustTest {
    private val authority = HeldCertificate.Builder().certificateAuthority(0).commonName("Private test CA").build()
    private val other = HeldCertificate.Builder().certificateAuthority(0).commonName("Another CA").build()
    private val serverKey = HeldCertificate.Builder().addSubjectAlternativeName("localhost").signedBy(authority).build()
    private val server = MockWebServer()

    private val refusesEverything = object : X509TrustManager {
        override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) = throw CertificateException("no")
        override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) = throw CertificateException("not in the system store")
        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
    }
    private val chain get() = arrayOf(serverKey.certificate, authority.certificate)

    @After fun stop() { runCatching { server.shutdown() } }

    @Test fun withoutAConfirmedAuthorityTheSystemStoreDecidesAlone() {
        val manager = UserCaTrust.trustManager(refusesEverything, emptyList())
        assertThrows(CertificateException::class.java) { manager.checkServerTrusted(chain, "RSA") }
    }

    @Test fun anInstalledAuthorityVouchesOnceTheSystemStoreRefuses() {
        UserCaTrust.trustManager(refusesEverything, listOf(authority.certificate)).checkServerTrusted(chain, "RSA")
    }

    @Test fun anUnrelatedInstalledAuthorityDoesNotVouch() {
        val manager = UserCaTrust.trustManager(refusesEverything, listOf(other.certificate))
        assertThrows(CertificateException::class.java) { manager.checkServerTrusted(chain, "RSA") }
    }

    private fun serve(): String {
        val certificates = HandshakeCertificates.Builder().heldCertificate(serverKey, authority.certificate).build()
        server.useHttps(certificates.sslSocketFactory(), false)
        server.enqueue(MockResponse().setBody("ok"))
        server.start()
        return "https://localhost:${server.port}/"
    }

    @Test fun aServerBehindAPrivateAuthorityIsRefusedByTheDefaultClientAndReachedWithConfirmedTrust() {
        val url = serve()
        // The default client knows only the public authorities, as the phone does for a private one.
        assertThrows(IOException::class.java) { OkHttpClient().newCall(Request.Builder().url(url).build()).execute() }
        val trusting = UserCaTrust.clientWithUserCas(OkHttpClient()) { listOf(authority.certificate) }
        trusting.newCall(Request.Builder().url(url).build()).execute().use { assertEquals("ok", it.body!!.string()) }
    }

    @Test fun confirmedTrustStillChecksTheHostName() {
        val url = serve().replace("localhost", "127.0.0.1")
        val trusting = UserCaTrust.clientWithUserCas(OkHttpClient()) { listOf(authority.certificate) }
        assertThrows(IOException::class.java) { trusting.newCall(Request.Builder().url(url).build()).execute() }
    }

    private val acceptsEverything = object : X509TrustManager {
        override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) = Unit
        override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) = Unit
        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
    }

    @Test fun inspectingAServerNamesTheIssuerAndWhoVouchesWithoutSendingARequest() = runBlocking {
        val url = serve()
        val installed = UserCaTrust.inspect(OkHttpClient(), url, refusesEverything) { listOf(authority.certificate) }!!
        assertTrue(installed.issuer, installed.issuer.contains("Private test CA"))
        assertFalse(installed.systemTrusted)
        assertTrue(installed.userTrusted)
        assertTrue("confirming would let the app connect", installed.confirmable)

        val notInstalled = UserCaTrust.inspect(OkHttpClient(), url, refusesEverything) { listOf(other.certificate) }!!
        assertFalse(notInstalled.userTrusted)
        assertFalse("an authority the phone does not have: confirming cannot help", notInstalled.confirmable)

        val publicCa = UserCaTrust.inspect(OkHttpClient(), url, acceptsEverything) { emptyList() }!!
        assertTrue(publicCa.systemTrusted)
        assertFalse(publicCa.confirmable)

        assertEquals("the handshake is always ended before a request", 0, server.requestCount)
    }

    @Test fun inspectingAServerThatCannotBeReachedSaysNothing() = runBlocking {
        val port = java.net.ServerSocket(0).use { it.localPort }
        assertNull(UserCaTrust.inspect(OkHttpClient(), "https://localhost:$port", refusesEverything) { listOf(authority.certificate) })
        assertNull("no https address, nothing to inspect", UserCaTrust.inspect(OkHttpClient(), "not a url", refusesEverything) { emptyList() })
    }
}

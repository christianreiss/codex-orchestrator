package io.uggs.orchestrator.core.network

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.ConnectionPool
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.IOException
import java.security.KeyStore
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager
import javax.security.auth.x500.X500Principal

/** What a server presented in a handshake the app ended before sending anything ([UserCaTrust.inspect]). */
data class ServerTrust(
    /** The authority at the top of the presented chain, for display ("CN=…, O=…"). */
    val issuer: String,
    /** The phone's system store vouches for the chain. */
    val systemTrusted: Boolean,
    /** An authority the user installed on the phone vouches for the chain. */
    val userTrusted: Boolean,
) {
    /** Confirming trust in installed authorities would let the app reach the server, and nothing less would. */
    val confirmable: Boolean get() = !systemTrusted && userTrusted
}

/**
 * Trust in the certificate authorities the user installed on the phone, for one confirmed pairing only.
 *
 * The network security config trusts the system store alone, so a private CA is refused everywhere. A
 * pairing the user explicitly confirmed ([io.uggs.orchestrator.core.store.Connection.trustUserCa]) gets a
 * client that tries the system store first and then the user-installed authorities. Host name checks stay
 * OkHttp's own.
 */
object UserCaTrust {
    /**
     * Opens a TLS handshake with [server] only to look at its certificate chain, and always ends it before a request
     * is sent (no path, no token, no body leaves the phone). Null when no chain was presented: offline, not https, or a
     * failure before the certificate.
     */
    suspend fun inspect(
        base: OkHttpClient,
        server: String,
        system: X509TrustManager = systemTrustManager(),
        userCertificates: () -> List<X509Certificate> = ::installedUserCertificates,
    ): ServerTrust? = withContext(Dispatchers.IO) {
        val url = server.toHttpUrlOrNull()?.takeIf { it.isHttps } ?: return@withContext null
        val seen = AtomicReference<ServerTrust?>(null)
        val user = userCertificates()
        val recorder = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) = throw CertificateException("inspection only")
            override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
                val vouches = { manager: X509TrustManager -> runCatching { manager.checkServerTrusted(chain, authType) }.isSuccess }
                seen.set(ServerTrust(
                    issuer = chain.lastOrNull()?.issuerX500Principal?.getName(X500Principal.RFC1779).orEmpty(),
                    systemTrusted = vouches(system),
                    userTrusted = user.isNotEmpty() && vouches(userTrustManager(user)),
                ))
                throw CertificateException("inspection only")
            }
            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }
        val context = SSLContext.getInstance("TLS").apply { init(null, arrayOf<TrustManager>(recorder), null) }
        val client = base.newBuilder()
            .sslSocketFactory(context.socketFactory, recorder)
            .connectionPool(ConnectionPool())
            .retryOnConnectionFailure(false)
            .callTimeout(INSPECT_TIMEOUT_S, TimeUnit.SECONDS)
            .build()
        try {
            client.newCall(Request.Builder().url(url.newBuilder().encodedPath("/").query(null).build()).head().build()).execute().close()
        } catch (e: IOException) {
            // Expected: the handshake is ended in checkServerTrusted.
        } finally {
            client.connectionPool.evictAll()
        }
        seen.get()
    }

    private const val INSPECT_TIMEOUT_S = 10L

    /** [base] with the system store plus the user's own authorities ([userCertificates]). */
    fun clientWithUserCas(base: OkHttpClient, userCertificates: () -> List<X509Certificate> = ::installedUserCertificates): OkHttpClient {
        val manager = trustManager(systemTrustManager(), userCertificates())
        val context = SSLContext.getInstance("TLS").apply { init(null, arrayOf<TrustManager>(manager), null) }
        return base.newBuilder().sslSocketFactory(context.socketFactory, manager).build()
    }

    /** Accepts a chain the system store accepts, else one that [user] authorities vouch for. */
    fun trustManager(system: X509TrustManager, user: List<X509Certificate>): X509TrustManager {
        val userManager = user.takeIf { it.isNotEmpty() }?.let(::userTrustManager)
        return object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) = system.checkClientTrusted(chain, authType)

            override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
                try {
                    system.checkServerTrusted(chain, authType)
                } catch (e: CertificateException) {
                    if (userManager == null) throw e
                    userManager.checkServerTrusted(chain, authType)
                }
            }

            override fun getAcceptedIssuers(): Array<X509Certificate> = system.acceptedIssuers + user.toTypedArray()
        }
    }

    /** The platform's trust manager over [certificates] alone. */
    private fun userTrustManager(certificates: List<X509Certificate>): X509TrustManager {
        val store = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
            load(null)
            certificates.forEachIndexed { index, certificate -> setCertificateEntry("user-$index", certificate) }
        }
        return x509(TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(store) })
    }

    /** Authorities the user installed (aliases `user:` in Android's CA store); empty where there is none. */
    fun installedUserCertificates(): List<X509Certificate> = runCatching {
        val store = KeyStore.getInstance("AndroidCAStore").apply { load(null) }
        store.aliases().toList().filter { it.startsWith("user:") }.mapNotNull { store.getCertificate(it) as? X509Certificate }
    }.getOrDefault(emptyList())

    private fun systemTrustManager(): X509TrustManager =
        x509(TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(null as KeyStore?) })

    private fun x509(factory: TrustManagerFactory): X509TrustManager = factory.trustManagers.filterIsInstance<X509TrustManager>().first()
}

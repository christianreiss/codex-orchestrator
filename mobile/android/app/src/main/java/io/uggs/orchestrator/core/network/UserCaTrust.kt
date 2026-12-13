package io.uggs.orchestrator.core.network

import okhttp3.OkHttpClient
import java.security.KeyStore
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

/**
 * Trust in the certificate authorities the user installed on the phone, for one confirmed pairing only.
 *
 * The network security config trusts the system store alone, so a private CA is refused everywhere. A
 * pairing the user explicitly confirmed ([io.uggs.orchestrator.core.store.Connection.trustUserCa]) gets a
 * client that tries the system store first and then the user-installed authorities. Host name checks stay
 * OkHttp's own.
 */
object UserCaTrust {
    /** [base] with the system store plus the user's own authorities ([userCertificates]). */
    fun clientWithUserCas(base: OkHttpClient, userCertificates: () -> List<X509Certificate> = ::installedUserCertificates): OkHttpClient {
        val manager = trustManager(systemTrustManager(), userCertificates())
        val context = SSLContext.getInstance("TLS").apply { init(null, arrayOf<TrustManager>(manager), null) }
        return base.newBuilder().sslSocketFactory(context.socketFactory, manager).build()
    }

    /** Accepts a chain the system store accepts, else one that [user] authorities vouch for. */
    fun trustManager(system: X509TrustManager, user: List<X509Certificate>): X509TrustManager {
        val userManager = user.takeIf { it.isNotEmpty() }?.let { certificates ->
            val store = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
                load(null)
                certificates.forEachIndexed { index, certificate -> setCertificateEntry("user-$index", certificate) }
            }
            x509(TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(store) })
        }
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

    /** Authorities the user installed (aliases `user:` in Android's CA store); empty where there is none. */
    fun installedUserCertificates(): List<X509Certificate> = runCatching {
        val store = KeyStore.getInstance("AndroidCAStore").apply { load(null) }
        store.aliases().toList().filter { it.startsWith("user:") }.mapNotNull { store.getCertificate(it) as? X509Certificate }
    }.getOrDefault(emptyList())

    private fun systemTrustManager(): X509TrustManager =
        x509(TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(null as KeyStore?) })

    private fun x509(factory: TrustManagerFactory): X509TrustManager = factory.trustManagers.filterIsInstance<X509TrustManager>().first()
}

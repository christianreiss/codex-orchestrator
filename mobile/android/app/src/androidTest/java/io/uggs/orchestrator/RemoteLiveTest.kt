package io.uggs.orchestrator

import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.app.AppGraph
import io.uggs.orchestrator.app.MainActivity
import io.uggs.orchestrator.app.OrchestratorApp
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.Endpoints
import io.uggs.orchestrator.core.network.HttpClientFactory
import io.uggs.orchestrator.core.store.StoredConnection
import io.uggs.orchestrator.data.RefreshReason
import io.uggs.orchestrator.feature.pairing.PairingCode
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.tls.HandshakeCertificates
import org.junit.Assert
import org.junit.Assume
import org.junit.Ignore
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate

/** Explicit opt-in acceptance tests against a real server; skipped without their instrumentation arguments. */
@RunWith(AndroidJUnit4::class)
class RemoteLiveTest {
    @get:Rule val compose = createEmptyComposeRule()

    /**
     * A disposable local owner verifies pairing through the UI, the registered host, the one-use code and the
     * revoke (`-e loopbackPairingFile <name>.json`, written to the app's files dir: `pairing`, `certificate`, `host`).
     */
    @Test fun loopbackPairingShowsRegisteredHostAndRevokesDevice() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val name = InstrumentationRegistry.getArguments().getString("loopbackPairingFile")
        Assume.assumeTrue("Requires an isolated API and one-use loopback pairing", name != null)
        require(name!!.matches(Regex("[a-zA-Z0-9_-]+\\.json")))
        val context = instrumentation.targetContext
        val app = OrchestratorApp.from(context)
        val fixture = try {
            context.openFileInput(name).bufferedReader().use { kotlinx.serialization.json.Json.parseToJsonElement(it.readText()).jsonObject }
        } finally { context.deleteFile(name) }
        val code = fixture.getValue("pairing").toString()
        val pairing = PairingCode.parse(code)
        require(java.net.URI(pairing.server).host == "localhost")
        val cert = fixture.getValue("certificate").jsonPrimitive.content.byteInputStream().use {
            CertificateFactory.getInstance("X.509").generateCertificate(it) as X509Certificate
        }
        val trust = HandshakeCertificates.Builder().addTrustedCertificate(cert).build()
        val original = AppGraph.networkFactory
        AppGraph.networkFactory = HttpClientFactory { HttpClientFactory.Default.create().newBuilder().sslSocketFactory(trust.sslSocketFactory(), trust.trustManager).build() }
        instrumentation.runOnMainSync { app.replaceGraph() }
        val graph = app.graph
        check(graph.connectionStore.load() !is StoredConnection.Paired) { "Use an unpaired test device" }
        try {
            ActivityScenario.launch(MainActivity::class.java).use {
                compose.onNodeWithTag("pair-enter-code").performClick()
                compose.onNodeWithTag("pair-code-field").performTextReplacement(code)
                compose.onNodeWithTag("pair-continue").performClick()
                compose.onNodeWithTag("pair-connect").performClick()
                compose.waitUntil(30_000) {
                    compose.onAllNodes(hasTestTag("pair-not-now")).fetchSemanticsNodes().isNotEmpty() ||
                        compose.onAllNodes(hasTestTag("screen-inbox")).fetchSemanticsNodes().isNotEmpty() ||
                        compose.onAllNodes(hasTestTag("screen-hosts")).fetchSemanticsNodes().isNotEmpty()
                }
                if (compose.onAllNodes(hasTestTag("pair-not-now")).fetchSemanticsNodes().isNotEmpty()) compose.onNodeWithTag("pair-not-now").performClick()
                compose.waitUntil(30_000) { graph.session.value?.me?.me?.value?.data != null }
                val session = requireNotNull(graph.session.value)
                // The Hosts screen is AN4's; the registered host is checked through the same repository it reads.
                runBlocking { session.hosts.refresh(RefreshReason.Pull) }
                val hosts = session.hosts.hosts.value.data?.snapshot?.hosts.orEmpty()
                val expected = fixture.getValue("host").jsonPrimitive.content
                Assert.assertTrue("registered host $expected", hosts.any { it.fqdn == expected || it.shortName == expected })
                runBlocking {
                    val replay = graph.pairing.pair(pairing.server, pairing.token, "Pairing replay")
                    Assert.assertEquals("pairing_invalid", (replay as? ApiResult.Err)?.error?.errorCode)
                    session.api.delete(Endpoints.DEVICE, JsonObject.serializer())
                    val rejected = ApiClient(session.connection.server, session.connection.token, graph.http).get(Endpoints.ME, Me.serializer())
                    Assert.assertEquals(401, (rejected as? ApiResult.Err)?.error?.httpStatus)
                }
            }
        } finally {
            (graph.connectionStore.load() as? StoredConnection.Paired)?.connection?.let { connection ->
                runBlocking { runCatching { ApiClient(connection.server, connection.token, graph.http).delete(Endpoints.DEVICE, JsonObject.serializer()) } }
            }
            graph.connectionStore.clear()
            AppGraph.networkFactory = original
            instrumentation.runOnMainSync { app.replaceGraph() }
        }
    }

    /**
     * Mapped to AN2 (PLAN §4.2): start a daemon agent from Hosts, send a follow-up from the conversation and check
     * the native transcript continues. It needs the new Start sheet (AN4) and composer (AN2), which replace the
     * 0.x tags this test drove; AN2 rewrites it on the same `-e livePairingPath` gate.
     */
    @Ignore("AN2 rewrites this against the 1.0 Start sheet and composer")
    @Test fun contactAndFollowupUseTheSameNativeTranscript() {
        Assume.assumeTrue(InstrumentationRegistry.getArguments().getString("livePairingPath") != null)
    }
}

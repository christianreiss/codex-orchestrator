package io.uggs.orchestrator

import android.Manifest
import android.content.Intent
import android.net.Uri
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.app.MainActivity
import io.uggs.orchestrator.harness.CompanionTestServer
import io.uggs.orchestrator.harness.Fixtures
import io.uggs.orchestrator.harness.screenshot
import io.uggs.orchestrator.harness.waitForTag
import io.uggs.orchestrator.navigation.Destination
import io.uggs.orchestrator.navigation.NavigationKind
import io.uggs.orchestrator.navigation.ShellFrame
import io.uggs.orchestrator.ui.components.LinkBanner
import io.uggs.orchestrator.ui.components.LinkBannerState
import io.uggs.orchestrator.ui.theme.OrchestratorTheme
import io.uggs.orchestrator.ui.theme.Space
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert
import org.junit.Assume
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The shell (AN0b): destinations and gating, cold start, the link banner, "Server update needed",
 * the revoke flow and deep links. Carries the 0.x cold-start, connection-status and Firebase cases.
 */
@RunWith(AndroidJUnit4::class)
class ShellUiTest {
    @get:Rule(order = 0) val server = CompanionTestServer()
    @get:Rule(order = 1) val compose = createEmptyComposeRule()
    private var scenario: ActivityScenario<MainActivity>? = null
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    @Before fun permissions() {
        if (android.os.Build.VERSION.SDK_INT >= 33) InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
    }

    @After fun close() { scenario?.close() }

    private fun launch(link: String? = null) {
        scenario = if (link == null) ActivityScenario.launch(MainActivity::class.java)
        else ActivityScenario.launch(Intent(Intent.ACTION_VIEW, Uri.parse(link)).setClass(context, MainActivity::class.java))
    }

    private fun waitFor(tag: String, timeout: Long = 15_000) = compose.waitForTag(tag, timeout)
    private fun exists(tag: String) = compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty()

    @Test fun fiveDestinationsShowTheirPagesAndKeepTheirTabs() {
        server.seedPairing()
        launch()
        waitFor("screen-overview")
        listOf("nav-overview", "nav-inbox", "nav-quotas", "nav-hosts", "nav-settings").forEach { compose.onNodeWithTag(it).assertExists() }
        compose.onNodeWithTag("nav-inbox").performClick()
        waitFor("screen-inbox")
        // With nothing listed the page shows its empty state.
        waitFor("inbox-empty")
        compose.screenshot("shell-inbox")
        compose.onNodeWithTag("nav-quotas").performClick()
        waitFor("screen-quotas")
        compose.screenshot("shell-quotas")
        compose.onNodeWithTag("nav-hosts").performClick()
        waitFor("screen-hosts")
        compose.onNodeWithTag("nav-settings").performClick()
        waitFor("screen-settings")
        compose.onNodeWithTag("nav-inbox").performClick()
        waitFor("screen-inbox")
    }

    @Test fun missingCapabilitiesHideDestinationsAndGateRoutes() {
        server.me = Fixtures.read("shell/me-reader.json")
        server.seedPairing()
        launch()
        waitFor("screen-overview")
        // What this device may not see has no place in the navigation.
        listOf("nav-quotas", "nav-hosts").forEach { Assert.assertFalse(it, exists(it)) }
        listOf("nav-overview", "nav-inbox", "nav-settings").forEach { Assert.assertTrue(it, exists(it)) }
        compose.onNodeWithTag("nav-inbox").performClick()
        waitFor("screen-inbox")
        Assert.assertFalse("no start button without spawn rights", exists("start-agent"))
        compose.screenshot("shell-few-destinations")
        scenario?.close()
        launch("orchestrator://quotas")
        waitFor("screen-not-available")
        compose.screenshot("shell-not-available")
        compose.onNodeWithText(context.getString(R.string.not_available_home)).performClick()
        waitFor("screen-overview")
    }

    @Test fun coldStartShowsConnectingUntilTheAuthorizedSnapshotArrives() {
        server.holdMe.set(true)
        server.seedPairing()
        launch()
        try {
            waitFor("screen-startup")
            compose.waitUntil(10_000) { server.requests("GET", "/me").isNotEmpty() }
            Assert.assertFalse("nothing gated before /me", exists("screen-overview"))
            Assert.assertFalse(exists("nav-inbox"))
            compose.screenshot("startup-connecting")
        } finally { server.holdMe.set(false) }
        waitFor("screen-overview")
        Assert.assertFalse(exists("screen-startup"))
    }

    @Test fun failedColdStartShowsRetryAndRecoversWithoutPairingAgain() {
        server.available.set(false)
        server.seedPairing()
        launch()
        try {
            waitFor("screen-startup")
            waitFor("link-banner", 20_000)
            compose.onNode(hasText(context.getString(R.string.action_retry)) and hasAnyAncestorTag("link-banner")).assertExists()
            Assert.assertFalse(exists("screen-overview"))
            compose.screenshot("startup-reconnecting")
        } finally { server.available.set(true) }
        // Once the server is back the app may reconnect on its own and drop the banner before this click lands: both
        // ways are the recovery under test, so a Retry that is already gone is not a failure.
        runCatching { compose.onNode(hasText(context.getString(R.string.action_retry)) and hasAnyAncestorTag("link-banner")).performClick() }
        waitFor("screen-overview", 20_000)
        Assert.assertFalse("the pairing was kept", exists("pairing-welcome"))
    }

    @Test fun connectedServerStatusIsOnlyInConnectionDetails() {
        server.seedPairing()
        launch()
        waitFor("screen-overview")
        compose.waitUntil(10_000) { server.liveOpen() }
        compose.waitForIdle()
        Assert.assertFalse("a live link shows no banner", exists("link-banner"))
        compose.onNodeWithTag("nav-settings").performClick()
        waitFor("screen-settings")
        compose.onNode(hasText("localhost") and hasAnyAncestorTag("settings-server")).assertExists()
    }

    @Test fun anOldServerShowsServerUpdateNeeded() {
        server.me = Fixtures.read("shell/me-old.json")
        server.seedPairing()
        launch()
        waitFor("screen-server-update")
        compose.onNodeWithText(context.getString(R.string.server_update_title)).assertExists()
        Assert.assertFalse(exists("screen-overview"))
        compose.screenshot("server-update-needed")
    }

    @Test fun anUnverifiedDeviceKeepsItsPairingAndOffersRetry() {
        server.respond("GET", "/me") { CompanionTestServer.error(401, "unauthorized") }
        server.seedPairing()
        launch()
        waitFor("screen-startup")
        waitFor("startup-failed", 15_000)
        compose.onNodeWithText(context.getString(R.string.startup_unverified_title)).assertExists()
        // One failure state: no connecting spinner and no second error strip above it.
        Assert.assertFalse("no banner over the failure state", exists("link-banner"))
        Assert.assertFalse(exists("pairing-welcome"))
        compose.screenshot("startup-unverified")
    }

    @Test fun aRevokedDeviceReturnsToPairingWithTheReason() {
        server.respond("GET", "/me") { CompanionTestServer.error(401, "device_revoked") }
        server.seedPairing()
        launch()
        waitFor("pairing-welcome", 20_000)
        compose.onNodeWithText(context.getString(R.string.pair_notice_revoked)).assertExists()
        compose.screenshot("pairing-revoked")
    }

    @Test fun deepLinkRoutesAreRegistered() {
        server.seedPairing()
        launch("orchestrator://settings")
        waitFor("screen-settings")
        scenario?.close()
        launch("orchestrator://chat/3f1c2d4e-0000-4000-8000-123456789abc")
        waitFor("screen-conversation")
        scenario?.close()
        launch("orchestrator://approval/42")
        waitFor("sheet-approval")
        compose.screenshot("shell-approval-sheet")
        scenario?.close()
        launch("orchestrator://start?host=web01")
        waitFor("sheet-start")
        scenario?.close()
        launch("orchestrator://search?q=deploy")
        waitFor("screen-search")
    }

    /** Where the navigation stays beside a page, a tab leads to its own page, not back to what lies above it. */
    @Test fun aTabLeadsToItsPageFromAChatAboveIt() {
        server.seedPairing()
        launch("orchestrator://chat/3f1c2d4e-0000-4000-8000-123456789abc")
        waitFor("screen-conversation")
        Assume.assumeTrue("a phone hides the navigation on a page", exists("nav-overview"))
        compose.onNodeWithTag("nav-overview").performClick()
        waitFor("screen-overview")
        Assert.assertFalse(exists("screen-conversation"))
        scenario?.close()
        launch("orchestrator://chat/3f1c2d4e-0000-4000-8000-123456789abc")
        waitFor("screen-conversation")
        compose.onNodeWithTag("nav-inbox").performClick()
        waitFor("screen-inbox")
    }

    /** A phone on its side is lower than the rail: every entry can still be reached. */
    @Test fun theRailScrollsInALowWindow() {
        server.seedPairing()
        launch()
        waitFor("screen-overview")
        val opened = java.util.concurrent.atomic.AtomicReference<Destination>()
        scenario!!.onActivity { activity ->
            activity.setContent {
                OrchestratorTheme {
                    Box(Modifier.fillMaxWidth().height(300.dp)) {
                        ShellFrame(Destination.entries, Destination.Overview, emptyMap(), NavigationKind.Rail, wide = true, onOpen = opened::set) { Box(Modifier.fillMaxSize()) }
                    }
                }
            }
        }
        waitFor("nav-rail")
        compose.onNodeWithTag("nav-settings").performScrollTo().assertIsDisplayed().performClick()
        compose.waitUntil(5_000) { opened.get() == Destination.Settings }
        compose.screenshot("shell-rail-low")
    }

    @Test fun linkBannerShowsEveryState() {
        server.seedPairing()
        launch()
        waitFor("screen-overview")
        val states = listOf(LinkBannerState.Connecting, LinkBannerState.Reconnecting(1_764_424_920_000), LinkBannerState.Reconnecting(null), LinkBannerState.Offline,
            LinkBannerState.Unverified, LinkBannerState.ServiceDisabled, LinkBannerState.ServerUpdateNeeded, LinkBannerState.Revoked)
        scenario!!.onActivity { activity ->
            activity.setContent {
                OrchestratorTheme {
                    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.surface) {
                        Column(Modifier.safeDrawingPadding(), verticalArrangement = Arrangement.spacedBy(Space.s2)) { states.forEach { LinkBanner(it, {}) } }
                    }
                }
            }
        }
        compose.waitUntil(5_000) { compose.onAllNodesWithTag("link-banner").fetchSemanticsNodes().size == states.size }
        listOf(R.string.link_connecting, R.string.link_reconnecting, R.string.link_offline, R.string.link_unverified, R.string.link_service_disabled,
            R.string.server_update_title, R.string.link_revoked).forEach { compose.onNodeWithText(context.getString(it)).assertExists() }
        compose.screenshot("link-banners")
    }

    @Test fun firebaseRegistersWithSelectedProject() {
        Assume.assumeTrue("Run with -e firebase true and the supplied config on the emulator", InstrumentationRegistry.getArguments().getString("firebase") == "true")
        val raw = io.uggs.orchestrator.harness.DisplayRule.shell("cat /data/local/tmp/companion-google-services.json")
        val config = Json.parseToJsonElement(raw).jsonObject
        val client = config.getValue("client").jsonArray.map { it.jsonObject }.first {
            it["client_info"]!!.jsonObject["android_client_info"]!!.jsonObject["package_name"]!!.jsonPrimitive.content == context.packageName
        }
        val project = config.getValue("project_info").jsonObject
        val firebase = JsonObject(mapOf(
            "project_id" to project.getValue("project_id"),
            "sender_id" to project.getValue("project_number"),
            "app_id" to client.getValue("client_info").jsonObject.getValue("mobilesdk_app_id"),
            "api_key" to JsonPrimitive(client.getValue("api_key").jsonArray[0].jsonObject.getValue("current_key").jsonPrimitive.content),
        ))
        server.seedPairing(firebase)
        launch()
        compose.waitUntil(60_000) { server.requests("PATCH", "/device").any { "fcm_token" in it.body } }
        val body = Json.parseToJsonElement(server.requests("PATCH", "/device").first { "fcm_token" in it.body }.body).jsonObject
        Assert.assertTrue(body.getValue("fcm_token").jsonPrimitive.content.length > 30)
    }

    private fun hasAnyAncestorTag(tag: String) = androidx.compose.ui.test.hasAnyAncestor(hasTestTag(tag))
}

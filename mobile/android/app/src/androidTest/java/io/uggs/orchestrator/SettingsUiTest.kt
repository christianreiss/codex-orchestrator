package io.uggs.orchestrator

import android.Manifest
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTextReplacement
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.app.MainActivity
import io.uggs.orchestrator.app.OrchestratorApp
import io.uggs.orchestrator.core.store.StoredConnection
import io.uggs.orchestrator.harness.CompanionTestServer
import io.uggs.orchestrator.harness.Fixtures
import io.uggs.orchestrator.harness.screenshot
import io.uggs.orchestrator.harness.waitForTag
import io.uggs.orchestrator.ui.theme.Appearance
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Settings (AN0b): sign-out local first, notifications, theme, Report a problem, dictation. */
@RunWith(AndroidJUnit4::class)
class SettingsUiTest {
    @get:Rule(order = 0) val server = CompanionTestServer()
    @get:Rule(order = 1) val compose = createEmptyComposeRule()
    private var scenario: ActivityScenario<MainActivity>? = null
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private val graph get() = OrchestratorApp.from(context).graph

    @Before fun permissions() {
        if (android.os.Build.VERSION.SDK_INT >= 33) InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
    }

    @After fun close() {
        graph.preferences.setAppearance(Appearance.System)
        scenario?.close()
    }

    private fun waitFor(tag: String, timeout: Long = 15_000) = compose.waitForTag(tag, timeout)

    private fun openSettings() {
        server.seedPairing()
        scenario = ActivityScenario.launch(MainActivity::class.java)
        waitFor("nav-settings")
        compose.onNodeWithTag("nav-settings").performClick()
        waitFor("screen-settings")
        compose.waitUntil(10_000) { compose.onAllNodes(hasText("Chris", substring = true)).fetchSemanticsNodes().isNotEmpty() }
    }

    private fun scrollTo(tag: String) {
        compose.onNode(hasAnyAncestor(hasTestTag("screen-settings")) and androidx.compose.ui.test.hasScrollAction()).performScrollToNode(hasTestTag(tag))
    }

    @Test fun serverAndDeviceFactsAreShownInPlainWords() {
        openSettings()
        compose.onNode(hasText("localhost") and hasAnyAncestor(hasTestTag("settings-server"))).assertExists()
        compose.screenshot("settings-top")
        // What this device may do is one line; the list of rights opens on a tap.
        scrollTo("settings-permissions")
        compose.onNodeWithText(context.getString(R.string.permission_approve_access), substring = true).assertDoesNotExist()
        compose.onNodeWithTag("settings-permissions").performClick()
        waitFor("settings-permission-list")
        compose.onNodeWithText(context.getString(R.string.permission_approve_access), substring = true).assertExists()
        compose.screenshot("settings-permissions-open")
        scrollTo("settings-sign-out")
        compose.screenshot("settings-bottom")
    }

    @Test fun signOutIsLocalFirst() {
        // The revoke is never answered while the UI is checked: the pairing must be gone already.
        val release = CountDownLatch(1)
        server.respond("DELETE", "/device") { release.await(20, TimeUnit.SECONDS); CompanionTestServer.ok("{}") }
        openSettings()
        scrollTo("settings-sign-out")
        compose.onNodeWithTag("settings-sign-out").performClick()
        compose.screenshot("settings-sign-out-confirm")
        compose.onNode(hasText(context.getString(R.string.settings_sign_out)) and hasAnyAncestor(androidx.compose.ui.test.isDialog())).performClick()
        waitFor("pairing-welcome", 5_000)
        Assert.assertTrue("the pairing is removed before the server answers", graph.connectionStore.load() !is StoredConnection.Paired)
        Assert.assertNull(graph.session.value)
        release.countDown()
        compose.waitUntil(15_000) { server.requests("DELETE", "/device").isNotEmpty() }
    }

    @Test fun theNotificationSwitchPatchesTheDeviceAndHealthIsShown() {
        openSettings()
        // At font scale 2.0 the health row is below the fold of the lazy list.
        scrollTo("settings-notification-health")
        compose.onNodeWithTag("settings-notification-health").assertExists()
        compose.onNodeWithText(context.getString(R.string.settings_notifications_healthy)).assertExists()
        scrollTo("settings-notifications")
        compose.onNodeWithTag("settings-notifications").performClick()
        compose.waitUntil(10_000) { server.requests("PATCH", "/device").any { "notifications" in it.body } }
        val body = Json.parseToJsonElement(server.requests("PATCH", "/device").first { "notifications" in it.body }.body).jsonObject
        Assert.assertFalse(body.getValue("notifications").jsonPrimitive.boolean)
    }

    @Test fun theThemeSwitchAppliesAtOnce() {
        openSettings()
        scrollTo("settings-theme")
        compose.onNodeWithTag("theme-dark").performClick()
        compose.waitUntil(5_000) { graph.preferences.appearance.value == Appearance.Dark }
        scrollTo("settings-theme")
        compose.screenshot("settings-dark-switched")
        compose.onNodeWithTag("theme-light").performClick()
        compose.waitUntil(5_000) { graph.preferences.appearance.value == Appearance.Light }
    }

    @Test fun reportAProblemSendsTheStrictFeedbackBody() {
        server.on("POST", "/feedback") { """{"feedback":{"id":7,"status":"open","title":"Broken","component":"android"}}""" }
        openSettings()
        scrollTo("settings-feedback")
        compose.onNodeWithTag("settings-feedback").performClick()
        waitFor("feedback-sheet")
        compose.onNodeWithTag("feedback-title").performTextReplacement("Broken")
        compose.onNodeWithTag("feedback-body").performTextReplacement("The banner stays after reconnecting.")
        compose.screenshot("settings-feedback-sheet")
        compose.onNodeWithTag("feedback-send").performClick()
        compose.waitUntil(15_000) { server.requests("POST", "/feedback").isNotEmpty() }
        val body = Json.parseToJsonElement(server.requests("POST", "/feedback").first().body).jsonObject
        Assert.assertEquals(setOf("client_request_id", "type", "title", "description", "component"), body.keys)
        Assert.assertEquals("bug", body.getValue("type").jsonPrimitive.content)
        Assert.assertEquals("android", body.getValue("component").jsonPrimitive.content)
        compose.waitUntil(10_000) { compose.onAllNodes(hasText(context.getString(R.string.settings_feedback_sent))).fetchSemanticsNodes().isNotEmpty() }
    }

    @Test fun reportingNeedsTheFeedbackCapability() {
        server.me = Fixtures.read("shell/me-operator.json").replace("\"feedback.manage\"", "\"admin.read\"")
        openSettings()
        scrollTo("settings-feedback")
        compose.onNodeWithText(context.getString(R.string.settings_feedback_no_permission)).assertExists()
    }

    @Test fun dictationIsNotSetUpWhenTheServerNamesNoService() {
        openSettings()
        scrollTo("settings-dictation")
        compose.onNodeWithText(context.getString(R.string.settings_dictation_not_configured)).assertExists()
        compose.onNodeWithTag("settings-dictation-test").assertDoesNotExist()
    }

    @Test fun dictationShowsItsStatusAndCanBeTested() {
        // An address the server names that cannot be reached from here: the status says so.
        server.me = server.me.replaceFirst("{", "{\"dictation_url\":\"https://voice.invalid\",")
        openSettings()
        scrollTo("settings-dictation")
        compose.onNodeWithTag("settings-dictation-test").performClick()
        val words = listOf(R.string.settings_dictation_available, R.string.settings_dictation_home_only, R.string.settings_dictation_busy).map(context::getString)
        compose.waitUntil(15_000) { words.any { compose.onAllNodes(hasText(it)).fetchSemanticsNodes().isNotEmpty() } }
        compose.screenshot("settings-dictation")
    }

}

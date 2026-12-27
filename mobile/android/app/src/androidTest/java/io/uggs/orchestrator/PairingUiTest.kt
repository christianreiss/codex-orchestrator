package io.uggs.orchestrator

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import androidx.activity.compose.LocalActivityResultRegistryOwner
import androidx.activity.compose.setContent
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.ActivityResultRegistryOwner
import androidx.activity.result.contract.ActivityResultContract
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import androidx.core.app.ActivityOptionsCompat
import androidx.core.content.ContextCompat
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.google.zxing.client.android.Intents
import io.uggs.orchestrator.app.MainActivity
import io.uggs.orchestrator.app.OrchestratorApp
import io.uggs.orchestrator.core.store.StoredConnection
import io.uggs.orchestrator.harness.CompanionTestServer
import io.uggs.orchestrator.harness.screenshot
import io.uggs.orchestrator.harness.waitForTag
import io.uggs.orchestrator.navigation.AppRoot
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** Pairing (AN0b): enter code, scan, expired code, bad text, the notification step. */
@RunWith(AndroidJUnit4::class)
class PairingUiTest {
    @get:Rule(order = 0) val server = CompanionTestServer()
    @get:Rule(order = 1) val compose = createEmptyComposeRule()
    private var scenario: ActivityScenario<MainActivity>? = null
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    @After fun close() { scenario?.close() }

    private fun waitFor(tag: String, timeout: Long = 15_000) = compose.waitForTag(tag, timeout)
    private fun exists(tag: String) = compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty()

    /** Pass the notification step: shown when the permission is missing (API 33+), skipped otherwise. */
    private fun finishNotificationStep() {
        val needsAsk = android.os.Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        if (needsAsk) {
            waitFor("pairing-notifications")
            compose.screenshot("pairing-notifications")
            compose.onNodeWithTag("pair-not-now").performClick()
        }
        waitFor("screen-overview", 20_000)
    }

    @Test fun anEnteredCodePairsNamesTheDeviceAndOpensTheApp() {
        scenario = ActivityScenario.launch(MainActivity::class.java)
        waitFor("pairing-welcome")
        compose.screenshot("pairing-welcome")
        compose.onNodeWithTag("pair-enter-code").performClick()
        waitFor("pairing-code")
        compose.onNodeWithTag("pair-code-field").performTextReplacement(server.pairingCode())
        // The JSON is still accepted, but once pasted it is masked: neither the token nor the raw JSON is drawn.
        val shown = compose.onNodeWithTag("pair-code-field").fetchSemanticsNode().config[SemanticsProperties.EditableText].text
        Assert.assertTrue("masked: $shown", shown.isNotEmpty() && shown.all { it == '•' })
        compose.screenshot("pairing-code")
        compose.onNodeWithTag("pair-continue").performClick()
        waitFor("pairing-confirm")
        compose.onNodeWithText("localhost").assertExists()
        compose.onNodeWithTag("pair-device-name").performTextReplacement("Test phone")
        compose.screenshot("pairing-confirm")
        compose.onNodeWithTag("pair-connect").performClick()
        finishNotificationStep()
        val pair = server.requests("POST", "/pair").single()
        val body = Json.parseToJsonElement(pair.body).jsonObject
        Assert.assertEquals("b".repeat(64), body.getValue("token").jsonPrimitive.content)
        Assert.assertEquals("Test phone", body.getValue("name").jsonPrimitive.content)
        val stored = OrchestratorApp.from(context).graph.connectionStore.load() as StoredConnection.Paired
        Assert.assertEquals(server.deviceId, stored.connection.deviceId)
        Assert.assertEquals("Test phone", OrchestratorApp.from(context).graph.preferences.deviceName(server.deviceId))
    }

    @Test fun aScannedCodeGoesStraightToConfirm() {
        val code = server.pairingCode()
        scenario = ActivityScenario.launch(MainActivity::class.java)
        val graph = OrchestratorApp.from(context).graph
        // The scanner activity is replaced by a registry that answers the scan contract with the code.
        val registry = object : ActivityResultRegistry() {
            override fun <I, O> onLaunch(requestCode: Int, contract: ActivityResultContract<I, O>, input: I, options: ActivityOptionsCompat?) {
                dispatchResult(requestCode, Activity.RESULT_OK, Intent().putExtra(Intents.Scan.RESULT, code))
            }
        }
        val owner = object : ActivityResultRegistryOwner { override val activityResultRegistry = registry }
        scenario!!.onActivity { activity ->
            activity.setContent { CompositionLocalProvider(LocalActivityResultRegistryOwner provides owner) { AppRoot(graph, null) {} } }
        }
        waitFor("pairing-welcome")
        compose.onNodeWithTag("pair-scan").performClick()
        waitFor("pairing-confirm")
        compose.onNodeWithText("localhost").assertExists()
    }

    @Test fun anExpiredCodeSaysSoAndStaysOnConfirm() {
        server.respond("POST", "/pair") { CompanionTestServer.error(400, "pairing_invalid", "Pairing token is invalid or expired") }
        scenario = ActivityScenario.launch(MainActivity::class.java)
        waitFor("pairing-welcome")
        compose.onNodeWithTag("pair-enter-code").performClick()
        compose.onNodeWithTag("pair-code-field").performTextReplacement(server.pairingCode())
        compose.onNodeWithTag("pair-continue").performClick()
        waitFor("pairing-confirm")
        compose.onNodeWithTag("pair-connect").performClick()
        compose.waitUntil(15_000) { compose.onAllNodes(androidx.compose.ui.test.hasText(context.getString(R.string.pair_error_expired))).fetchSemanticsNodes().isNotEmpty() }
        Assert.assertTrue(exists("pairing-confirm"))
        Assert.assertTrue(OrchestratorApp.from(context).graph.connectionStore.load() !is StoredConnection.Paired)
        compose.screenshot("pairing-expired")
    }

    /** Pairs with a code the server refuses and waits for the error on Confirm. */
    private fun refusedConfirm(status: Int, code: String) {
        server.respond("POST", "/pair") { CompanionTestServer.error(status, code, "refused") }
        scenario = ActivityScenario.launch(MainActivity::class.java)
        waitFor("pairing-welcome")
        compose.onNodeWithTag("pair-enter-code").performClick()
        compose.onNodeWithTag("pair-code-field").performTextReplacement(server.pairingCode())
        compose.onNodeWithTag("pair-continue").performClick()
        waitFor("pairing-confirm")
        compose.onNodeWithTag("pair-connect").performClick()
        waitFor("pair-notice")
    }

    // FR-16: an expired, used or revoked code is not a dead end.
    @Test fun anExpiredCodeOffersScanAndEnterInsteadOfAnotherConnect() {
        refusedConfirm(400, "pairing_invalid")
        waitFor("pair-new-scan")
        compose.onNodeWithTag("pair-new-code").assertExists()
        compose.onNodeWithTag("pair-new-where").assertExists()
        compose.onNodeWithText(context.getString(R.string.pair_new_code_where)).assertExists()
        Assert.assertFalse("a code that was refused is not tried again", exists("pair-connect"))
        compose.screenshot("pairing-expired-actions")
        compose.onNodeWithTag("pair-new-code").performClick()
        waitFor("pair-code-field")
        compose.onNodeWithTag("pair-continue").assertIsNotEnabled()
        Assert.assertEquals(1, server.requests("POST", "/pair").size)
    }

    @Test fun aRevokedCodeOffersTheSameWayOut() {
        refusedConfirm(403, "forbidden")
        waitFor("pair-new-scan")
        compose.onNodeWithTag("pair-new-code").assertExists()
        compose.onNodeWithText(context.getString(R.string.pair_new_code_where)).assertExists()
        Assert.assertFalse(exists("pair-connect"))
    }

    @Test fun aNetworkFailureKeepsConnectAndOffersNoNewCode() {
        server.respond("POST", "/pair") { CompanionTestServer.error(500, "internal", "boom") }
        scenario = ActivityScenario.launch(MainActivity::class.java)
        waitFor("pairing-welcome")
        compose.onNodeWithTag("pair-enter-code").performClick()
        compose.onNodeWithTag("pair-code-field").performTextReplacement(server.pairingCode())
        compose.onNodeWithTag("pair-continue").performClick()
        waitFor("pairing-confirm")
        compose.onNodeWithTag("pair-connect").performClick()
        waitFor("pair-notice")
        Assert.assertTrue(exists("pair-connect"))
        Assert.assertFalse(exists("pair-new-scan"))
    }

    @Test fun scanNewCodeAfterAnExpiredCodeReachesConfirmWithTheFreshCode() {
        val code = server.pairingCode()
        server.respond("POST", "/pair") { CompanionTestServer.error(400, "pairing_invalid", "Pairing token is invalid or expired") }
        scenario = ActivityScenario.launch(MainActivity::class.java)
        val graph = OrchestratorApp.from(context).graph
        val registry = object : ActivityResultRegistry() {
            override fun <I, O> onLaunch(requestCode: Int, contract: ActivityResultContract<I, O>, input: I, options: ActivityOptionsCompat?) {
                dispatchResult(requestCode, Activity.RESULT_OK, Intent().putExtra(Intents.Scan.RESULT, code))
            }
        }
        val owner = object : ActivityResultRegistryOwner { override val activityResultRegistry = registry }
        scenario!!.onActivity { activity ->
            activity.setContent { CompositionLocalProvider(LocalActivityResultRegistryOwner provides owner) { AppRoot(graph, null) {} } }
        }
        waitFor("pairing-welcome")
        compose.onNodeWithTag("pair-scan").performClick()
        waitFor("pairing-confirm")
        compose.onNodeWithTag("pair-connect").performClick()
        waitFor("pair-new-scan")
        compose.onNodeWithTag("pair-new-scan").performClick()
        // The scan answers with a code again: Confirm is shown fresh, without the old error.
        compose.waitUntil(10_000) { !exists("pair-notice") && exists("pair-connect") }
    }

    @Test fun textThatIsNotACodeIsExplainedAndBackReturnsToWelcome() {
        scenario = ActivityScenario.launch(MainActivity::class.java)
        waitFor("pairing-welcome")
        compose.onNodeWithTag("pair-enter-code").performClick()
        compose.onNodeWithTag("pair-code-field").performTextReplacement("hello there")
        compose.onNodeWithTag("pair-continue").performClick()
        compose.onNodeWithText(context.getString(R.string.pair_code_not_a_code)).assertExists()
        compose.onNodeWithTag("pair-code-field").performTextReplacement(server.pairingCode().replace("https://", "http://"))
        compose.onNodeWithTag("pair-continue").performClick()
        compose.onNodeWithText(context.getString(R.string.pair_code_unsafe_server)).assertExists()
        compose.screenshot("pairing-code-error")
        compose.onNodeWithTag("back").performClick()
        waitFor("pairing-welcome")
        Assert.assertTrue(server.requests("POST", "/pair").isEmpty())
        Assert.assertFalse(exists("pairing-code") && compose.onAllNodes(hasTestTag("pair-code-field")).fetchSemanticsNodes().isNotEmpty())
    }
}

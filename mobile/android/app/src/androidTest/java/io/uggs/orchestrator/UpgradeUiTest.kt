package io.uggs.orchestrator

import android.Manifest
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.app.MainActivity
import io.uggs.orchestrator.core.store.StoredConnection
import io.uggs.orchestrator.harness.CompanionTestServer
import io.uggs.orchestrator.harness.screenshot
import org.junit.Assert
import org.junit.Assume
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Manual upgrade check (PLAN §4.2 AN0b), gated by `-e upgradeFrom0102 true`: a 0.10.2 install paired with
 * `https://localhost:47123` was updated in place (`adb install -r`). The 1.0 app must read that pairing,
 * open the session against the same server and show the app, never the pairing flow. It does not seed.
 */
@RunWith(AndroidJUnit4::class)
class UpgradeUiTest {
    private val gated = InstrumentationRegistry.getArguments().getString("upgradeFrom0102") == "true"
    @get:Rule(order = 0) val server = CompanionTestServer(port = if (gated) PORT else 0, keepPairing = gated)
    @get:Rule(order = 1) val compose = createEmptyComposeRule()

    @Test fun aPairingFrom0102SurvivesTheUpgrade() {
        Assume.assumeTrue("Run after installing over a paired 0.10.2 build", gated)
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        if (android.os.Build.VERSION.SDK_INT >= 33) InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
        val stored = server.graph.connectionStore.load()
        Assert.assertTrue("0.10.2 pairing readable: $stored", stored is StoredConnection.Paired)
        Assert.assertEquals(server.url, (stored as StoredConnection.Paired).connection.server)
        Assert.assertEquals(server.deviceId, stored.connection.deviceId)
        ActivityScenario.launch(MainActivity::class.java).use {
            compose.waitUntil(20_000) { compose.onAllNodesWithTag("screen-inbox").fetchSemanticsNodes().isNotEmpty() }
            Assert.assertTrue(compose.onAllNodesWithTag("pairing-welcome").fetchSemanticsNodes().isEmpty())
            Assert.assertTrue("the upgraded app called /me with the old token", server.requests("GET", "/me").isNotEmpty())
            compose.screenshot("upgrade-from-0102")
        }
    }

    companion object { const val PORT = 47123 }
}

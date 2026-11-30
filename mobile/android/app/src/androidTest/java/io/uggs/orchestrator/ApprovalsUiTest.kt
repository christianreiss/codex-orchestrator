package io.uggs.orchestrator

import android.Manifest
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.app.MainActivity
import io.uggs.orchestrator.harness.CompanionTestServer
import io.uggs.orchestrator.harness.screenshot
import io.uggs.orchestrator.harness.waitForTag
import org.json.JSONObject
import org.junit.After
import org.junit.Assert
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The approval sheet (PLAN decisions #3–#5): host, address and engine context, 1 h selected, and a review
 * that closes when the request is handled elsewhere or expires, but stays (disabled) while offline until
 * the resolving snapshot arrives. Opened from the host row's "Access requested" chip.
 */
@RunWith(AndroidJUnit4::class)
class ApprovalsUiTest {
    @get:Rule(order = 0) val server = CompanionTestServer()
    @get:Rule(order = 1) val compose = createEmptyComposeRule()
    private var scenario: ActivityScenario<MainActivity>? = null
    private val fleet = HostsFleet(server)
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    @Before fun setUp() {
        if (android.os.Build.VERSION.SDK_INT >= 33) InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
        fleet.install()
        fleet.request = true
    }

    @After fun close() { scenario?.close() }

    private fun review() {
        server.seedPairing()
        scenario = ActivityScenario.launch(MainActivity::class.java)
        compose.waitForTag("nav-hosts", 20_000)
        compose.waitUntil(10_000) { server.liveOpen() }
        compose.onNodeWithTag("nav-hosts").performClick()
        compose.showInHosts("access-requested:11")
        compose.onNodeWithTag("access-requested:11").performClick()
        compose.waitForTag("sheet-approval")
        compose.waitForTag("approval-allow")
    }

    private fun decisions(kind: String) = server.requests("POST", "/approvals/42/$kind")

    // ---- Carried from 0.x CompanionUiTest ----

    /** 0.x reviewed from a chat row; 1.0 has one decision UI, the ApprovalSheet. */
    @Test fun chatAndReviewApproval() {
        review()
        compose.onNode(hasText(context.getString(R.string.approval_from, "192.0.2.42")) and hasAnyAncestor(hasTestTag("sheet-approval"))).assertExists()
        compose.onNode(hasText("edge.uggs.io") and hasAnyAncestor(hasTestTag("sheet-approval"))).assertExists()
        compose.screenshot("approval-sheet")
        compose.onNodeWithTag("approval-allow").performScrollTo().performClick()
        compose.waitUntil(10_000) { decisions("approve").isNotEmpty() }
        // The own decision is confirmed with host and deadline before the sheet closes.
        compose.waitForTag("approval-done", 5_000)
        val allowed = context.getString(R.string.approval_allowed, "edge", "\u0000").substringBefore('\u0000')
        compose.onNode(hasText(allowed, substring = true), useUnmergedTree = true).assertExists()
        compose.screenshot("approval-allowed")
        compose.waitGone("sheet-approval")
        compose.waitGone("access-requested:11")
        Assert.assertTrue(decisions("deny").isEmpty())
    }

    @Test fun remotelyHandledApprovalClosesItsOpenReview() {
        review()
        fleet.request = false
        server.changed("approvals")
        compose.waitGone("sheet-approval")
        Assert.assertTrue(decisions("approve").isEmpty() && decisions("deny").isEmpty())
    }

    @Test fun disconnectedApprovalStaysOpenUntilItsResolvedSnapshotArrives() {
        review()
        server.liveBlocked.set(true)
        server.dropLive()
        compose.waitForTag("approval-offline")
        compose.onNodeWithTag("approval-deny").performScrollTo().assertIsNotEnabled()
        compose.onNodeWithTag("approval-allow").assertIsNotEnabled()
        compose.screenshot("approval-offline")
        fleet.request = false
        // Handled elsewhere while this device is offline: the review stays until a live snapshot says so.
        Thread.sleep(2_000)
        compose.onNodeWithTag("sheet-approval").assertExists()
        server.liveBlocked.set(false)
        compose.waitGone("sheet-approval", 45_000)
        Assert.assertTrue(decisions("approve").isEmpty() && decisions("deny").isEmpty())
    }

    @Test fun expiredApprovalClosesItsOpenReview() {
        fleet.requestExpiresInMs = 12_000
        review()
        compose.waitForTag("approval-expires")
        compose.waitGone("sheet-approval", 20_000)
        Assert.assertTrue(decisions("approve").isEmpty())
    }

    // ---- New in 1.0 ----

    @Test fun approvalDefaultsToOneHour() {
        review()
        Assert.assertTrue("1 h is selected", compose.selected("approval-duration:60"))
        Assert.assertFalse(compose.selected("approval-duration:480"))
        compose.onNode(hasText(context.getString(R.string.approval_allow, context.getString(R.string.approval_duration_60_long))), useUnmergedTree = true).assertExists()
        compose.onNodeWithTag("approval-allow").performScrollTo().assertIsEnabled().performClick()
        compose.waitUntil(10_000) { decisions("approve").isNotEmpty() }
        Assert.assertEquals(60, JSONObject(decisions("approve").single().body).getInt("duration_minutes"))
        compose.waitGone("sheet-approval")
    }

    @Test fun chosenDurationAndDenyAreSent() {
        review()
        compose.onNodeWithTag("approval-duration:15").performScrollTo().performClick()
        Assert.assertTrue(compose.selected("approval-duration:15"))
        compose.screenshot("approval-15min")
        compose.onNodeWithTag("approval-deny").performScrollTo().performClick()
        compose.waitUntil(10_000) { decisions("deny").isNotEmpty() }
        compose.waitGone("sheet-approval")
        Assert.assertTrue(decisions("approve").isEmpty())
    }

    @Test fun unknownRequestShowsHandledAndStaysOpen() {
        fleet.request = false
        server.seedPairing()
        scenario = ActivityScenario.launch(android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse("orchestrator://approval/77"))
            .setClass(context, MainActivity::class.java))
        compose.waitForTag("approval-handled", 20_000)
        compose.screenshot("approval-handled")
        compose.onNodeWithTag("approval-close").performClick()
        compose.waitGone("sheet-approval")
    }

    /** A refused decision is one complete sentence for its kind: forbidden sends you to the console, never "try again". */
    @Test fun forbiddenDecisionPointsToTheConsoleWithoutRetry() {
        server.respond("POST", "/approvals/42/approve") { CompanionTestServer.error(403, "forbidden") }
        review()
        compose.onNodeWithTag("approval-allow").performScrollTo().performClick()
        compose.waitUntil(10_000) { decisions("approve").isNotEmpty() }
        compose.waitForTag("approval-error", 5_000)
        compose.onNode(hasTestTag("approval-error") and hasText(context.getString(R.string.approval_error_forbidden)), useUnmergedTree = true).assertExists()
        // Allow and Deny cannot succeed any more: the console action and Close replace them.
        Assert.assertFalse("no Allow after a definitive refusal", compose.has("approval-allow"))
        Assert.assertFalse("no Deny after a definitive refusal", compose.has("approval-deny"))
        compose.onNodeWithTag("approval-console").performScrollTo().assertIsDisplayed()
        compose.screenshot("approval-forbidden")
        Assert.assertTrue("the sheet stays open to read why", compose.has("sheet-approval"))
    }
}

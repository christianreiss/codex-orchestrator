package io.uggs.orchestrator

import android.Manifest
import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.app.MainActivity
import io.uggs.orchestrator.harness.CompanionTestServer
import io.uggs.orchestrator.harness.DisplayRule
import io.uggs.orchestrator.harness.screenshot
import io.uggs.orchestrator.harness.waitForStillLayout
import io.uggs.orchestrator.harness.waitForTag
import org.json.JSONObject
import org.junit.After
import org.junit.Assert
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The start sheet: a contact start from a host row, the remembered host,
 * engine and folder, refusals that keep the inputs, and an unknown outcome with "Check again" that resends
 * the same `client_message_id`.
 */
@RunWith(AndroidJUnit4::class)
class StartUiTest {
    @get:Rule(order = 0) val server = CompanionTestServer()
    @get:Rule(order = 1) val compose = createEmptyComposeRule()
    private var scenario: ActivityScenario<MainActivity>? = null
    private val fleet = HostsFleet(server)
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    @Before fun setUp() {
        if (android.os.Build.VERSION.SDK_INT >= 33) InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
        fleet.install()
    }

    @After fun close() { scenario?.close() }

    private fun starts() = server.requests("POST", "/daemon-sessions").map { JSONObject(it.body) }

    /** Opens the page of [host] and its start sheet. */
    private fun startFrom(host: Long) {
        server.seedPairing()
        scenario = ActivityScenario.launch(MainActivity::class.java)
        compose.waitForTag("nav-hosts", 20_000)
        compose.waitUntil(10_000) { server.liveOpen() }
        compose.onNodeWithTag("nav-hosts").performClick()
        compose.showInHosts("host:$host")
        compose.onNodeWithTag("host:$host").performClick()
        compose.waitForTag("host-detail-start")
        compose.onNodeWithTag("host-detail-start").performScrollTo().performClick()
        compose.waitForTag("sheet-start")
        compose.waitForTag("start-task")
    }

    private fun engineIs(label: String) = compose.onAllNodes(hasTestTag("start-engine") and hasText(label, substring = true)).fetchSemanticsNodes().isNotEmpty()

    /** The directory and "Plan first" wait behind "More options". The keyboard of the field before may still be moving the sheet. */
    private fun openOptions() {
        compose.waitForStillLayout()
        compose.onNodeWithTag("start-options").performScrollTo()
        compose.waitForStillLayout()
        compose.onNodeWithTag("start-options").performClick()
        compose.waitForTag("start-cwd")
    }

    /** Waits for the first start request; on timeout the screen is saved as `companion-failure-start-request.png`. */
    private fun waitForStart() {
        try {
            compose.waitUntil(10_000) { starts().isNotEmpty() }
        } catch (e: ComposeTimeoutException) {
            DisplayRule.shell("screencap -p /data/local/tmp/companion-failure-start-request.png")
            throw AssertionError("No start request after 10 s; screen saved as companion-failure-start-request.png", e)
        }
    }

    /**
     * Taps Start. The soft keyboard may still be opening and move the buttons before the tap lands; a tap that
     * landed on the keyboard sent nothing and left the button enabled, so it is repeated (a sent start disables it).
     */
    private fun confirm() {
        val before = starts().size
        repeat(3) {
            compose.waitUntil(5_000) { compose.onAllNodes(hasTestTag("start-confirm") and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
            compose.onNodeWithTag("start-confirm").performClick()
            val sent = runCatching { compose.waitUntil(3_000) { starts().size > before || !compose.has("start-confirm") ||
                compose.onAllNodes(hasTestTag("start-confirm") and isEnabled()).fetchSemanticsNodes().isEmpty() } }.isSuccess
            if (sent) return
        }
    }

    // ---- Carried from 0.x CompanionUiTest ----

    @Test fun startsContactOnReachableHostAndOpensQueuedConversation() {
        startFrom(7)
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("start-host") and hasText("web01", substring = true)).fetchSemanticsNodes().isNotEmpty() }
        Assert.assertTrue("the host's first ready engine is chosen", engineIs("Claude"))
        // What an empty field means shows at rest, without focusing it.
        compose.onNode(hasText(context.getString(R.string.start_task_hint)), useUnmergedTree = true).assertExists()
        Assert.assertTrue("hosts that cannot start an agent are counted, not listed", compose.onAllNodes(hasTestTag("start-hosts-missing"), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty())
        compose.screenshot("start-sheet")
        openOptions()
        Assert.assertTrue("claude on web01 offers plan mode", compose.has("start-plan"))
        Assert.assertTrue(compose.onAllNodes(hasTestTag("start-cwd-hint"), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty())
        compose.screenshot("start-sheet-options")
        compose.onNode(hasTestTag("start-confirm") and hasText(context.getString(R.string.start_confirm))).assertExists()
        confirm()
        waitForStart()
        val body = starts().single()
        Assert.assertEquals(7, body.getInt("host_id"))
        Assert.assertEquals("claude", body.getString("engine"))
        Assert.assertEquals("", body.optString("task"))
        Assert.assertEquals(context.getString(R.string.start_contact_title), body.getString("title"))
        Assert.assertFalse("no folder: the host's default", body.has("cwd") && !body.isNull("cwd"))
        compose.waitForTag("screen-conversation")
        compose.waitGone("sheet-start")
    }

    /** 0.x kept the host search; 1.0 keeps the last used host, its engine and folders instead. */
    @Test fun startsWithOptionalTaskAndPreservesHostSearch() {
        // The inbox shows its start button only beside a non-empty list.
        fleet.agents += InboxFleet.agentJson("listed-agent", "Carolina", "Inbox row", "web01.example.org")
        startFrom(12)
        compose.onNodeWithTag("start-engine").performClick()
        compose.waitForTag("start-engine:codex")
        compose.screenshot("start-sheet-engines")
        compose.onNodeWithTag("start-engine:codex").performClick()
        compose.waitUntil(5_000) { engineIs("Codex") }
        compose.onNodeWithTag("start-task").performTextInput("Inspect the daemon logs")
        openOptions()
        compose.onNodeWithTag("start-cwd").performScrollTo().performTextInput("/srv/app/")
        Assert.assertFalse("codex has no plan mode", compose.has("start-plan"))
        compose.screenshot("start-sheet-filled")
        confirm()
        waitForStart()
        val body = starts().single()
        Assert.assertEquals("Inspect the daemon logs", body.getString("task"))
        Assert.assertEquals("Inspect the daemon logs", body.getString("title"))
        Assert.assertEquals("codex", body.getString("engine"))
        Assert.assertEquals("/srv/app/", body.getString("cwd"))
        compose.waitForTag("screen-conversation")
        // A start without a host (the inbox) preselects the last used host, its engine and its folder.
        // Phones show the conversation full screen without the bottom bar; back returns to Hosts first.
        if (!compose.has("nav-inbox")) scenario!!.onActivity { it.onBackPressedDispatcher.onBackPressed() }
        compose.waitForTag("nav-inbox")
        compose.onNodeWithTag("nav-inbox").performClick()
        compose.waitForTag("start-agent")
        compose.onNodeWithTag("start-agent").performClick()
        compose.waitForTag("sheet-start")
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("start-host") and hasText("build02", substring = true)).fetchSemanticsNodes().isNotEmpty() }
        compose.waitUntil(5_000) { engineIs("Codex") }
        openOptions()
        compose.onNode(hasTestTag("recent-folder:0") and hasText("/srv/app", substring = true)).assertExists()
        compose.screenshot("start-sheet-remembered")
        compose.onNodeWithTag("recent-folder:0").performScrollTo().performClick()
        compose.onNode(hasTestTag("start-cwd") and hasText("/srv/app")).assertExists()
    }

    /** As on the console: closing the sheet, on purpose or by a tap beside it, does not cost the instruction. */
    @Test fun aWrittenInstructionSurvivesClosingTheSheet() {
        startFrom(7)
        compose.onNodeWithTag("start-task").performTextInput("Inspect the daemon logs")
        compose.waitForStillLayout()
        compose.onNodeWithTag("start-cancel").performClick()
        compose.waitGone("sheet-start")
        compose.onNodeWithTag("host-detail-start").performScrollTo().performClick()
        compose.waitForTag("start-task")
        compose.onNode(hasTestTag("start-task") and hasText("Inspect the daemon logs")).assertExists()
        confirm()
        waitForStart()
        Assert.assertEquals("Inspect the daemon logs", starts().single().getString("task"))
        compose.waitForTag("screen-conversation")
    }

    // ---- New in 1.0 ----

    @Test fun startErrorStaysInSheetWithInputs() {
        fleet.startResponse = { CompanionTestServer.error(409, "daemon_busy") }
        startFrom(7)
        compose.onNodeWithTag("start-task").performTextInput("Run the migration")
        confirm()
        compose.waitForTag("start-error")
        compose.onNodeWithText(context.getString(R.string.start_error_busy)).assertExists()
        compose.onNode(hasTestTag("start-task") and hasText("Run the migration")).assertExists()
        compose.onNodeWithTag("sheet-start").assertExists()
        Assert.assertTrue("a refused start leaves no pending start", server.graph.session.value?.starts?.pendingStarts?.value.orEmpty().isEmpty())
        compose.screenshot("start-error")
        // The insecure-window refusal names what to do.
        fleet.startResponse = { CompanionTestServer.error(403, "daemon_insecure_window_closed") }
        confirm()
        compose.waitUntil(10_000) { compose.onAllNodes(hasText(context.getString(R.string.start_error_window_closed))).fetchSemanticsNodes().isNotEmpty() }
        Assert.assertEquals(2, starts().size)
        Assert.assertNotEquals("each new start has its own id", starts()[0].getString("client_message_id"), starts()[1].getString("client_message_id"))
    }

    /** The window y where the keyboard begins, or null while it is hidden. */
    private fun imeTop(): Int? {
        var top: Int? = null
        scenario?.onActivity { activity ->
            val insets = androidx.core.view.ViewCompat.getRootWindowInsets(activity.window.decorView)
            if (insets?.isVisible(androidx.core.view.WindowInsetsCompat.Type.ime()) == true)
                top = activity.window.decorView.height - insets.getInsets(androidx.core.view.WindowInsetsCompat.Type.ime()).bottom
        }
        return top
    }

    /** A system tap (input injection) on the middle of [tag], like a finger; fails when the node is off screen. */
    private fun realTap(tag: String) {
        val node = compose.onNodeWithTag(tag).assertIsDisplayed().fetchSemanticsNode()
        val b = node.boundsInWindow
        DisplayRule.shell("input tap ${b.center.x.toInt()} ${b.center.y.toInt()}")
    }

    // FR-15: a failed start's error is on screen above the keyboard after a real tap on a visible Start.
    @Test fun startErrorIsVisibleAboveTheKeyboardAfterARealTap() {
        fleet.startResponse = { CompanionTestServer.error(409, "daemon_busy") }
        startFrom(7)
        compose.onNodeWithTag("start-task").performClick()
        compose.onNodeWithTag("start-task").performTextInput("Run the migration")
        compose.waitUntil(10_000) { imeTop() != null }
        compose.waitForIdle()
        Thread.sleep(600)
        val keyboard = imeTop() ?: error("the keyboard is not shown")
        // Start stands still above the keyboard; the user taps it with a finger.
        compose.onNodeWithTag("start-confirm").assertIsDisplayed()
        Assert.assertTrue("Start ends above the keyboard", compose.onNodeWithTag("start-confirm").fetchSemanticsNode().boundsInWindow.bottom <= keyboard + 1)
        // A tap that lands while the keyboard is still moving misses the button; a user taps again, so does the test.
        // What it proves is where the error shows once a start was really sent.
        var sent = false
        repeat(3) {
            if (!sent) {
                compose.waitForIdle()
                realTap("start-confirm")
                sent = runCatching { compose.waitUntil(4_000) { starts().isNotEmpty() } }.isSuccess
            }
        }
        Assert.assertTrue("a real tap on the visible Start sent the start", sent)
        compose.waitForTag("start-error")
        // The whole reason must come into view by itself (the keyboard closes and the sheet re-lays out meanwhile).
        // waitUntil lets the composition clock run, as it does for a person looking at the screen.
        val shown = runCatching {
            compose.waitUntil(5_000) { compose.onAllNodes(hasTestTag("start-error")).fetchSemanticsNodes().firstOrNull()?.let { it.size.height > 0 && it.boundsInWindow.height >= it.size.height - 1 } == true }
        }.isSuccess
        // The keyboard may close with the tap; then the whole window is free.
        val after = imeTop() ?: scenario!!.let { var h = Int.MAX_VALUE; it.onActivity { a -> h = a.window.decorView.height }; h }
        compose.screenshot("start-error-keyboard")
        Assert.assertTrue("the error did not come into view", shown)
        compose.onNodeWithTag("start-error").assertIsDisplayed()
        val bottom = compose.onNodeWithTag("start-error").fetchSemanticsNode().boundsInWindow.bottom
        Assert.assertTrue("the error ends at $bottom, the keyboard starts at $after", bottom <= after + 1)
    }

    @Test fun unknownStartOutcomeOffersCheckAgain() {
        fleet.startResponse = { CompanionTestServer.error(502, "bad_gateway") }
        startFrom(7)
        compose.onNodeWithTag("start-task").performTextInput("Rotate the logs")
        confirm()
        waitForStart()
        val id = starts().single().getString("client_message_id")
        compose.waitForTag("check-again:$id")
        compose.onNodeWithTag("discard-start:$id").assertExists()
        compose.screenshot("start-unknown")
        fleet.startResponse = null
        compose.onNodeWithTag("check-again:$id").performScrollTo().assertIsEnabled().performClick()
        compose.waitForTag("screen-conversation")
        Assert.assertEquals(2, starts().size)
        Assert.assertEquals("Check again resends the same start", id, starts()[1].getString("client_message_id"))
        compose.waitUntil(5_000) { server.graph.session.value?.starts?.pendingStarts?.value.orEmpty().isEmpty() }
    }
}

package io.uggs.orchestrator

import android.Manifest
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.app.MainActivity
import io.uggs.orchestrator.feature.approvals.APPROVAL_DEFAULT_MINUTES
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
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * Overview, the start page: what needs you with its answers in place, the usage of each engine, who is working and the counts,
 * over the scripted fleets of the agents list ([InboxFleet]) and of Hosts ([HostsFleet]) and the account fixtures.
 */
@RunWith(AndroidJUnit4::class)
class OverviewUiTest {
    @get:Rule(order = 0) val server = CompanionTestServer()
    @get:Rule(order = 1) val compose = createEmptyComposeRule()
    private var scenario: ActivityScenario<MainActivity>? = null
    private val hosts = HostsFleet(server)
    private val chats = InboxFleet(server)
    private val accounts = AtomicReference("quotas/accounts-multi.json")
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    @Before fun setUp() {
        if (android.os.Build.VERSION.SDK_INT >= 33) InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
        chats.install()
        // Hosts and access requests come from the hosts fleet, agents from the list's.
        hosts.install("inbox/me.json")
        chats.serveAgents()
        server.on("GET", "/accounts") { QuotasUiTest.fixture(accounts.get(), System.currentTimeMillis()) }
        chats.agents += InboxFleet.agentJson("ada", "Ada", "Quota cards for four engines", "web01.example.org", state = "working", summary = "Running the console tests.")
        chats.agents += InboxFleet.agentJson("ben", "Ben", "Nightly import checks", "build02.example.org", state = "working", engine = "codex", summary = "42 of 60 files read.")
        chats.agents += InboxFleet.agentJson("cleo", "Cleo", "Release notes", "web01.example.org", engine = "grok", summary = "The draft is ready.")
    }

    @After fun close() { scenario?.close() }

    private fun launch() { server.seedPairing(); scenario = ActivityScenario.launch(MainActivity::class.java); compose.waitForTag("screen-overview", 20_000) }
    private fun start() { launch(); compose.waitUntil(15_000) { server.liveOpen() } }
    private fun exists(tag: String) = compose.onAllNodesWithTag(tag, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
    private fun waitFor(tag: String) = compose.waitUntil(15_000) { exists(tag) }
    private fun string(id: Int, vararg args: Any) = context.getString(id, *args)
    /** Where a part stands, also below the screen: `boundsInRoot` would be cut to what is visible. */
    private fun top(tag: String) = compose.onNodeWithTag(tag).fetchSemanticsNode().positionInRoot.y
    private fun decisions(kind: String) = server.requests("POST", "/approvals/42/$kind")

    /** An access request, a question with answers and a hot engine: the page as it looks on a busy day. */
    private fun busyDay() {
        hosts.request = true
        chats.agents += InboxFleet.question(InboxFleet.agentJson("dora", "Dora", "Database move", "db01.example.org"), "The copy is checked. Switch the shop over to the new database now?", "Switch now", "Wait for tonight")
        chats.acceptAnswers("dora", "p1")
    }

    @Test fun theStartPageShowsWhatNeedsYouThenUsageThenWhoWorks() {
        busyDay()
        start()
        waitFor("approval:42"); waitFor("agent:dora"); waitFor("usage-engine:claude"); waitFor("working:ada"); waitFor("glance-hosts")
        // Counted: the access request, the question and Claude's pace, which runs out before its reset.
        compose.onNodeWithTag("overview-lead").assert(hasText(context.resources.getQuantityString(R.plurals.overview_waiting, 3, 3)))
        Assert.assertTrue("what needs you leads", top("approval:42") < top("usage-engine:claude"))
        compose.screenshot("overview")
        compose.onNodeWithTag("glance").performScrollTo()
        compose.screenshot("overview-end")
        compose.onAllNodesWithTag("nav-badge-count", useUnmergedTree = true).fetchSemanticsNodes()
    }

    @Test fun anAccessRequestIsAnsweredOnTheStartPageWithTheDefaultDuration() {
        hosts.request = true
        start()
        waitFor("approval-allow:42")
        // Where it comes from is on the row, so Allow is an informed tap; the verb and duration are the sheet's.
        compose.onNodeWithTag("approval-from:42", useUnmergedTree = true).assert(hasText("192.0.2.42", substring = true))
        compose.onNodeWithTag("approval-allow:42").assert(hasText(string(R.string.approval_allow, string(R.string.approval_duration_480_long)), substring = true))
        compose.screenshot("overview-approval")
        compose.onNodeWithTag("approval-allow:42").performClick()
        compose.waitUntil(10_000) { decisions("approve").isNotEmpty() }
        Assert.assertEquals(APPROVAL_DEFAULT_MINUTES, JSONObject(decisions("approve").single().body).getInt("duration_minutes"))
        Assert.assertTrue(decisions("deny").isEmpty())
        compose.waitUntil(10_000) { !exists("approval:42") }
        Assert.assertFalse("no sheet opened for a plain Allow", exists("sheet-approval"))
    }

    @Test fun anAccessRequestIsDeniedOnTheStartPage() {
        hosts.request = true
        start()
        waitFor("approval-deny:42")
        compose.onNodeWithTag("approval-deny:42").performClick()
        compose.waitUntil(10_000) { decisions("deny").isNotEmpty() }
        Assert.assertTrue(decisions("approve").isEmpty())
        compose.waitUntil(10_000) { !exists("approval:42") }
    }

    @Test fun anotherDurationOpensTheRequest() {
        hosts.request = true
        start()
        waitFor("approval-other:42")
        compose.onNodeWithTag("approval-other:42").performClick()
        compose.waitForTag("sheet-approval")
    }

    @Test fun aQuestionIsAnsweredInPlace() {
        chats.agents += InboxFleet.question(InboxFleet.agentJson("dora", "Dora", "Database move"), "Switch over now?", "Now", "Tonight")
        chats.acceptAnswers("dora", "p1")
        start()
        waitFor("choice:dora:now")
        compose.onNodeWithTag("choice:dora:now").performClick()
        compose.waitUntil(10_000) { chats.answers.isNotEmpty() }
        Assert.assertEquals(listOf("Now"), chats.answers.toList())
        Assert.assertTrue("a choice is no chat message", server.requests("POST", "/agents/dora/messages").isEmpty())
    }

    @Test fun calmIsOneSentenceAndUsageLeads() {
        accounts.set("quotas/accounts-calm.json")
        start()
        waitFor("nothing-needs-you"); waitFor("usage-engine:codex")
        Assert.assertFalse(exists("needs-you"))
        compose.screenshot("overview-calm")
        // Nobody works: said in one line, not with an empty box.
        chats.agents.clear()
        server.changed("agents")
        waitFor("nobody-works")
    }

    @Test fun aFailedReadIsNeverCalm() {
        accounts.set("quotas/accounts-calm.json")
        for (method in listOf("GET", "POST")) server.respond(method, "/agents") { CompanionTestServer.error(502, "bad_gateway") }
        launch()
        waitFor("inbox-error:agents")
        Assert.assertFalse("no all-clear from a read that failed", exists("nothing-needs-you"))
        // Nobody read who is there: neither "no agent is working" nor "none online".
        for (claim in listOf("nobody-works", "glance-agents")) Assert.assertFalse(claim, exists(claim))
        compose.screenshot("overview-read-failed")
        chats.serveAgents()
        compose.onNodeWithTag("overview-list").performTouchInput { swipeDown() }
        compose.waitUntil(20_000) { !exists("inbox-error:agents") }
        waitFor("nothing-needs-you")
    }

    /** A sign-in may wait behind accounts that could not be read. */
    @Test fun noAllClearWithoutTheAccounts() {
        server.respond("GET", "/accounts") { CompanionTestServer.error(502, "bad_gateway") }
        launch()
        waitFor("usage-failed")
        Assert.assertFalse(exists("nothing-needs-you"))
    }

    @Test fun eachPartLeadsToItsPage() {
        start()
        val back = { scenario!!.onActivity { it.onBackPressedDispatcher.onBackPressed() }; compose.waitForTag("screen-overview") }
        waitFor("working:ada"); waitFor("glance-hosts")
        compose.onNodeWithTag("all-accounts").performScrollTo().performClick(); compose.waitForTag("screen-quotas"); back()
        compose.onNodeWithTag("usage-engine:claude").performScrollTo().performClick(); compose.waitForTag("screen-quotas"); back()
        compose.onNodeWithTag("all-agents").performScrollTo().performClick(); compose.waitForTag("screen-inbox"); back()
        compose.onNodeWithTag("glance-hosts").performScrollTo().performClick(); compose.waitForTag("screen-hosts"); back()
        compose.onNodeWithTag("working:ada").performScrollTo().performClick(); compose.waitForTag("screen-conversation")
    }

    @Test fun usageSaysItsNumbersToATalkBackUser() {
        start()
        waitFor("usage-engine:claude")
        val row = compose.onNodeWithTag("usage-engine:claude").performScrollTo().fetchSemanticsNode().config
        Assert.assertTrue("the whole row opens the engine", SemanticsActions.OnClick in row)
        val said = (row.getOrNull(SemanticsProperties.ContentDescription).orEmpty() + row.getOrNull(SemanticsProperties.Text).orEmpty().map { it.text }).joinToString(" ")
        Assert.assertTrue("the weekly mean is said: $said", said.contains(string(R.string.quotas_percent, 61)))
    }

    @Test fun aDeviceWithoutTheRightsSeesNoEmptyParts() {
        server.me = io.uggs.orchestrator.harness.Fixtures.read("quotas/me-no-accounts.json")
        launch()
        waitFor("working:ada")
        for (part in listOf("usage", "usage-loading", "usage-failed", "glance-accounts")) Assert.assertFalse("$part is left out", exists(part))
        compose.screenshot("overview-few-rights")
    }

    @Test fun theFirstReadShowsPlaceholdersAndNoAllClear() {
        val body = QuotasUiTest.fixture("quotas/accounts-multi.json", System.currentTimeMillis())
        server.respond("GET", "/accounts") { CompanionTestServer.ok(body).setHeadersDelay(4, TimeUnit.SECONDS) }
        for (method in listOf("GET", "POST")) server.respond(method, "/agents") { CompanionTestServer.ok("""{"agents":[],"generated_at":"${InboxFleet.iso(0)}"}""").setHeadersDelay(4, TimeUnit.SECONDS) }
        launch()
        waitFor("usage-loading")
        Assert.assertFalse(exists("nothing-needs-you"))
        compose.screenshot("overview-loading")
        waitFor("usage-engine:claude")
    }

    @Test fun pullToRefreshReadsEveryPartAgain() {
        start()
        waitFor("usage-engine:claude"); waitFor("glance-hosts")
        val before = listOf("/accounts", "/hosts", "/approvals").associateWith { server.requests("GET", it).size }
        compose.onNodeWithTag("overview-list").performTouchInput { swipeDown() }
        compose.waitUntil(15_000) { before.all { (path, count) -> server.requests("GET", path).size > count } }
    }
}

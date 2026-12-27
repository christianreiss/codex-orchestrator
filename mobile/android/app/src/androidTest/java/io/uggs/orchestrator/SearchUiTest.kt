package io.uggs.orchestrator

import android.Manifest
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToKey
import androidx.compose.ui.test.performImeAction
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.printToLog
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.app.MainActivity
import io.uggs.orchestrator.harness.CompanionTestServer
import io.uggs.orchestrator.harness.Fixtures
import io.uggs.orchestrator.harness.screenshot
import io.uggs.orchestrator.harness.waitForTag
import okhttp3.mockwebserver.MockResponse
import org.junit.After
import org.junit.Assert
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.TimeUnit

/**
 * Search: the empty query is Recent (offline, ended and sleeping chats, rooms without an
 * online member); a query shows local conversation matches and the server's message hits. Searching never
 * loads a transcript and never acknowledges a reply.
 */
@RunWith(AndroidJUnit4::class)
class SearchUiTest {
    @get:Rule(order = 0) val server = CompanionTestServer()
    @get:Rule(order = 1) val compose = createEmptyComposeRule()
    private var scenario: ActivityScenario<MainActivity>? = null
    private val fleet = InboxFleet(server)
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private val session = "3f1c2d4e-0000-4000-8000-123456789abc"

    @Before fun setUp() {
        if (android.os.Build.VERSION.SDK_INT >= 33) InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
        fleet.install()
        fleet.agents += InboxFleet.agentJson(session, "Carolina", "Inbox polish", "build-02.example.org", "/srv/companion", "Tests are green.", replyCursor = 4, unread = 1)
        fleet.agents += InboxFleet.agentJson("history-agent", "Tanja", "Database migration", "db-01.example.org", "/srv/schema", "Rolled back the deploy.", engine = "grok", state = "offline", agoMs = 3_600_000)
        fleet.agents += InboxFleet.agentJson("ended-agent", "Ute", "Old release", "release.example.org", "/srv/release-tools", "Release 1.4 shipped.", engine = "codex", state = "ended", agoMs = 86_400_000)
        fleet.agents += InboxFleet.agentJson("sleeper", "Selma", "Say hello", "edge.example.org", "/srv/edge", "Hello.", engine = "kimi", state = "sleeping", agoMs = 600_000)
        fleet.rooms += InboxFleet.roomJson("room-live", "Release crew", members = listOf(Triple("Claudia", "claude", true)), snippet = "On it.", author = "Claudia", agoMs = 30_000)
        fleet.rooms += InboxFleet.roomJson("room-recent", "Finished review", kind = "conference", status = "closed",
            members = listOf(Triple("Claudia", "claude", false)), snippet = "The deploy checklist is complete.", author = "Claudia", agoMs = 7_200_000)
        server.on("GET", "/search") { request -> answer(request.requestUrl?.queryParameter("q"), request.requestUrl?.queryParameter("cursor")) }
    }

    /** The fake server answers per query: the fixture hits contain "deploy" (and match "build-02" by chat), nothing else does. */
    private fun answer(q: String?, cursor: String?): String = when {
        cursor == "c2" -> Fixtures.read("search/results-page2.json")
        q != null && (q.contains("deploy", ignoreCase = true) || q.contains("build-02", ignoreCase = true)) -> Fixtures.read("search/results.json")
        else -> NO_HITS
    }

    @After fun close() { scenario?.close() }

    private companion object { const val NO_HITS = """{"results":[],"next_cursor":null,"truncated":false}""" }

    private fun start(query: String? = null) {
        server.seedPairing()
        scenario = ActivityScenario.launch(MainActivity::class.java)
        openAgents()
        compose.waitUntil(10_000) { server.liveOpen() }
        openSearch(query)
    }

    /** The agents list, loaded. The agent's row may lie below the fold at large text, where the lazy list does not compose it. */
    private fun openAgents() {
        compose.waitForTag("nav-inbox", 20_000)
        compose.onNodeWithTag("nav-inbox").performClick()
        compose.waitForTag("inbox-list", 20_000)
        compose.waitUntil(20_000) { runCatching { compose.onNodeWithTag("inbox-list").performScrollToKey("agent:$session") }.isSuccess }
        compose.waitForTag("agent:$session", 5_000)
    }

    /** The words typed over the list go along to the message search; without [query] its field is emptied there (Recent). */
    private fun openSearch(query: String?) {
        compose.onNodeWithTag("inbox-search").performTextReplacement(query ?: "zz")
        compose.waitUntil(10_000) { runCatching { compose.onNodeWithTag("inbox-list").performScrollToKey("search-messages") }.isSuccess }
        compose.onNodeWithTag("search-messages").performClick()
        compose.waitForTag("search-field")
        if (query == null) compose.onNodeWithTag("search-field").performTextReplacement("")
    }
    private fun waitFor(tag: String, timeout: Long = 10_000) = compose.waitForTag(tag, timeout)

    /**
     * Waits for a list row's inline answer button. A two-pane window opens the first Needs-you chat on arrival and then
     * shows its answers in the decision bar instead (no second set in the selected row), so the chat is closed first.
     */
    private fun waitForChoice(tag: String) {
        compose.waitUntil(10_000) { compose.exists(tag) || (compose.exists("pane-list") && compose.exists("screen-conversation")) }
        // Back out of the opened chat (and of anything stacked above the list) until the row's own answers show.
        var presses = 0
        while (!compose.exists(tag) && presses++ < 3) {
            scenario!!.onActivity { it.onBackPressedDispatcher.onBackPressed() }
            runCatching { compose.waitUntil(3_000) { compose.exists(tag) } }
        }
        waitFor(tag)
    }
    private fun unread(): Map<String, Int> = server.graph.unread.snapshot.value.counts
    private fun transcriptReads() = server.requests.count { it.method == "GET" && it.path.matches(Regex("/agents/[^/]+/events")) }
    private fun results() = compose.onNodeWithTag("search-results")
    /** The IME "search" action closes the keyboard, so screenshots show the whole list. */
    private fun hideKeyboard() { compose.onNodeWithTag("search-field").performImeAction(); compose.waitForIdle() }
    private fun back() = scenario!!.onActivity { it.onBackPressedDispatcher.onBackPressed() }

    // ---- Carried from 0.x CompanionUiTest ----

    @Test fun localChatSearchMatchesProjectFullHostAndSummaryWithoutMixingAuthorizations() {
        fleet.approvals = true
        fleet.agents += InboxFleet.agentJson("search-payment", "Pia", "Checkout", "edge-search.example.org", "/srv/payment-mobile", "Payment release reconciled.")
        fleet.agents += InboxFleet.agentJson("search-policy", "Pola", "Firewall", "api-other.example.org", "/srv/firewall-policy", "Certificate chain verified.", engine = "grok")
        start()
        val ledger = unread()
        val reads = server.requests.count { it.path == "/agents" }

        compose.onNodeWithTag("search-field").performTextReplacement("  PAYMENT-MOBILE  ")
        waitFor("search-agent:search-payment")
        Assert.assertFalse(compose.exists("search-agent:search-policy"))
        Assert.assertFalse(compose.exists("search-agent:$session"))

        compose.onNodeWithTag("search-field").performTextReplacement("API-OTHER.EXAMPLE.ORG")
        waitFor("search-agent:search-policy")
        compose.onNode(hasText("api-other.example.org", substring = true) and hasAnyAncestor(hasTestTag("search-agent:search-policy")), useUnmergedTree = true).assertExists()
        Assert.assertFalse(compose.exists("search-agent:search-payment"))

        compose.onNodeWithTag("search-field").performTextReplacement("release RECONCILED")
        waitFor("search-agent:search-payment")
        compose.onNode(hasText("Payment release reconciled.") and hasAnyAncestor(hasTestTag("search-agent:search-payment")), useUnmergedTree = true).assertExists()
        Assert.assertFalse(compose.exists("search-agent:search-policy"))
        // The server has no message for this query: the old "deploy" hits must not stay on screen.
        compose.waitUntil(15_000) { runCatching { results().performScrollToNode(hasTestTag("search-no-messages")) }.isSuccess }
        results().performScrollToNode(hasTestTag("search-agent:search-payment"))
        hideKeyboard()
        compose.screenshot("search-local")

        compose.onNodeWithTag("search-field").performTextReplacement("waiting.example.org")
        waitFor("search-no-conversations")
        Assert.assertFalse("access requests are not conversations", compose.exists("search-approval:42"))

        compose.onNodeWithTag("search-field").performTextReplacement("")
        waitFor("search-recent")
        Assert.assertEquals("local matching does not re-read agents", reads, server.requests.count { it.path == "/agents" })
        Assert.assertEquals("searching does not load a transcript", 0, transcriptReads())
        Assert.assertEquals("searching does not acknowledge a reply", ledger, unread())
        Assert.assertTrue("the request stays undecided", server.requests("POST", "/approvals/42/approve").isEmpty() && server.requests("POST", "/approvals/42/deny").isEmpty())
    }

    @Test fun chatHomeRestoresSearchAndFilterAfterReadingAConversation() {
        start(" Database ")
        waitFor("search-agent:history-agent")
        compose.onNodeWithTag("search-agent:history-agent").performClick()
        waitFor("screen-conversation")
        back()
        waitFor("search-field")
        // The words went along without the spaces around them.
        compose.onNodeWithTag("search-field").assertTextContains("Database")
        waitFor("search-agent:history-agent")
        compose.onNodeWithTag("search-clear").performClick()
        waitFor("search-recent")
    }

    @Test fun chatFiltersIntersectSearchWithoutAcknowledgingRepliesAndKeepDecisionChoices() {
        InboxFleet.question(fleet.agent(session), "Choose a target.", "Staging", "Production")
        start()
        compose.waitUntil(10_000) { unread()[session] == 1 }
        val ledger = unread()
        // A two-pane window opens the waiting chat by itself (one transcript read per visit); only searching must not read.
        val readsBeforeSearch = transcriptReads()
        compose.onNodeWithTag("search-field").performTextReplacement("build-02")
        waitFor("search-agent:$session")
        waitFor("search-hit:0", 15_000)
        compose.onNodeWithTag("search-field").performTextReplacement("")
        waitFor("search-recent")
        Assert.assertEquals("searching reads no transcript", readsBeforeSearch, transcriptReads())
        back()
        waitFor("inbox-search")
        compose.onNodeWithTag("inbox-search").performTextReplacement("")
        waitForChoice("choice:$session:staging")
        Assert.assertEquals("search does not acknowledge", ledger, unread())
        if (!compose.exists("pane-list")) Assert.assertEquals(0, transcriptReads())
    }

    @Test fun closedConferencesMoveFromActiveToReadableHistory() {
        start()
        // The Inbox lists the live room only; Recent has the closed conference, read with view=all.
        Assert.assertFalse(compose.exists("room:room-recent"))
        waitFor("search-room:room-recent")
        Assert.assertFalse("a live room is not history", compose.exists("search-room:room-live"))
        Assert.assertTrue(server.requests("GET", "/rooms").any { it.query == "view=all" })
        compose.onNode(hasText(context.getString(R.string.search_room_closed)) and hasAnyAncestor(hasTestTag("search-room:room-recent")), useUnmergedTree = true).assertExists()
        hideKeyboard()
        compose.screenshot("search-recent")
        compose.onNodeWithTag("search-room:room-recent").performClick()
        waitFor("screen-conversation")
        // Opening Search never switched the Inbox's room view.
        back()
        waitFor("search-field")
        Assert.assertTrue(server.requests("GET", "/rooms").none { it.query == "view=history" })
    }

    // ---- Recent and server search ----

    @Test fun recentListsOfflineEndedAndSleepingChatsNewestFirst() {
        start()
        waitFor("search-agent:ended-agent")
        listOf("search-agent:sleeper", "search-agent:history-agent", "search-room:room-recent").forEach { waitFor(it) }
        Assert.assertFalse("a live chat stays in the Inbox", compose.exists("search-agent:$session"))
        val top = { tag: String -> compose.onNodeWithTag(tag).fetchSemanticsNode().boundsInRoot.top }
        Assert.assertTrue("newest first", top("search-agent:sleeper") < top("search-agent:history-agent"))
        Assert.assertTrue(top("search-agent:history-agent") < top("search-room:room-recent"))
        compose.onNode(hasText(context.getString(R.string.search_read_only), substring = true) and hasAnyAncestor(hasTestTag("search-agent:history-agent")), useUnmergedTree = true).assertExists()
        // Semantics export for the design review (adb logcat -s CompanionSemantics).
        compose.onNodeWithTag("search-agent:history-agent").printToLog("CompanionSemantics")
        compose.onNodeWithTag("search-room:room-recent").printToLog("CompanionSemantics")
    }

    @Test fun recentWithoutHistorySaysSo() {
        fleet.agents.removeAll { it.getString("id") != session }
        fleet.rooms.removeAll { it.getString("id") != "room-live" }
        start()
        waitFor("search-recent-empty", 15_000)
        hideKeyboard()
        compose.screenshot("search-recent-empty")
    }

    @Test fun recentThatCannotBeReadOffersRetry() {
        server.seedPairing()
        scenario = ActivityScenario.launch(MainActivity::class.java)
        openAgents()
        server.respond("GET", "/rooms") { CompanionTestServer.error(500, "internal") }
        openSearch(null)
        waitFor("search-recent-error", 20_000)
        hideKeyboard()
        compose.screenshot("search-recent-error")
    }

    @Test fun aSlowSearchSaysItIsSearching() {
        server.respond("GET", "/search") { CompanionTestServer.ok(Fixtures.read("search/results.json")).setHeadersDelay(5, TimeUnit.SECONDS) }
        start("deploy")
        waitFor("search-searching", 15_000)
        compose.screenshot("search-searching")
        waitFor("search-hit:0", 20_000)
    }

    @Test fun messageHitsShowSnippetsLoadMoreAndOpenTheirConversation() {
        start("deploy")
        waitFor("search-hit:0", 15_000)
        hideKeyboard()
        // The server has another page: the Messages count is a floor ("2+"), not an exact number.
        Assert.assertTrue(headerCount(context.getString(R.string.search_count_at_least, 2)))
        compose.screenshot("search-results")
        // At large text the list is longer than the screen: scroll to each part before asserting it.
        results().performScrollToNode(hasText("The deploy checklist is complete and signed off."))
        // One next step at a time: "Load more" while there is another page, the narrow-down note only after the last one.
        results().performScrollToNode(hasTestTag("search-more"))
        Assert.assertFalse(compose.exists("search-truncated"))
        // The next page answers slowly, so its loading state is visible.
        server.respond("GET", "/search") { request ->
            val body = CompanionTestServer.ok(answer(request.requestUrl?.queryParameter("q"), request.requestUrl?.queryParameter("cursor")))
            if (request.requestUrl?.queryParameter("cursor") == "c2") body.setHeadersDelay(3, TimeUnit.SECONDS) else body
        }
        compose.onNodeWithTag("search-more").performClick()
        waitFor("search-loading-more")
        compose.screenshot("search-loading-more")
        compose.waitUntil(15_000) { server.requests("GET", "/search").any { it.query?.contains("cursor=c2") == true } }
        // The request is recorded when it arrives; its delayed answer adds the hit a few seconds later.
        compose.waitUntil(15_000) { runCatching { results().performScrollToNode(hasTestTag("search-hit:2")) }.isSuccess }
        results().performScrollToNode(hasTestTag("search-truncated"))
        Assert.assertFalse(compose.exists("search-more"))
        Assert.assertTrue("a cut result keeps the floor", headerCount(context.getString(R.string.search_count_at_least, 3)))
        compose.screenshot("search-truncated")
        results().performScrollToNode(hasTestTag("search-hit:2"))
        compose.onNode(hasText(context.getString(R.string.search_hit_you)) and hasAnyAncestor(hasTestTag("search-hit:2")), useUnmergedTree = true).assertExists()
        Assert.assertEquals(listOf("deploy"), server.requests("GET", "/search").map { Regex("q=([^&]*)").find(it.query.orEmpty())?.groupValues?.get(1) }.distinct())
        results().performScrollToNode(hasTestTag("search-hit:1"))
        compose.onNodeWithTag("search-hit:1").performClick()
        waitFor("screen-conversation")
        Assert.assertEquals("the hit does not acknowledge", 1, unread()[session])
    }

    private fun headerCount(text: String) =
        compose.onAllNodes(hasText(text) and hasAnyAncestor(hasTestTag("search-messages-header")), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()

    @Test fun typingIsDebouncedAndShortQueriesStayLocal() {
        start()
        compose.onNodeWithTag("search-field").performTextReplacement("d")
        waitFor("search-results")
        results().performScrollToNode(hasTestTag("search-too-short"))
        compose.screenshot("search-too-short")
        compose.onNodeWithTag("search-field").performTextReplacement("de")
        compose.onNodeWithTag("search-field").performTextReplacement("dep")
        compose.onNodeWithTag("search-field").performTextReplacement("deploy")
        waitFor("search-hit:0", 15_000)
        // Short queries stay local and the settled query goes out. How many intermediate queries outlast the
        // 500 ms debounce depends on the emulator's speed between replacements, so the count is only bounded.
        val queries = server.requests("GET", "/search").map { Regex("q=([^&]*)").find(it.query.orEmpty())?.groupValues?.get(1) }
        Assert.assertFalse("a one-letter query stays local", "d" in queries)
        Assert.assertEquals("deploy", queries.last())
        Assert.assertTrue("at most one request per typed state: $queries", queries.size <= 3 && queries.distinct().size == queries.size)
    }

    @Test fun rateLimitedSearchWaitsAndTriesAgain() {
        server.respond("GET", "/search") { MockResponse().setResponseCode(429).setHeader("Retry-After", "2").setHeader("Content-Type", "application/json")
            .setBody("""{"status":"error","code":"rate_limited","message":"slow down"}""") }
        start("deploy")
        waitFor("search-rate-limited", 15_000)
        // The sentence is announced once; the ticking countdown is outside the live region.
        compose.onNodeWithTag("search-rate-limited-wait", useUnmergedTree = true).assert(SemanticsMatcher.keyNotDefined(SemanticsProperties.LiveRegion))
        compose.onNodeWithTag("search-rate-limited", useUnmergedTree = true).printToLog("CompanionSemantics")
        hideKeyboard()
        compose.screenshot("search-rate-limited")
        server.on("GET", "/search") { Fixtures.read("search/results.json") }
        // The visible retry waits out Retry-After, then searches again by itself.
        compose.onNodeWithTag("search-field").performTextReplacement("deploy now")
        waitFor("search-hit:0", 20_000)
    }

    @Test fun failedSearchOffersRetry() {
        server.respond("GET", "/search") { CompanionTestServer.error(500, "internal") }
        start("deploy")
        waitFor("search-error", 15_000)
        hideKeyboard()
        compose.screenshot("search-error")
        server.on("GET", "/search") { Fixtures.read("search/results.json") }
        compose.onNodeWithText(context.getString(R.string.action_retry)).performClick()
        waitFor("search-hit:0", 15_000)
    }

    /** Without message search on the server the list itself still finds every chat, also the ended ones, and offers nothing it cannot do. */
    @Test fun serversWithoutMessageSearchStillMatchConversations() {
        fleet.install("search/me-no-search.json")
        server.seedPairing()
        scenario = ActivityScenario.launch(MainActivity::class.java)
        openAgents()
        compose.onNodeWithTag("inbox-search").performTextReplacement("Database")
        compose.waitUntil(10_000) { runCatching { compose.onNodeWithTag("inbox-list").performScrollToKey("agent:history-agent") }.isSuccess }
        Assert.assertFalse("no row that leads nowhere", compose.exists("search-messages"))
        Assert.assertTrue(server.requests("GET", "/search").isEmpty())
        compose.screenshot("search-list-only")
    }

    /** A link still opens the page there: it finds chats and says what it cannot search. */
    @Test fun aSearchLinkWithoutMessageSearchFindsChatsAndSaysSo() {
        fleet.install("search/me-no-search.json")
        server.seedPairing()
        scenario = ActivityScenario.launch(android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse("orchestrator://search?q=Database")).setClass(context, MainActivity::class.java))
        waitFor("search-agent:history-agent", 20_000)
        waitFor("search-unavailable")
        Assert.assertTrue(server.requests("GET", "/search").isEmpty())
        hideKeyboard()
        compose.screenshot("search-unavailable")
    }

    @Test fun nothingFoundSaysSo() {
        server.on("GET", "/search") { """{"results":[],"next_cursor":null,"truncated":false}""" }
        start("zebra crossing")
        waitFor("search-nothing", 15_000)
        hideKeyboard()
        compose.screenshot("search-nothing")
    }
}

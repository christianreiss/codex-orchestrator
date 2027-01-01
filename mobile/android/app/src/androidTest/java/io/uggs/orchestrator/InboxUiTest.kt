package io.uggs.orchestrator

import android.Manifest
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteractionsProvider
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.ComposeTestRule
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToKey
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeUp
import androidx.compose.ui.test.printToLog
import androidx.compose.ui.test.swipeDown
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.app.MainActivity
import io.uggs.orchestrator.core.model.Host
import io.uggs.orchestrator.data.StartResult
import io.uggs.orchestrator.domain.AgentTitle
import io.uggs.orchestrator.domain.agentTitle
import io.uggs.orchestrator.harness.CompanionTestServer
import io.uggs.orchestrator.harness.DisplayRule
import io.uggs.orchestrator.harness.Fixtures
import io.uggs.orchestrator.harness.screenshot
import io.uggs.orchestrator.harness.waitForTag
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import kotlinx.coroutines.runBlocking
import java.time.Instant
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit

/**
 * A scripted fleet on the [CompanionTestServer]: agents, rooms (filtered per `view` like the server) and
 * access requests, mutable between `changed` frames. Shared by [InboxUiTest] and [SearchUiTest].
 */
internal class InboxFleet(private val server: CompanionTestServer) {
    val agents = CopyOnWriteArrayList<JSONObject>()
    val rooms = CopyOnWriteArrayList<JSONObject>()
    @Volatile var approvals = false
    /** Answers posted to `…/prompts/:id/answer` (the `answer` field). */
    val answers = CopyOnWriteArrayList<String>()

    fun install(me: String = "inbox/me.json") {
        server.me = Fixtures.read(me)
        serveAgents()
        server.on("GET", "/rooms") { request ->
            val list = when (request.requestUrl?.queryParameter("view")) {
                "live" -> rooms.filter(::liveRoom)
                "history" -> rooms.filterNot { it.optString("status", "open") in OPEN }
                "all" -> rooms.toList()
                else -> rooms.filter { it.optString("status", "open") in OPEN }
            }
            JSONObject().put("enabled", true).put("rooms", JSONArray(list)).put("has_more", false).toString()
        }
        server.on("GET", "/approvals") {
            if (!approvals) """{"requests":[],"active_windows":[],"fleet_window":{"open":false}}"""
            else Fixtures.read("inbox/approvals.json").replace("__EXPIRES__", iso(-600_000)).replace("__REQUESTED__", iso(60_000))
        }
    }

    /** The agent snapshot: a POST when the device sends its read cursors, a GET otherwise. */
    fun serveAgents() {
        for (method in listOf("GET", "POST")) server.on(method, "/agents") { JSONObject().put("agents", JSONArray(agents.toList())).put("generated_at", iso(0)).toString() }
    }

    /** Accepts answers to [prompt] of [agent] and records them (the harness has read the body already). */
    fun acceptAnswers(agent: String, prompt: String) {
        val path = "/agents/$agent/prompts/$prompt/answer"
        server.on("POST", path) {
            server.requests("POST", path).lastOrNull()?.body?.let { answers += JSONObject(it).optString("answer") }
            """{"accepted":true}"""
        }
    }

    fun agent(id: String): JSONObject = agents.first { it.getString("id") == id }
    fun room(id: String): JSONObject = rooms.first { it.getString("id") == id }

    companion object {
        private val OPEN = setOf("open", "adjourning")
        fun iso(agoMs: Long): String = Instant.ofEpochMilli(System.currentTimeMillis() - agoMs).toString()

        fun liveRoom(room: JSONObject): Boolean {
            if (room.optString("status", "open") !in OPEN) return false
            val members = room.optJSONArray("members") ?: return false
            return (0 until members.length()).map { members.getJSONObject(it) }.any { it.optString("engine") != "server" && it.optBoolean("reachable") }
        }

        /**
         * One agent in the connection shape. [state]: ready, working, busy, offline, ended or sleeping (a daemon
         * session). [replyCursor]/[unread] give it unread replies.
         */
        fun agentJson(
            id: String, launch: String? = null, task: String? = null, fqdn: String = "build01.example.org", cwd: String = "/srv/project",
            summary: String? = null, engine: String = "claude", state: String = "ready", replyCursor: Long? = null, unread: Int? = null,
            agoMs: Long = 60_000,
        ): JSONObject = JSONObject().apply {
            put("id", id); put("engine", engine); put("host", fqdn.substringBefore('.')); put("fqdn", fqdn); put("host_id", 7); put("cwd", cwd)
            launch?.let { put("launch_name", it) }; task?.let { put("task_title", it) }
            if (launch != null && task != null) put("session_name", "($launch) $task")
            put("presence_source", "connection"); put("status", "active")
            put("started_at", iso(3_600_000)); put("last_event_at", iso(agoMs))
            summary?.let { put("preview", JSONObject().put("summary", it).put("created_at", iso(agoMs))) }
            replyCursor?.let { put("reply_cursor", it) }
            unread?.let { put("unread_reply_count", it) }
            when (state) {
                "working" -> { put("presence", "working"); put("liveness", "live"); put("relay_ready", true)
                    put("activity", JSONObject().put("state", "working")); put("active_turn_started_at", iso(130_000)) }
                "busy" -> { put("presence", "listening"); put("liveness", "live"); put("relay_ready", false) }
                "offline" -> { put("presence", "offline"); put("liveness", "offline"); put("relay_ready", false); put("read_only", true) }
                "ended" -> { put("presence", "ended"); put("liveness", "ended"); put("relay_ready", false); put("ended_at", iso(agoMs)) }
                "sleeping" -> { put("presence", "idle"); put("liveness", "sleeping"); put("daemon_session", true); put("remote_status", "idle"); put("relay_ready", true) }
                else -> { put("presence", "listening"); put("liveness", "live"); put("relay_ready", true); put("activity", JSONObject().put("state", "idle")) }
            }
        }

        /** A pending question with up to three choices (S5 `pending_prompt`). */
        fun question(agent: JSONObject, text: String, vararg choices: String, mode: String? = "single", id: String = "p1"): JSONObject = agent.put("pending_prompt",
            JSONObject().put("id", id).put("question", text).put("version", 1).put("created_at", iso(30_000)).apply { mode?.let { put("answer_mode", it) } }
                .put("choices", JSONArray(choices.map { JSONObject().put("label", it).put("value", it.lowercase()) })))

        /** A room; members are (name, engine, reachable). */
        fun roomJson(id: String, title: String, kind: String = "group", status: String = "open", members: List<Triple<String, String, Boolean>>,
            snippet: String? = null, author: String? = null, unread: Int = 0, agoMs: Long = 120_000): JSONObject = JSONObject().apply {
            put("id", id); put("kind", kind); put("title", title); put("status", status)
            put("created_at", iso(86_400_000)); put("last_activity_at", iso(agoMs)); put("unread", unread)
            put("members", JSONArray(members.mapIndexed { i, (name, engine, reachable) ->
                JSONObject().put("id", "$id-m$i").put("name", name).put("engine", engine).put("reachable", reachable).put("chat_capable", true)
            }))
            put("member_count", members.count { it.second != "server" }); put("online_count", members.count { it.second != "server" && it.third })
            put("working_count", 0)
            if (snippet != null) put("last_event", JSONObject().put("id", "$id-e").put("at", iso(agoMs)).put("author_name", author).put("kind", "message").put("snippet", snippet))
        }
    }
}

internal fun ComposeTestRule.exists(tag: String) = onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty()
internal fun ComposeTestRule.gone(tag: String, timeout: Long = 10_000) = waitUntil(timeout) { !exists(tag) }
internal fun SemanticsNodeInteractionsProvider.textExists(text: String) = onAllNodesWithText(text, substring = true).fetchSemanticsNodes().isNotEmpty()

/**
 * The Agents page: agents and rooms in one list under Needs you, Working and Ready, with the search and the filters
 * above it and Recent folded at its end; inline choices, live updates without a refresh, the long-press sheet and pull to
 * refresh. Carries the 0.x inbox cases of CompanionUiTest under their names. Runs on the tablet (two panes) and, via
 * capture.sh, in phone windows and dark mode.
 */
@RunWith(AndroidJUnit4::class)
class InboxUiTest {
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
    }

    @After fun close() { scenario?.close() }

    private fun launch() { scenario = ActivityScenario.launch(MainActivity::class.java) }
    /** Opens the Agents page from the start page. */
    private fun openAgents() { compose.waitForTag("nav-inbox", 20_000); compose.onNodeWithTag("nav-inbox").performClick(); compose.waitForTag("screen-inbox") }
    private fun start() { server.seedPairing(); launch(); openAgents(); compose.waitForTag("agent:$session", 20_000); compose.waitUntil(10_000) { server.liveOpen() } }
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
    private fun listTo(tag: String) = compose.onNodeWithTag("inbox-list").performScrollToNode(hasTestTag(tag))
    /** Opens the filter menu and chooses [tag] in it. */
    private fun filter(tag: String) {
        compose.onNodeWithTag("inbox-search-filter").performClick()
        waitFor(tag)
        compose.onNodeWithTag(tag).performScrollTo().performClick()
        compose.gone(tag)
    }
    private fun search(words: String) = compose.onNodeWithTag("inbox-search").performTextReplacement(words)
    private fun changed(scope: String = "agents") = server.changed(scope)
    private fun unread(): Map<String, Int> = server.graph.unread.snapshot.value.counts
    private fun stateStarts(id: String, word: String) = compose.onAllNodes(hasTestTag("agent:$id") and SemanticsMatcher("state $word") {
        it.config.getOrElseNullable(SemanticsProperties.StateDescription) { null }?.startsWith(word) == true
    }).fetchSemanticsNodes().isNotEmpty()
    private fun agentReads() = server.requests.filter { it.path == "/agents" }
    private fun line(id: String) = hasTestTag("agent-line:$id")
    private fun tagPrefix(prefix: String) = SemanticsMatcher("tag $prefix*") { it.config.getOrElseNullable(SemanticsProperties.TestTag) { null }?.startsWith(prefix) == true }
    private fun tagged(prefix: String) = compose.onAllNodes(tagPrefix(prefix), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
    private fun lineHas(id: String, text: String) = compose.onAllNodes(line(id) and hasText(text, substring = true), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()

    // ---- Carried from 0.x CompanionUiTest ----

    @Test fun websocketAddsAndRemovesAgentsWithoutManualRefresh() {
        start()
        val reads = agentReads().size
        fleet.agents += InboxFleet.agentJson("live-new-agent", "Lena", "Live new agent", "live.example.org", summary = "Just connected")
        changed()
        waitFor("agent:live-new-agent")
        compose.onNodeWithText("Just connected", substring = true).assertExists()
        fleet.agents.removeIf { it.getString("id") == "live-new-agent" }
        changed()
        compose.gone("agent:live-new-agent")
        compose.onNodeWithTag("agent:$session").assertExists()
        Assert.assertTrue("live frames re-read the snapshot", agentReads().size > reads)
        Assert.assertFalse("a healthy link shows no banner", compose.exists("link-banner"))
    }

    @Test fun chatStatusTracksOnlineAndWorkingWithoutRequiringAReceiver() {
        start()
        // A ready row with a preview shows the preview; "Ready" is in its state description.
        compose.waitUntil(5_000) { stateStarts(session, context.getString(R.string.inbox_state_ready)) }
        val working = InboxFleet.agentJson(session, "Carolina", "Inbox polish", "build-02.example.org", "/srv/companion", "Tests are green.", state = "working")
            .put("relay_ready", false).put("receiver", JSONObject.NULL)
        fleet.agents[0] = working
        changed()
        compose.waitUntil(10_000) { lineHas(session, context.getString(R.string.inbox_state_working)) }
        // The timer line already says "Working": the state description does not repeat it.
        Assert.assertFalse("Working is said once", stateStarts(session, context.getString(R.string.inbox_state_working)))
        compose.onNodeWithTag("agent:$session").printToLog("CompanionSemantics")
        compose.screenshot("inbox-working")
        fleet.agents[0] = InboxFleet.agentJson(session, "Carolina", "Inbox polish", "build-02.example.org", "/srv/companion", "Tests are green.", state = "busy")
        changed()
        compose.waitUntil(10_000) { lineHas(session, context.getString(R.string.inbox_state_busy)) }
        Assert.assertFalse("Busy is said once", stateStarts(session, context.getString(R.string.inbox_state_busy)))
        compose.onNodeWithTag("agent:$session").printToLog("CompanionSemantics")
    }

    @Test fun allShowsOnlyOnlineActiveAgentsAndDirectQuestionChoices() {
        fleet.agents += InboxFleet.agentJson("offline", "Olga", "Old run", state = "offline")
        fleet.agents += InboxFleet.agentJson("idle", "Ida", "Idle helper", summary = "Waiting for work.")
        start()
        waitFor("agent:idle")
        Assert.assertFalse(compose.exists("agent:offline"))
        fleet.acceptAnswers("idle", "p1")
        InboxFleet.question(fleet.agent("idle"), "Choose a target.", "Staging", "Production")
        changed()
        waitForChoice("choice:idle:staging")
        compose.onNodeWithText("Choose a target.", substring = true).assertExists()
        compose.screenshot("inbox-needs-you")
        compose.onNodeWithTag("choice:idle:staging").performClick()
        compose.waitUntil(10_000) { fleet.answers.isNotEmpty() }
        Assert.assertEquals(listOf("Staging"), fleet.answers.toList())
        Assert.assertTrue("a choice is no chat message", server.requests("POST", "/agents/idle/messages").isEmpty())
    }

    @Test fun sessionNamesDistinguishChatsSharingTheSameHostAndDirectory() {
        fleet.agents += InboxFleet.agentJson("name-review", "Claudia", "Release review", "build01.example.org", "/srv/shared", "Checks passed.")
        fleet.agents += InboxFleet.agentJson("name-migration", "Tanja", "Database migration", "build01.example.org", "/srv/shared", "Schema prepared.", engine = "grok")
            .put("session_name", JSONObject.NULL)
        start()
        waitFor("agent:name-migration")
        // Name and host first; what each said last tells two apart that share a host.
        compose.onNode(hasTestTag("agent:name-review") and hasText("Claudia", substring = true)).assertExists()
        compose.onNode(hasTestTag("agent:name-migration") and hasText("Tanja", substring = true)).assertExists()
        compose.onNode(hasText("Checks passed.", substring = true) and hasAnyAncestor(hasTestTag("agent:name-review")), useUnmergedTree = true).assertExists()
        compose.screenshot("inbox-session-names")
    }

    @Test fun denseChatHomeKeepsFiveCompleteIdentitiesVisibleAndScrollsAtLargeFont() {
        // More rows than fit, so "dense-scrolled" really scrolls to the end.
        val projects = listOf("customer-portal", "billing-service", "inventory-api", "release-tools", "network-policy", "mobile-companion",
            "search-index", "payments", "docs-site", "edge-proxy")
        val names = listOf("Ada", "Bea", "Cleo", "Dora", "Eve", "Fay", "Gus", "Hana", "Ivo", "Jill")
        projects.forEachIndexed { i, project ->
            fleet.agents += InboxFleet.agentJson("dense-$i", names[i], project, "app-${i + 1}.production.example.org",
                "/srv/$project", "Latest result for $project.", listOf("codex", "claude", "grok", "kimi")[i % 4], agoMs = 120_000L + i * 60_000)
        }
        start()
        waitFor("agent:dense-0")
        val font = context.resources.configuration.fontScale
        if (font <= 1.05f) {
            (0 until 4).forEach { i ->
                compose.onNodeWithTag("agent:dense-$i").assertIsDisplayed()
            }
            val fifth = compose.onNodeWithTag("agent:dense-3").fetchSemanticsNode()
            val bottom = compose.onNodeWithTag("inbox-list").fetchSemanticsNode().boundsInRoot.bottom
            Assert.assertTrue("the fifth row (with the session) fits fully", fifth.boundsInRoot.bottom <= bottom + 1f)
        }
        // Measured for the overhaul report (criterion 3): the chat rows that sit whole inside the list, and where the first starts.
        val listBounds = compose.onNodeWithTag("inbox-list").fetchSemanticsNode().boundsInRoot
        val density = context.resources.displayMetrics.density
        val rows = compose.onAllNodes(tagPrefix("agent:")).fetchSemanticsNodes()
        val whole = rows.count { it.boundsInRoot.top >= listBounds.top - 1f && it.boundsInRoot.bottom <= listBounds.bottom + 1f && it.boundsInRoot.height >= 56f * density }
        android.util.Log.i("MEASURE", "inbox-dense rows " + rows.joinToString { "${it.config.getOrElseNullable(SemanticsProperties.TestTag) { null }}:${(it.boundsInRoot.top / density).toInt()}-${(it.boundsInRoot.bottom / density).toInt()}" } +
            " listTop=${(listBounds.top / density).toInt()} listBottom=${(listBounds.bottom / density).toInt()}")
        val firstTop = (compose.onNodeWithTag("agent:$session").fetchSemanticsNode().boundsInRoot.top - listBounds.top) / density
        android.util.Log.i("MEASURE", "inbox-dense font=$font listHeightDp=${(listBounds.bottom - listBounds.top) / density} wholeRows=$whole firstRowTopDp=$firstTop")
        if (font <= 1.05f && (listBounds.bottom - listBounds.top) / density < 700f) Assert.assertTrue("a phone window keeps at least today's nine whole rows (was 9), got $whole", whole >= 9)
        compose.screenshot("inbox-dense")
        compose.onNodeWithTag("inbox-list").performScrollToKey("agent:dense-9")
        compose.onNodeWithTag("inbox-list").performTouchInput { swipeUp() }
        compose.waitForIdle()
        compose.onNodeWithTag("agent:dense-9").assertIsDisplayed()
        // Search, filter and Start stay where they are while the rows scroll.
        listOf("inbox-search", "inbox-search-filter", "start-agent").forEach { compose.onNodeWithTag(it).assertIsDisplayed() }
        compose.screenshot("inbox-dense-scrolled")
    }

    @Test fun quietGroupsStayWhileConferencesLeaveWithTheirLastActiveMember() {
        fleet.rooms += InboxFleet.roomJson("room-1", "Release crew", members = listOf(Triple("Operator", "server", false), Triple("Claudia", "claude", true), Triple("Tanja", "grok", false)),
            snippet = "Ready when you are.", author = "Claudia")
        start()
        filter("filter-kind:all")
        waitFor("room:room-1")
        compose.screenshot("inbox-room")
        // Quiet (nobody working) but someone online: it stays.
        changed("rooms")
        compose.waitForIdle()
        compose.onNodeWithTag("room:room-1").assertExists()
        // The last online member leaves: the conference leaves the Inbox.
        fleet.rooms[0] = InboxFleet.roomJson("room-1", "Release crew", kind = "conference", members = listOf(Triple("Claudia", "claude", false), Triple("Tanja", "grok", false)))
        changed("rooms")
        compose.gone("room:room-1")
        compose.onNodeWithTag("agent:$session").assertExists()
    }

    @Test fun agentsAndRoomsAreOneListAndAccessRequestsStandWithTheirOwners() {
        val members = listOf(Triple("Claudia", "claude", true))
        fleet.rooms += InboxFleet.roomJson("room-1", "Release project", kind = "project", members = members)
        fleet.rooms += InboxFleet.roomJson("build-box", "Build host", kind = "host", members = members)
        fleet.approvals = true
        start()
        filter("filter-kind:all")
        waitFor("section:ready")
        waitFor("room:room-1")
        waitFor("room:build-box")
        Assert.assertTrue(compose.exists("agent:$session"))
        // An access request is answered on Overview and Hosts; here nobody waits.
        Assert.assertFalse(compose.exists("approval:42"))
        Assert.assertFalse(compose.exists("section:needsyou"))
        Assert.assertEquals("no badge for what is not in this list", 0, inboxBadgeCount())
        // Open the room; when it leaves the list the conversation stays open and the list recovers.
        compose.onNodeWithTag("room:room-1").performClick()
        waitFor("screen-conversation")
        fleet.rooms.clear()
        changed("rooms")
        compose.waitUntil(10_000) { server.requests("GET", "/rooms").isNotEmpty() }
        compose.waitForIdle()
        compose.onNodeWithTag("screen-conversation").assertExists()
        // A phone shows the conversation over the list: back to the list, which lost the room and kept the rest.
        if (!compose.exists("pane-list")) { scenario!!.onActivity { it.onBackPressedDispatcher.onBackPressed() }; waitFor("screen-inbox") }
        compose.gone("room:room-1")
        waitFor("agent:$session")
    }

    @Test fun theSearchNarrowsTheListAndLooksIntoRecentAndMessages() {
        fleet.agents += InboxFleet.agentJson("ida", "Ida", "Invoice import", summary = "Waiting for work.")
        fleet.agents += InboxFleet.agentJson("olga", "Olga", "Invoice archive", state = "offline", summary = "Archived 120 invoices.")
        fleet.rooms += InboxFleet.roomJson("room-1", "Release crew", members = listOf(Triple("Claudia", "claude", true)))
        start()
        filter("filter-kind:all")
        waitFor("room:room-1")
        Assert.assertFalse("who is offline is not listed", compose.exists("agent:olga"))
        search("invoice")
        compose.gone("room:room-1")
        waitFor("agent:ida")
        waitFor("agent:olga")
        waitFor("search-messages")
        Assert.assertFalse(compose.exists("agent:$session"))
        compose.screenshot("inbox-searched")
        search("nothing like this")
        waitFor("inbox-no-match")
        compose.onNodeWithTag("inbox-search-clear").performClick()
        waitFor("agent:$session")
        waitFor("room:room-1")
        // The words in the messages themselves are one tap away, with what was typed.
        search("invoice")
        waitFor("search-messages")
        compose.onNodeWithTag("search-messages").performClick()
        waitFor("screen-search")
        compose.onNodeWithTag("search-field").assert(hasText("invoice"))
    }

    /** The list stands beside the chat in a wide window and on a page of its own in a narrow one; what was typed stays. */
    @Test fun theSearchStaysWhenTheWindowIsTurned() {
        fleet.agents += InboxFleet.agentJson("ida", "Ida", "Invoice import", summary = "Waiting for work.")
        val window = DisplayRule.currentWindow()
        try {
            DisplayRule.restoreWindow(DisplayRule.Window("1080x2400", "420"))
            start()
            search("invoice")
            compose.gone("agent:$session")
            for (wide in listOf(true, false)) {
                DisplayRule.restoreWindow(if (wide) DisplayRule.Window("2560x1600", "320") else DisplayRule.Window("1080x2400", "420"))
                compose.waitUntil(10_000) { compose.exists("pane-list") == wide && compose.exists("agent:ida") }
                compose.onNodeWithTag("inbox-search").assert(hasText("invoice"))
                Assert.assertFalse(compose.exists("agent:$session"))
            }
        } finally { DisplayRule.restoreWindow(window) }
    }

    @Test fun theFiltersNarrowByKindAndEngineAndSayWhatTheyHide() {
        fleet.agents += InboxFleet.agentJson("gregor", "Gregor", "Image build", engine = "grok", summary = "Built.")
        InboxFleet.question(fleet.agent("gregor"), "Push the image?", "Push", "Wait")
        fleet.rooms += InboxFleet.roomJson("room-1", "Release crew", members = listOf(Triple("Claudia", "claude", true)))
        start()
        waitFor("agent:$session")
        Assert.assertFalse("the page begins with agents alone", compose.exists("room:room-1"))
        Assert.assertFalse(compose.exists("narrowed-kind"))
        filter("filter-kind:rooms")
        compose.gone("agent:$session")
        waitFor("room:room-1")
        waitFor("narrowed-kind")
        // Somebody who waits for an answer is never hidden silently.
        waitFor("show-hidden-needs")
        compose.screenshot("inbox-filtered")
        compose.onNodeWithTag("show-hidden-needs").performClick()
        waitFor("agent:gregor")
        filter("filter-engine:grok")
        compose.gone("agent:$session")
        waitFor("agent:gregor")
        waitFor("narrowed-engine")
        compose.onNodeWithTag("narrowed-engine").performClick()
        waitFor("agent:$session")
    }

    @Test fun recentShowsWhoIsOfflineAndTheQuietRoomsOnRequest() {
        fleet.agents += InboxFleet.agentJson("olga", "Olga", "Nightly run", state = "ended", summary = "All 412 tests passed.")
        fleet.rooms += InboxFleet.roomJson("quiet", "Old release", members = listOf(Triple("Claudia", "claude", false)), snippet = "Done.", author = "Claudia")
        start()
        filter("filter-kind:all")
        listTo("section:recent")
        Assert.assertFalse(compose.exists("agent:olga"))
        compose.onNodeWithTag("section:recent").performClick()
        listTo("agent:olga")
        waitFor("agent:olga")
        listTo("room:quiet")
        compose.screenshot("inbox-recent")
        listTo("agent:olga")
        compose.onNodeWithTag("agent:olga").performClick()
        waitFor("screen-conversation")
    }

    @Test fun unresolvedNoticesDoNotKeepOfflineAndEndedChatsInTheActiveList() {
        for (state in listOf("offline", "ended", "working")) fleet.agents += InboxFleet.agentJson("important-$state", "Ina", "$state review", state = state, engine = "grok")
            .put("attention", JSONObject().put("severity", "blocker").put("summary", "Review needed"))
        start()
        waitFor("agent:important-working")
        Assert.assertFalse(compose.exists("agent:important-offline"))
        Assert.assertFalse(compose.exists("agent:important-ended"))
        waitFor("agent:important-working")
    }

    @Test fun oldImportantNoticesStayOutOfPendingAcrossReadsAndNewQuestionsStillSurface() {
        val notice = JSONObject().put("id", "n1").put("severity", "important").put("summary", "Earlier update")
        val agent = fleet.agent(session).put("notices", JSONArray().put(notice)).put("attention", notice).put("needs_operator", JSONObject.NULL)
        start()
        Assert.assertEquals(0, inboxBadgeCount())
        Assert.assertFalse(compose.exists("section:needsyou"))
        agent.put("needs_operator", JSONObject().put("kind", "question").put("summary", "Go ahead?"))
        changed()
        waitFor("section:needsyou")
        compose.waitUntil(10_000) { inboxBadgeCount() == 1 }
        agent.put("needs_operator", JSONObject.NULL)
        changed()
        compose.gone("section:needsyou")
        compose.waitUntil(10_000) { inboxBadgeCount() == 0 }
        waitFor("agent:$session")
    }

    @Test fun androidJsonNullNamesFallBackToSessionIdentity() {
        val unnamed = io.uggs.orchestrator.core.model.AppJson.decodeFromString(io.uggs.orchestrator.core.model.AgentSession.serializer(),
            """{"session_name":null,"launch_name":null,"task_title":null,"upstream_session_id":"33333333-cccc","id":"11111111-aaaa"}""")
        Assert.assertEquals(AgentTitle.Session("33333333"), agentTitle(unnamed))
        Assert.assertEquals(AgentTitle.Session("11111111"), agentTitle(unnamed.copy(upstreamSessionId = null)))
        Assert.assertEquals(AgentTitle.Unnamed, agentTitle(unnamed.copy(upstreamSessionId = null, id = "")))
        fleet.agents += InboxFleet.agentJson("11111111-aaaa", summary = "No names at all.").put("upstream_session_id", "33333333-cccc")
        start()
        waitFor("agent:11111111-aaaa")
        compose.onNodeWithText(context.getString(R.string.inbox_session, "33333333")).assertExists()
    }

    @Test fun retainedChatsSurviveOfflineAndEndedStatesWithoutRestoringClosedBadges() {
        start()
        compose.waitUntil(10_000) { unread()[session] == 1 }
        for (state in listOf("offline", "ended")) {
            fleet.agents[0] = InboxFleet.agentJson(session, "Carolina", "Inbox polish", "build-02.example.org", "/srv/companion", "$state retained history", state = state, replyCursor = 4, unread = 1)
            changed()
            compose.gone("agent:$session")
            if (state == "offline") Assert.assertEquals("a temporary loss keeps the unread reply", 1, unread()[session])
            else compose.waitUntil(10_000) { unread()[session] == null }
            fleet.agents[0] = InboxFleet.agentJson(session, "Carolina", "Inbox polish", "build-02.example.org", "/srv/companion", "Back again.", replyCursor = 4, unread = if (state == "ended") 0 else 1)
            changed()
            waitFor("agent:$session")
        }
        Assert.assertNull("an ended chat does not get its badge back", unread()[session])
    }

    @Test fun unreadOverviewSurvivesNetworkLossAndReconnect() {
        start()
        compose.waitUntil(10_000) { unread()[session] == 1 }
        compose.onNodeWithTag("agent:$session").assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription,
            context.getString(R.string.inbox_state_ready) + " · " + context.resources.getQuantityString(R.plurals.inbox_unread_replies, 1, 1)))
        // The next snapshot read fails (a gateway error; `available=false` on a reused connection read as an empty
        // snapshot in this harness): the rows and the unread reply stay, with the error above them.
        for (method in listOf("GET", "POST")) server.respond(method, "/agents") { CompanionTestServer.error(502, "bad_gateway") }
        changed()
        waitFor("inbox-error:agents", 20_000)
        compose.onNodeWithTag("agent:$session").assertExists()
        Assert.assertEquals(1, unread()[session])
        compose.screenshot("inbox-read-failed")
        fleet.serveAgents()
        compose.onNodeWithTag("inbox-list").performTouchInput { swipeDown() }
        compose.gone("inbox-error:agents", 20_000)
        compose.onNodeWithTag("agent:$session").assertExists()
        Assert.assertEquals(1, unread()[session])
    }

    @Test fun liveSummaryAndChatUpdateWithoutRefresh() {
        start()
        fleet.agents[0] = InboxFleet.agentJson(session, "Carolina", "Inbox polish", "build-02.example.org", "/srv/companion", "Build passed; deployment awaits your decision.", agoMs = 1_000)
        changed()
        compose.waitUntil(10_000) { lineHas(session, "Build passed; deployment awaits your decision.") }
        compose.screenshot("inbox-live-summary")
    }

    @Test fun coldStartPublishesHostsWhileMetadataKeepsChanging() {
        start()
        scenario?.close()
        launch()
        waitFor("nav-hosts", 15_000)
        changed(); changed("hosts")
        compose.onNodeWithTag("nav-hosts").performClick()
        waitFor("screen-hosts")
    }

    @Test fun chatsComeInSectionsAndAWaitingAgentLeads() {
        fleet.agents += InboxFleet.agentJson("work", "Wanda", "Build", state = "working", summary = "Compiling.")
        fleet.agents += InboxFleet.agentJson("sleepy", "Sol", "Nightly", state = "sleeping", summary = "Done for today.")
        start()
        waitFor("section:working")
        waitFor("section:ready")
        // A sleeping agent wakes on the next message: it is Ready, as in the console (slop review D-R4).
        waitFor("agent:sleepy")
        Assert.assertFalse("no Needs you section without a need", compose.exists("section:needsyou"))
        // Each chat sits under its own header, in the order Working, Ready.
        val top = { tag: String -> compose.onNodeWithTag(tag).fetchSemanticsNode().boundsInWindow.top }
        Assert.assertTrue(top("section:working") < top("agent:work") && top("agent:work") < top("section:ready"))
        Assert.assertTrue(top("section:ready") < top("agent:$session") && top("section:ready") < top("agent:sleepy"))
        compose.screenshot("inbox-sections")
        // A question moves its agent out of its section and into Needs you.
        InboxFleet.question(fleet.agent("work"), "Ship it?", "Yes", "Later")
        changed()
        waitFor("section:needsyou")
        waitForChoice("choice:work:yes")
        compose.gone("section:working")
        Assert.assertEquals("one row for the agent, under Needs you", 1, compose.onAllNodes(hasTestTag("agent:work")).fetchSemanticsNodes().size)
    }

    @Test fun aTabletOpensTheFirstNeedsYouChatOnceInsteadOfSelectAChat() {
        InboxFleet.question(fleet.agent(session), "Ship it?", "Yes", "Later")
        start()
        waitFor("agent:$session")
        org.junit.Assume.assumeTrue("two-pane windows only", compose.exists("pane-list"))
        waitFor("screen-conversation")
        Assert.assertFalse("no empty detail pane beside a waiting item", compose.exists("conversation-placeholder"))
        // Once per visit: closing the chat does not open it again.
        scenario!!.onActivity { it.onBackPressedDispatcher.onBackPressed() }
        waitFor("conversation-placeholder")
        compose.waitForIdle()
        Assert.assertFalse(compose.exists("screen-conversation"))
    }

    @Test fun anAskingAgentAloneIsNoEmptyList() {
        fleet.agents.clear()
        fleet.agents += InboxFleet.question(InboxFleet.agentJson("idle", "Ida", "Idle helper"), "Choose a target.", "Staging", "Production")
        server.seedPairing(); launch(); openAgents()
        waitFor("agent:idle", 20_000)
        waitForChoice("choice:idle:staging")
        Assert.assertFalse(compose.exists("inbox-empty"))
        compose.screenshot("inbox-question-alone")
        // Nobody is left: said in words, with the way to start somebody.
        compose.waitUntil(10_000) { server.liveOpen() }
        fleet.agents.clear()
        changed()
        compose.gone("agent:idle")
        waitFor("inbox-empty")
    }

    // ---- New in 1.0 ----

    @Test fun questionWithAnswerModeAppearsInNeedsYou() {
        fleet.agents += InboxFleet.question(InboxFleet.agentJson("ask", "Asta", "Deploy plan", engine = "codex"), "Where should it go?", "Staging", "Production", "Both", mode = "multi")
        start()
        waitFor("agent:ask")
        waitForChoice("choice:ask:staging")
        listOf("staging", "production", "both").forEach { compose.onNodeWithTag("choice:ask:$it").assertExists() }
        Assert.assertEquals("the agent is not also listed below", 1, compose.onAllNodesWithTag("agent:ask").fetchSemanticsNodes().size)
    }

    @Test fun liveAgentShowsWorkingWithConnectionPresence() {
        fleet.agents[0] = InboxFleet.agentJson(session, "Carolina", "Inbox polish", "build-02.example.org", "/srv/companion", "Running the tests.", state = "working")
        start()
        compose.waitUntil(5_000) { lineHas(session, "Running the tests.") }
        Assert.assertTrue("the timer counts the running turn", lineHas(session, context.getString(R.string.inbox_state_working).substringBefore(' ')))
    }

    @Test fun sleepingDaemonSessionStaysListed() {
        fleet.agents += InboxFleet.agentJson("sleeper", "Selma", "Say hello", state = "sleeping", engine = "kimi")
        start()
        waitFor("agent:sleeper")
        compose.waitUntil(5_000) { lineHas("sleeper", context.getString(R.string.inbox_state_sleeping)) }
    }

    @Test fun roomWithoutOnlineMemberIsHidden() {
        fleet.rooms += InboxFleet.roomJson("quiet", "Nobody home", members = listOf(Triple("Operator", "server", true), Triple("Claudia", "claude", false)))
        fleet.rooms += InboxFleet.roomJson("busy", "Release crew", members = listOf(Triple("Claudia", "claude", true)))
        start()
        filter("filter-kind:all")
        waitFor("room:busy")
        Assert.assertFalse("the operator alone does not keep a room listed", compose.exists("room:quiet"))
    }

    @Test fun roomsFollowTheLivePredicateOnServersWithoutTheLiveView() {
        fleet.install("inbox/me-legacy-rooms.json")
        fleet.rooms += InboxFleet.roomJson("quiet", "Nobody home", members = listOf(Triple("Claudia", "claude", false)))
        fleet.rooms += InboxFleet.roomJson("busy", "Release crew", members = listOf(Triple("Claudia", "claude", true)))
        start()
        filter("filter-kind:all")
        waitFor("room:busy")
        Assert.assertFalse(compose.exists("room:quiet"))
        Assert.assertTrue("the old server is asked for active rooms", server.requests("GET", "/rooms").any { it.query?.contains("view=active") == true })
    }

    @Test fun pullToRefreshRereadsEveryScope() {
        fleet.approvals = true
        start()
        val agents = agentReads().size
        val rooms = server.requests("GET", "/rooms").size
        val approvals = server.requests("GET", "/approvals").size
        compose.onNodeWithTag("inbox-list").performTouchInput { swipeDown() }
        compose.waitUntil(10_000) {
            agentReads().size > agents && server.requests("GET", "/rooms").size > rooms && server.requests("GET", "/approvals").size > approvals
        }
    }

    @Test fun longPressOpensTheQuickSheetWithMarkReadAndFollow() {
        start()
        compose.waitUntil(10_000) { unread()[session] == 1 }
        compose.onNodeWithTag("agent:$session").performTouchInput { longClick() }
        waitFor("sheet-inbox-quick")
        compose.onNodeWithTag("quick-open").assertExists()
        compose.onNodeWithTag("quick-follow").assertExists()
        compose.onNodeWithTag("quick-open-host").assertExists()
        compose.screenshot("inbox-quick-sheet")
        compose.onNodeWithTag("sheet-inbox-quick").printToLog("CompanionSemantics")
        compose.onNodeWithTag("quick-mark-read").performScrollTo().performClick()
        compose.gone("sheet-inbox-quick")
        compose.waitUntil(10_000) { unread()[session] == null }
    }

    @Test fun anAgentLeavingClosesItsQuickSheet() {
        start()
        compose.onNodeWithTag("agent:$session").performTouchInput { longClick() }
        waitFor("sheet-inbox-quick")
        fleet.agents[0] = InboxFleet.agentJson(session, state = "offline")
        changed()
        compose.gone("sheet-inbox-quick")
    }

    @Test fun rowsAreOneAccessibleNodeWithStateActionsAndLabelledLongPress() {
        fleet.agents += InboxFleet.question(InboxFleet.agentJson("idle", "Ida", "Idle helper"), "Choose a target.", "Staging", "Production")
        start()
        waitFor("agent:idle")
        compose.waitUntil(10_000) { unread()[session] == 1 }
        for (tag in listOf("agent:$session", "agent:idle")) {
            // The node TalkBack focuses (merged tree) carries the title, the state and both actions.
            val config = compose.onNodeWithTag(tag).fetchSemanticsNode().config
            Assert.assertTrue("$tag has its state", config.getOrElseNullable(SemanticsProperties.StateDescription) { null }?.isNotBlank() == true)
            Assert.assertTrue("$tag is the click target", SemanticsActions.OnClick in config)
            Assert.assertEquals("$tag names its long press", context.getString(R.string.inbox_more_actions), config.getOrElseNullable(SemanticsActions.OnLongClick) { null }?.label)
            Assert.assertTrue("$tag says its name", config.getOrElseNullable(SemanticsProperties.Text) { null }.orEmpty().any { it.text.contains("Carolina") || it.text.contains("Ida") })
        }
        // Semantics export for the design review (adb logcat -s CompanionSemantics).
        compose.onNodeWithTag("agent:idle").printToLog("CompanionSemantics")
        compose.onNodeWithTag("agent:$session").printToLog("CompanionSemantics")
    }

    @Test fun refusedAnswerBecomesNotSentWithItsTextEditAndDiscard() {
        fleet.agents += InboxFleet.question(InboxFleet.agentJson("idle", "Ida", "Idle helper"), "Choose a target.", "Staging", "Production")
        server.respond("POST", "/agents/idle/prompts/p1/answer") { CompanionTestServer.error(409, "agent_offline") }
        start()
        waitForChoice("choice:idle:staging")
        compose.onNodeWithTag("choice:idle:staging").performClick()
        compose.waitUntil(15_000) { tagged("failed-send:") }
        // The row shows what was not sent, so Discard is an informed choice.
        Assert.assertTrue(compose.onAllNodes(tagPrefix("failed-text:") and hasText("Staging", substring = true), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty())
        Assert.assertTrue(tagged("edit-send:"))
        Assert.assertFalse("the row is the feedback; no snackbar covers its buttons", compose.textExists("not accepted"))
        compose.screenshot("inbox-failed-send")
        // The Start button floats over the list: the list keeps clear room under its last row, so every action stays reachable.
        val before = inboxBadgeCount()
        compose.onNodeWithTag("inbox-list").performScrollToNode(tagPrefix("discard-send:"))
        compose.onNode(tagPrefix("discard-send:")).performClick()
        compose.waitUntil(10_000) { !tagged("failed-send:") }
        // AN6: the navigation badge drops the discarded send at once, not when the 10 s undo window ends.
        compose.waitUntil(3_000) { inboxBadgeCount() == before - 1 }
        // Discard can be undone while the snackbar is up: the row comes back unchanged.
        val undo = context.getString(R.string.inbox_undo)
        compose.waitUntil(5_000) { compose.textExists(undo) }
        compose.screenshot("inbox-discarded-undo")
        compose.onNodeWithText(undo).performClick()
        compose.waitUntil(10_000) { tagged("failed-send:") }
        Assert.assertTrue("the text is still there", compose.onAllNodes(tagPrefix("failed-text:") and hasText("Staging", substring = true), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty())
        // Without Undo the send leaves the outbox once the snackbar ends.
        compose.onNodeWithTag("inbox-list").performScrollToNode(tagPrefix("discard-send:"))
        compose.onNode(tagPrefix("discard-send:")).performClick()
        compose.waitUntil(20_000) { server.graph.session.value!!.outbox.snapshot.value.entries.none { it.failed } }
        Assert.assertFalse(tagged("failed-send:"))
    }

    /** The Inbox destination's count badge (0 without one). */
    private fun inboxBadgeCount(): Int = compose.onAllNodes(hasTestTag("nav-badge-count") and hasAnyAncestor(hasTestTag("nav-inbox")), useUnmergedTree = true)
        .fetchSemanticsNodes().firstOrNull()?.config?.getOrElseNullable(SemanticsProperties.ContentDescription) { null }?.firstOrNull()?.toIntOrNull() ?: 0

    @Test fun aSendThatKeepsFailingShowsItsDeliveryOnTheRow() {
        start()
        server.respond("POST", "/agents/$session/messages") { CompanionTestServer.error(503, "unavailable") }
        runBlocking { server.graph.session.value!!.transcripts.send(session, "Please deploy to staging.") }
        // "You: …" with the delivery glyph and word, inside the agent's row.
        compose.waitUntil(15_000) {
            compose.onAllNodes(hasText("Please deploy to staging.", substring = true) and hasAnyAncestor(line(session)), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
        }
        // After the first failed attempt the word says it is retrying.
        val retrying = context.getString(R.string.inbox_delivery_retrying_local)
        compose.waitUntil(15_000) { compose.onAllNodes(hasText(retrying, substring = true) and hasAnyAncestor(line(session)), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty() }
        compose.screenshot("inbox-delivery-retrying")
    }

    @Test fun checkAgainThatStaysUnknownSaysSo() {
        start()
        server.respond("POST", "/daemon-sessions") { CompanionTestServer.error(503, "unavailable") }
        val result = runBlocking {
            server.graph.session.value!!.starts.start(Host(id = 7, fqdn = "build-02.example.org", shortName = "build-02"), "claude", "Fix the flaky test", "Flaky test", "/srv/companion", false)
        }
        Assert.assertTrue("a 503 leaves the outcome unknown", result is StartResult.Unknown)
        compose.waitUntil(10_000) { inboxBadgeCount() == 1 }
        compose.onNodeWithTag("start-agent").performClick()
        compose.waitUntil(15_000) { tagged("check-start:") }
        compose.screenshot("inbox-unknown-start")
        val checks = server.requests("POST", "/daemon-sessions").size
        compose.onNode(tagPrefix("check-start:")).performClick()
        compose.waitUntil(15_000) { tagged("start-still-unknown:") }
        Assert.assertTrue("the same request went again", server.requests("POST", "/daemon-sessions").size > checks)
        compose.screenshot("inbox-unknown-start-checked")
    }

    @Test fun stopAsksFirstForAnOwnDaemonSession() {
        fleet.agents += InboxFleet.agentJson("sleeper", "Selma", "Say hello", state = "sleeping", engine = "kimi")
        start()
        waitFor("agent:sleeper")
        compose.onNodeWithTag("agent:sleeper").performTouchInput { longClick() }
        waitFor("quick-stop")
        compose.screenshot("inbox-quick-sheet-stop")
        compose.onNodeWithTag("quick-stop").performScrollTo().performClick()
        compose.waitUntil(10_000) { compose.textExists(context.getString(R.string.inbox_stop_title)) }
        Assert.assertTrue("the dialog names the agent, not only its host", compose.textExists(context.getString(R.string.inbox_stop_body, "Selma · Say hello", "build01")))
        compose.screenshot("inbox-stop-dialog")
        Assert.assertTrue("nothing stops before the confirmation", server.requests.none { it.method == "POST" && it.path.contains("stop") })
    }

    @Test fun stopKeepsItsDialogWhileRunningAndSaysWhyItFailed() {
        fleet.agents += InboxFleet.agentJson("sleeper", "Selma", "Say hello", state = "sleeping", engine = "kimi")
        server.respond("POST", "/daemon-sessions/sleeper/stop") { CompanionTestServer.error(503, "unavailable").setHeadersDelay(3, TimeUnit.SECONDS) }
        start()
        waitFor("agent:sleeper")
        compose.onNodeWithTag("agent:sleeper").performTouchInput { longClick() }
        waitFor("quick-stop")
        compose.onNodeWithTag("quick-stop").performScrollTo().performClick()
        // The quick sheet's "Stop agent" row has the same words; the confirm is the one in the dialog.
        val confirm = hasText(context.getString(R.string.inbox_stop_confirm)) and hasClickAction() and hasAnyAncestor(isDialog())
        val cancel = hasText(context.getString(R.string.action_cancel)) and hasClickAction()
        compose.waitUntil(10_000) { compose.onAllNodes(confirm).fetchSemanticsNodes().isNotEmpty() }
        compose.onNode(confirm).performClick()
        // While the stop runs the dialog stays and neither button reacts.
        compose.waitUntil(5_000) { server.requests.any { it.method == "POST" && it.path.endsWith("/sleeper/stop") } }
        // While it runs the confirm button says so (spinner + "Stopping…"), it never just greys out (AN7 R1-20).
        compose.onNodeWithTag("confirm-dialog-confirm").assertIsNotEnabled()
        Assert.assertTrue(compose.textExists(context.getString(R.string.action_stopping)))
        compose.onNode(cancel).assertIsNotEnabled()
        compose.screenshot("inbox-stop-running")
        // Refused: the reason is in the dialog and Stop can be tried again.
        val problem = context.getString(R.string.inbox_problem_stop)
        compose.waitUntil(15_000) { compose.textExists(problem) }
        compose.onNode(confirm).assertIsEnabled()
        compose.onNode(cancel).assertIsEnabled()
        Assert.assertTrue(compose.textExists(context.getString(R.string.inbox_stop_body, "Selma · Say hello", "build01")))
        compose.screenshot("inbox-stop-failed")
        // Accepted: the dialog closes.
        server.on("POST", "/daemon-sessions/sleeper/stop") { """{"session_id":"sleeper","status":"stopping"}""" }
        compose.onNode(confirm).performClick()
        compose.waitUntil(15_000) { !compose.textExists(problem) && !compose.textExists(context.getString(R.string.inbox_stop_title)) }
    }

    @Test fun longPressOnARoomOpensItsSheet() {
        fleet.rooms += InboxFleet.roomJson("busy", "Release crew", members = listOf(Triple("Claudia", "claude", true), Triple("Kai", "codex", false)),
            snippet = "Release notes are ready.", author = "Claudia")
        start()
        filter("filter-kind:all")
        waitFor("room:busy")
        compose.onNodeWithTag("room:busy").performTouchInput { longClick() }
        waitFor("sheet-inbox-quick")
        compose.screenshot("inbox-room-sheet")
    }

    @Test fun unnamedSessionsAreToldApartByTheirShortId() {
        fleet.agents += InboxFleet.agentJson("aaaa1111-0000-4000-8000-000000000001", summary = "Waiting for input.", cwd = "/srv/shared")
        fleet.agents += InboxFleet.agentJson("bbbb2222-0000-4000-8000-000000000002", summary = "Waiting for input.", cwd = "/srv/shared", engine = "codex")
        start()
        waitFor("agent:bbbb2222-0000-4000-8000-000000000002")
        // Same host, folder and preview: the short session id is the only difference (docs/android-design.md, Exceptions).
        compose.onNodeWithText(context.getString(R.string.inbox_session, "aaaa1111")).assertExists()
        compose.onNodeWithText(context.getString(R.string.inbox_session, "bbbb2222")).assertExists()
        compose.screenshot("inbox-unnamed-sessions")
    }

    @Test fun theFirstReadShowsTheSkeleton() {
        val body = JSONObject().put("agents", JSONArray(fleet.agents.toList())).put("generated_at", InboxFleet.iso(0)).toString()
        for (method in listOf("GET", "POST")) server.respond(method, "/agents") { CompanionTestServer.ok(body).setHeadersDelay(4, TimeUnit.SECONDS) }
        server.seedPairing(); launch(); openAgents()
        waitFor("inbox-loading", 20_000)
        compose.screenshot("inbox-loading")
        waitFor("agent:$session", 20_000)
    }

    @Test fun offlineInboxSaysMessagesSendWhenOnline() {
        start()
        // The live link goes down and stays down; the message cannot go out either, so it waits in the outbox.
        server.liveBlocked.set(true)
        server.respond("POST", "/agents/$session/messages") { CompanionTestServer.error(503, "unavailable") }
        server.dropLive()
        compose.waitUntil(15_000) { !server.liveOpen() }
        runBlocking { server.graph.session.value!!.transcripts.send(session, "Ship it when you are back.") }
        val offline = context.getString(R.string.inbox_delivery_offline)
        compose.waitUntil(20_000) { compose.onAllNodes(hasText(offline, substring = true) and hasAnyAncestor(line(session)), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty() }
        compose.screenshot("inbox-offline")
    }

    @Test fun followSwitchMovesAtOnceAndRollsBackWhenRefused() {
        server.respond("PUT", "/agents/$session/follow") { CompanionTestServer.error(503, "unavailable").setHeadersDelay(3, TimeUnit.SECONDS) }
        start()
        compose.onNodeWithTag("agent:$session").performTouchInput { longClick() }
        waitFor("quick-follow")
        compose.onNodeWithTag("quick-follow").assert(SemanticsMatcher.expectValue(SemanticsProperties.ToggleableState, ToggleableState.Off))
        compose.onNodeWithTag("quick-follow").performClick()
        // Optimistic: the switch is on before the server answers ...
        compose.onNodeWithTag("quick-follow").assert(SemanticsMatcher.expectValue(SemanticsProperties.ToggleableState, ToggleableState.On))
        // ... and back off once it refuses (the snackbar says why).
        compose.waitUntil(15_000) {
            compose.onNodeWithTag("quick-follow").fetchSemanticsNode().config.getOrElseNullable(SemanticsProperties.ToggleableState) { null } == ToggleableState.Off
        }
    }

    @Test fun theOpenConversationIsSelectedInTheTwoPaneList() {
        start()
        compose.onNodeWithTag("agent:$session").performClick()
        waitFor("screen-conversation")
        // Two panes (tablet): the list stays and announces the open row as selected. A phone shows the conversation alone.
        if (compose.exists("inbox-list")) {
            compose.onNodeWithTag("agent:$session").assert(SemanticsMatcher.expectValue(SemanticsProperties.Selected, true))
            compose.onNodeWithTag("agent:$session").printToLog("CompanionSemantics")
            compose.screenshot("inbox-selected")
        }
    }

    @Test fun emptyInboxOffersStartAndRecent() {
        fleet.agents.clear()
        server.seedPairing(); launch(); openAgents()
        waitFor("inbox-empty", 20_000)
        compose.onNodeWithText(context.getString(R.string.inbox_start_agent)).assertExists()
        compose.screenshot("inbox-empty")
    }
}

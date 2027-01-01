package io.uggs.orchestrator

import android.Manifest
import android.app.Activity
import android.app.NotificationManager
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performImeAction
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import io.uggs.orchestrator.app.MainActivity
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.harness.CompanionTestServer
import io.uggs.orchestrator.harness.Fixtures
import io.uggs.orchestrator.harness.screenshot
import io.uggs.orchestrator.harness.waitForStillLayout
import io.uggs.orchestrator.harness.waitForTag
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.SocketPolicy
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.TimeUnit

/** Iris Chat in the app (docs/chat.md): a server that keeps conversations as the real one does, as far as the app can tell. */
@RunWith(AndroidJUnit4::class)
class ChatUiTest {
    @get:Rule(order = 0) val server = CompanionTestServer()
    @get:Rule(order = 1) val compose = createEmptyComposeRule()
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext

    private fun status(voice: String = "off", enabled: Boolean = true) = """{"enabled":$enabled,"available":$enabled,"reason":${if (enabled) "null" else "\"disabled\""},"default":{"engine":"claude","model":"opus","effort":"high"},"fleet_admin":true,
        "engines":[{"engine":"claude","available":true,"images":true,"documents":true,"web_search":true,"models":[{"id":"opus","label":"Claude Opus 5.6","efforts":["low","medium","high"],"default_effort":"high"},{"id":"haiku","label":"Claude Haiku 5.5","efforts":[],"default_effort":null}]},
                   {"engine":"codex","available":true,"images":true,"documents":false,"web_search":true,"models":[{"id":"gpt","label":"GPT-6","efforts":["low","high"],"default_effort":"high"}]}],
        "limits":{"text_chars":200000,"files":10,"file_bytes":31457280,"accept":["*/*"]},"voice":{"state":"$voice","bytes":0,"done":0,"error":null,"voices":["F2"]}}"""
    private fun row(id: String, title: String, extra: String = "") = """{"id":"$id","title":"$title","selection":{"engine":"claude","model":"opus","effort":"high"},"created_at":"2026-12-29T09:00:00Z","updated_at":"${java.time.Instant.now()}"$extra}"""
    private fun words(id: String, role: String, text: String, parent: String? = null, status: String = "complete", more: String = "") =
        """{"id":"$id","parent_id":${parent?.let { "\"$it\"" }},"role":"$role","created_at":"2026-12-29T09:00:00Z","status":"$status","files":[],"siblings":["$id"],"selection":{"engine":"claude","model":"opus","effort":"high"},"parts":[$more${if (text.isEmpty()) "" else """{"type":"text","text":${JSONObject.quote(text)}}"""}]}"""
    private fun list(vararg rows: String) = server.on("GET", "/chat/conversations") { """{"conversations":[${rows.joinToString()}],"next_cursor":null}""" }
    private fun conversation(id: String, title: String, vararg messages: String, extra: String = "", documents: String = "") =
        server.on("GET", "/chat/conversations/$id") { """{"conversation":${row(id, title, extra)},"messages":[${messages.joinToString()}],"run":null,"documents":[$documents]}""" }

    @Before fun setup() {
        if (Build.VERSION.SDK_INT >= 33) instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
        val me = JSONObject(Fixtures.read("shell/me-operator.json"))
        me.put("capabilities", JSONArray(me.getJSONArray("capabilities").let { all -> (0 until all.length()).map(all::getString) } + "chat.use")).put("chat_protocol", 1).put("chat", true)
        server.me = me.toString()
        server.on("GET", "/chat/status") { status() }
        server.on("GET", "/chat/settings") { """{"instructions":"","memory_enabled":true,"selection":null,"time_zone":null}""" }
        server.on("GET", "/chat/projects") { """{"projects":[{"id":"p1","name":"Garten","conversations":2,"files":1,"writable":true}],"can_connect":true}""" }
        list()
    }
    @After fun close() {
        // Not scenario.close(): it waits in vain once a notification was opened (see PushUiTest.finishAll).
        val monitor = ActivityLifecycleMonitorRegistry.getInstance()
        fun open(): List<Activity> { var found = emptyList<Activity>(); instrumentation.runOnMainSync { found = (Stage.entries - Stage.DESTROYED).flatMap { monitor.getActivitiesInStage(it) } }; return found }
        val left = open()
        instrumentation.runOnMainSync { left.forEach { it.finish() } }
        until("the app is closed") { open().isEmpty() }
        context.getSystemService(NotificationManager::class.java).cancelAll()
    }

    private fun launch(intent: Intent? = null, before: (SessionGraph) -> Unit = {}) {
        server.seedPairing()
        // A choice of the device, which outlives the test that made it.
        until("the session is there") { server.graph.session.value != null }
        instrumentation.runOnMainSync { server.graph.session.value!!.let { it.chatPrefs.setWebSearch(true); before(it) } }
        if (intent == null) ActivityScenario.launch(MainActivity::class.java) else ActivityScenario.launch<MainActivity>(intent)
    }
    private fun link(uri: String) = Intent(Intent.ACTION_VIEW, Uri.parse(uri)).setClass(context, MainActivity::class.java)
    private fun waitFor(tag: String) = compose.waitForTag(tag)
    private fun waitText(text: String) = compose.waitUntil(15_000) { compose.onAllNodesWithText(text, substring = true).fetchSemanticsNodes().isNotEmpty() }
    private fun tap(tag: String) = compose.onNodeWithTag(tag).performClick()
    /** In a wide window the list stands beside the page. */
    private fun openList() { if (compose.exists("chat-open-list")) { tap("chat-open-list"); compose.waitForStillLayout() } }
    private fun show(tag: String) = compose.onNodeWithTag("chat-messages").performScrollToNode(hasTestTag(tag))
    /** Through the rule: what a tap starts goes on only while the test's clock runs. */
    private fun until(what: String, check: () -> Boolean) = compose.waitUntil(what, 10_000, check)

    @Test fun aNewConversationIsWrittenAnsweredLiveAndStopsWithATap() {
        launch()
        waitFor("nav-chat")
        // Five places in the bar: Settings has gone up to Overview. The rail of a wide window has room for all.
        if (!compose.exists("nav-rail")) {
            assertTrue(compose.onAllNodesWithTag("nav-settings").fetchSemanticsNodes().isEmpty())
            waitFor("overview-settings")
        }
        tap("nav-chat")
        waitFor("chat-greeting")
        compose.onNodeWithTag("chat-greeting").assertTextContains("Chris", substring = true)
        compose.onNodeWithTag("chat-send").assertIsNotEnabled()
        compose.screenshot("chat-new")

        var made = ""
        val stream = "id: 1\nevent: delta\ndata: {\"part\":0,\"type\":\"text\",\"text\":\"Etwa **sieben** Minuten\"}\n\n"
        compose.onNodeWithTag("chat-field").performTextInput("Wie lange kocht ein Ei?")
        compose.onNodeWithTag("chat-send").assertIsEnabled()
        // The conversation's id is the app's own, so its routes are made when it is known.
        server.respond("POST", "/chat/conversations") {
            made = JSONObject(server.requests("POST", "/chat/conversations").last().body).getString("id")
            server.on("POST", "/chat/conversations/$made/messages") { """{"message":${words("q", "user", "Wie lange kocht ein Ei?")},"answer":${words("a", "assistant", "", "q", "running")},"run":{"id":"a","message_id":"a","started_at":""}}""" }
            server.on("GET", "/chat/conversations/$made") { """{"conversation":${row(made, "Eier kochen")},"messages":[${words("q", "user", "Wie lange kocht ein Ei?")},${words("a", "assistant", "", "q", "running")}],"run":{"id":"a","message_id":"a","started_at":""},"documents":[]}""" }
            server.respond("GET", "/chat/runs/a/events") { MockResponse().setHeader("Content-Type", "text/event-stream").setBody(stream).setSocketPolicy(SocketPolicy.KEEP_OPEN) }
            server.respond("POST", "/chat/runs/a/stop") {
                conversation(made, "Eier kochen", words("q", "user", "Wie lange kocht ein Ei?"), words("a", "assistant", "Etwa **sieben** Minuten", "q", "stopped"))
                server.respond("GET", "/chat/runs/a/events") { CompanionTestServer.error(404, "not_found") }
                CompanionTestServer.ok("""{"stopped":true}""")
            }
            CompanionTestServer.ok("{}")
        }
        tap("chat-send")
        waitText("Etwa sieben Minuten")
        waitFor("chat-stop")
        compose.onNodeWithTag("chat-field").assertTextContains("")
        val sent = JSONObject(server.requests("POST", "/chat/conversations/$made/messages").single().body)
        assertEquals("Wie lange kocht ein Ei?", sent.getString("text"))
        assertTrue(sent.isNull("parent_id") && sent.has("parent_id"))
        assertTrue(sent.getBoolean("web_search"))
        assertEquals("opus", sent.getJSONObject("selection").getString("model"))
        // In a conversation the bar gives way to the field.
        assertTrue(compose.onAllNodesWithTag("nav-bar").fetchSemanticsNodes().isEmpty())
        tap("chat-stop")
        waitFor("answer-ending")
        waitText("Eier kochen")
        compose.screenshot("chat-stopped")
    }

    @Test fun anAnswerShowsWhatItDidAndACardWaitsForATap() {
        val parts = """{"type":"thinking","text":"Erst suchen, dann rechnen."},{"type":"search","id":"s","query":"Eier kochen","results":[{"url":"https://www.example.org/ei","title":"Das perfekte Ei"}]},
            {"type":"tool","id":"t","name":"x","label":"Read the runbook","state":"ok"},{"type":"code","id":"c","language":"python","code":"print(7)","output":"7","state":"ok"},
            {"type":"research","id":"r","title":"Eier in Europa","state":"done","sources":12,"questions":[{"question":"Wie viele?","state":"done","pages":4,"findings":3}]},
            {"type":"document","document":{"id":"d","title":"Rezept","kind":"markdown","language":null,"version":2}},{"type":"file","file":{"id":"f","name":"eier.csv","media_type":"text/csv","size_bytes":2048,"kind":"table"}},
            {"type":"action","action":{"id":"k","kind":"request_work","title":"Give Sabina a task","detail":[{"label":"Agent","value":"Sabina"}],"text":"Koche ein Ei.","confirm":"Send task","state":"pending","result":null}},
            {"type":"action","action":{"id":"z","kind":"admin_change","title":"x","detail":[],"text":"","confirm":"","state":"pending","result":null,"change":{"title":"Remove web01","target":{"label":"Host","name":"web01"},"changes":[{"field":"a","label":"State","before":"active","after":"removed"}],"consequences":["Its sessions end."],"risk":"danger","confirm_label":"Remove host","confirm_text":"web01"}}},"""
        list(row("c", "Eier kochen"))
        conversation("c", "Eier kochen", words("q", "user", "Und jetzt?"), words("a", "assistant", "## Ergebnis\n\n| Größe | Minuten |\n| --- | --- |\n| M | 7 |\n\n- weich\n- hart", "q", more = parts))
        val decided = { id: String, state: String -> """{"id":"$id","kind":"request_work","title":"Give Sabina a task","detail":[],"text":"Koche ein Ei.","confirm":"Send task","state":"$state","result":"Sabina has it."}""" }
        server.on("POST", "/chat/actions/k/decision") { decided("k", "done") }
        server.on("POST", "/chat/actions/z/decision") { decided("z", "done") }
        launch(link("orchestrator://iris/c"))
        waitText("Ergebnis")
        compose.screenshot("chat-answer-end")
        for (tag in listOf("research", "document-card", "file-card", "action-card")) { show(tag); compose.onAllNodesWithTag(tag).onFirst().assertExists() }
        compose.onNodeWithTag("chat-messages").performScrollToNode(hasText("Erst suchen", substring = true).or(hasText("Hat nachgedacht")).or(hasText("Thought about it")))
        compose.screenshot("chat-answer")

        // Somebody who scrolled up stays where they are, also when the card changes under their finger.
        compose.onNodeWithTag("chat-messages").performTouchInput { swipeDown() }
        compose.onNodeWithTag("chat-messages").performScrollToNode(hasText("Send task"))
        compose.screenshot("chat-card")
        compose.onNodeWithText("Send task").performClick()
        until("approved") { server.requests("POST", "/chat/actions/k/decision").isNotEmpty() }
        assertEquals("""{"approve":true}""", server.requests("POST", "/chat/actions/k/decision").single().body)
        waitText("Sabina has it.")

        // A dangerous change wants its name typed.
        compose.onNodeWithTag("chat-messages").performScrollToNode(hasText("Remove host"))
        compose.onNodeWithText("Remove host").assertIsNotEnabled()
        compose.onNodeWithTag("card-confirm-text").performTextInput("web01")
        compose.screenshot("chat-card-danger")
        compose.waitUntil("the button it unlocks is in view", 10_000) { runCatching { compose.onNodeWithText("Remove host").assertIsDisplayed() }.isSuccess }
        compose.onNodeWithText("Remove host").performClick()
        until("removed") { server.requests("POST", "/chat/actions/z/decision").isNotEmpty() }
        assertEquals("web01", JSONObject(server.requests("POST", "/chat/actions/z/decision").single().body).getString("confirm_text"))
    }

    @Test fun theListIsSearchedAndItsRowsCanBeChanged() {
        list(row("c", "Eier kochen", ""","unread":true"""), row("d", "Alte Reise", ""","pinned":true"""))
        conversation("c", "Eier kochen", words("q", "user", "Hallo"), words("a", "assistant", "Hallo Chris", "q"), extra = ""","unread":true""")
        server.on("GET", "/chat/search") { """{"results":[{"conversation_id":"e","message_id":"m","title":"Küche","role":"assistant","excerpt":"… das Ei …","created_at":"2026-12-01T10:00:00Z"}],"complete":true}""" }
        server.on("PATCH", "/chat/conversations/c") { "{}" }
        server.on("POST", "/chat/conversations/c/seen") { "{}" }
        launch(link("orchestrator://iris"))
        waitFor("chat-greeting")
        compose.waitUntil(15_000) { compose.onAllNodesWithTag("nav-badge-count", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty() }
        openList()
        waitFor("chat-row")
        assertEquals(2, compose.onAllNodesWithTag("chat-row").fetchSemanticsNodes().size)
        compose.screenshot("chat-list")
        compose.onNodeWithTag("chat-search").performTextInput("Ei")
        waitFor("chat-hit")
        assertTrue("a search has the room for what it finds", !compose.exists("chat-settings"))
        compose.screenshot("chat-list-search")
        tap("chat-search-clear")
        // The keyboard is still open: conversations stay in view above it.
        compose.waitUntil("the list is back", 10_000) { compose.exists("chat-new") && compose.exists("chat-row") }
        compose.onNodeWithTag("chat-search").performImeAction()
        compose.waitForStillLayout()

        compose.onNodeWithText("Eier kochen").performTouchInput { longClick() }
        waitFor("chat-row-sheet")
        compose.screenshot("chat-row-actions")
        tap("row-rename")
        waitFor("chat-rename")
        compose.onNodeWithTag("chat-rename").performTextReplacement("Frühstück")
        tap("confirm-dialog-confirm")
        until("renamed") { server.requests("PATCH", "/chat/conversations/c").any { it.body == """{"title":"Frühstück"}""" } }

        waitFor("chat-row")
        compose.waitForStillLayout()
        compose.onAllNodesWithTag("chat-row").onLast().performClick()
        waitText("Hallo Chris")
        // Looked at: the server is told, once.
        until("seen") { server.requests("POST", "/chat/conversations/c/seen").isNotEmpty() }
    }

    @Test fun modelAndSwitchesGoWithTheMessage() {
        launch(link("orchestrator://iris"))
        waitFor("chat-greeting")
        tap("chat-model")
        waitFor("chat-model-sheet")
        compose.screenshot("chat-model")
        tap("model-haiku")
        compose.waitUntil(5_000) { compose.onAllNodesWithTag("chat-model-sheet").fetchSemanticsNodes().isEmpty() }
        tap("chat-add")
        waitFor("chat-add-sheet")
        tap("chat-temporary"); tap("chat-fleet-admin"); tap("chat-web-search")
        compose.screenshot("chat-add")
        tap("chat-research")
        waitFor("chat-research-on")
        waitFor("chat-admin-on")
        waitFor("chat-temporary-note")
        server.respond("POST", "/chat/conversations") { CompanionTestServer.error(503, "chat_disabled", "The chat is switched off") }
        compose.onNodeWithTag("chat-field").performTextInput("Was ist los?")
        tap("chat-send")
        waitFor("chat-problem")
        compose.onNodeWithTag("chat-field").assertTextContains("Was ist los?")
        val made = JSONObject(server.requests("POST", "/chat/conversations").single().body)
        assertTrue(made.getBoolean("temporary") && made.getBoolean("fleet_admin"))
        assertEquals("haiku", made.getJSONObject("selection").getString("model"))
        // Once more under the same id: the server may have made it after all.
        tap("chat-send")
        until("sent again") { server.requests("POST", "/chat/conversations").size == 2 }
        assertEquals(made.getString("id"), JSONObject(server.requests("POST", "/chat/conversations")[1].body).getString("id"))
    }

    /** It stays in the list, unlike a temporary one, so the server has to be told. */
    @Test fun aChatWithoutMemorySaysSoAndCanBeSwitchedBack() {
        conversation("c", "Roses", words("q", "user", "Hello"), words("a", "assistant", "Hi", "q"), extra = ""","memory_off":true""")
        list(row("c", "Roses"))
        launch(link("orchestrator://iris"))
        waitFor("chat-greeting")
        tap("chat-add")
        waitFor("chat-add-sheet")
        compose.onNodeWithTag("chat-memory-off").performScrollTo().performClick()
        compose.screenshot("chat-memory-off")
        instrumentation.sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK)
        waitFor("chat-memory-off-on")
        waitFor("chat-memory-off-note")
        server.respond("POST", "/chat/conversations") { CompanionTestServer.error(503, "chat_disabled", "The chat is switched off") }
        compose.onNodeWithTag("chat-field").performTextInput("Without prejudice")
        tap("chat-send")
        waitFor("chat-problem")
        assertTrue(JSONObject(server.requests("POST", "/chat/conversations").single().body).getBoolean("memory_off"))
    }

    /** A message that is sent before the conversation is known would begin a second branch and hide the rest. */
    @Test fun aDraftStandsInTheFieldAndIsSentOnlyBehindTheNewestMessage() {
        list(row("c", "Eier kochen"))
        server.respond("GET", "/chat/conversations/c") { CompanionTestServer.error(503, "unavailable") }
        launch(link("orchestrator://iris/c")) { it.chatDrafts.setText("c", "Halb fertig") }
        waitFor("chat-composer")
        compose.onNodeWithTag("chat-field").assertTextContains("Halb fertig")
        waitText(context.getString(R.string.action_retry))
        compose.onNodeWithTag("chat-send").assertIsNotEnabled()
        compose.screenshot("chat-not-read")
        compose.onNode(hasText("Eier kochen") and hasAnyAncestor(hasTestTag("screen-chat")), useUnmergedTree = true).assertIsDisplayed()

        conversation("c", "Eier kochen", words("q", "user", "Wie lange?"), words("a", "assistant", "Sieben Minuten", "q"))
        server.respond("POST", "/chat/conversations/c/messages") { CompanionTestServer.error(409, "chat_run_active").setBodyDelay(1500, TimeUnit.MILLISECONDS) }
        compose.onNodeWithText(context.getString(R.string.action_retry)).performClick()
        waitText("Sieben Minuten")
        compose.onNodeWithTag("chat-send").assertIsEnabled()
        tap("chat-send")
        until("sent") { server.requests("POST", "/chat/conversations/c/messages").isNotEmpty() }
        assertEquals("a", JSONObject(server.requests("POST", "/chat/conversations/c/messages").single().body).getString("parent_id"))
        // Whoever turns to something else meanwhile finds the failure at the draft.
        compose.onNodeWithContentDescription(context.getString(R.string.ichat_new)).performClick()
        waitFor("chat-greeting")
        until("the answer to the send is there") { server.graph.session.value!!.chatDrafts.current("c").notSent != null }
        openList()
        compose.onNodeWithTag("chat-row").performClick()
        waitFor("chat-problem")
        compose.onNodeWithTag("chat-field").assertTextContains("Halb fertig")
    }

    @Test fun aQuestionIsAskedAgainInOtherWords() {
        list(row("c", "Eier kochen"))
        conversation("c", "Eier kochen", words("q", "user", "Wie lange?", "p"), words("a", "assistant", "Sieben Minuten", "q"))
        server.respond("POST", "/chat/conversations/c/messages") { CompanionTestServer.error(409, "chat_run_active") }
        launch(link("orchestrator://iris/c"))
        waitText("Sieben Minuten")
        // What stands in the field waits while a question is changed, and comes back.
        compose.onNodeWithTag("chat-field").performTextInput("Später fragen")
        tap("message-edit")
        waitFor("chat-editing")
        compose.onNodeWithTag("chat-field").assertTextContains("Wie lange?")
        compose.onNodeWithContentDescription(context.getString(R.string.ichat_editing_stop)).performClick()
        compose.waitUntil(5_000) { compose.onAllNodesWithTag("chat-editing").fetchSemanticsNodes().isEmpty() }
        compose.onNodeWithTag("chat-field").assertTextContains("Später fragen")
        tap("message-edit")
        waitFor("chat-editing")
        compose.onNodeWithTag("chat-field").performTextReplacement("Wie lange genau?")
        SystemClock.sleep(1500)
        compose.screenshot("chat-editing")
        tap("chat-send")
        waitFor("chat-problem")
        val sent = JSONObject(server.requests("POST", "/chat/conversations/c/messages").single().body)
        assertEquals("it takes the place of the first", "p", sent.getString("parent_id"))
        assertEquals("Wie lange genau?", sent.getString("text"))
    }

    @Test fun aPushLeadsToTheAnswerAndGoesWithIt() {
        list(row("c", "Eier kochen"))
        conversation("c", "Eier kochen", words("q", "user", "Hallo"), words("a", "assistant", "Hallo Chris", "q"))
        launch()
        waitFor("screen-overview")
        val manager = context.getSystemService(NotificationManager::class.java)
        val push = mapOf("kind" to "chat", "device_id" to server.deviceId, "notification_id" to java.util.UUID.randomUUID().toString(), "conversation_id" to "c", "title" to "Eier kochen", "event" to "answer")
        server.push(push)
        until("it is posted") { manager.activeNotifications.any { it.tag == "iris:c" } }
        val shown = manager.activeNotifications.single { it.tag == "iris:c" }.notification
        assertFalse("the locked screen does not name it", shown.publicVersion.extras.toString().contains("Eier"))
        shown.contentIntent.send()
        waitText("Hallo Chris")
        until("it is gone") { manager.activeNotifications.none { it.tag == "iris:c" } }
        // Somebody looks: nothing to say.
        server.push(push + ("notification_id" to java.util.UUID.randomUUID().toString()))
        SystemClock.sleep(500)
        assertTrue(manager.activeNotifications.none { it.tag == "iris:c" })
    }

    @Test fun whatAnotherAppSharesBecomesADraft() {
        launch(Intent(Intent.ACTION_SEND).setClass(context, MainActivity::class.java).setType("text/plain").putExtra(Intent.EXTRA_SUBJECT, "Das perfekte Ei").putExtra(Intent.EXTRA_TEXT, "https://example.org/ei"))
        waitFor("chat-greeting")
        compose.waitUntil(10_000) { compose.onAllNodesWithText("https://example.org/ei", substring = true).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("chat-field").assertTextContains("Das perfekte Ei\nhttps://example.org/ei")
        assertTrue("nothing goes out by itself", server.requests("POST", "/chat/conversations").isEmpty())
    }

    @Test fun switchedOffItIsNotThereAndSwitchedOnItComes() {
        val on = server.me
        server.me = JSONObject(on).put("chat", false).toString()
        launch(link("orchestrator://iris"))
        waitFor("screen-not-available")
        assertTrue(compose.onAllNodesWithTag("nav-chat").fetchSemanticsNodes().isEmpty())
        until("the link is up") { server.liveOpen() }
        server.me = on
        server.changed("me")
        waitFor("nav-chat")
        tap("nav-chat")
        waitFor("chat-greeting")
        compose.onNodeWithTag("chat-field").assertIsDisplayed()
    }
}

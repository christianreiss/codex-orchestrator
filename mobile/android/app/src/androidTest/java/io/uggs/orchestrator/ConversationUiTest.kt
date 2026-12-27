package io.uggs.orchestrator

import android.content.Intent
import android.net.Uri
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.unit.sp
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.ComposeTestRule
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.app.MainActivity
import io.uggs.orchestrator.harness.CompanionTestServer
import io.uggs.orchestrator.harness.Fixtures
import io.uggs.orchestrator.harness.screenshot
import io.uggs.orchestrator.harness.waitForTag
import io.uggs.orchestrator.navigation.DeepLinks
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.RecordedRequest
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import androidx.compose.ui.test.performScrollTo
import org.junit.Assert
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * One direct conversation on the test server: the agent card (`POST /agents`), its
 * transcript (`GET /agents/{id}/events`, tail and `after=` pages with S6 `deliveries`), sends, answers and
 * withdrawals. Fixtures live in `androidTest/assets/fixtures/conversation/`; `{{ago:N}}` is N seconds ago.
 */
internal class ChatFixture(private val server: CompanionTestServer) {
    val session = "sess-liliana"
    val agent: JSONObject = JSONObject(fixture("agent.json"))
    val events = CopyOnWriteArrayList<JSONObject>()
    /** S6 delivery updates the next pages carry, by message id. */
    val deliveries = java.util.concurrent.ConcurrentHashMap<String, JSONObject>()
    /** Replaces the events answer (loading, errors). */
    @Volatile var eventsAnswer: ((RecordedRequest) -> MockResponse)? = null
    /** Replaces the send answer (refusals); the default accepts and appends a queued `user_message`. */
    @Volatile var sendAnswer: ((JSONObject) -> MockResponse)? = null
    /** Without the agent the card list is empty (an ended, removed conversation). */
    @Volatile var listed = true
    private val nextId = AtomicInteger(100)

    init {
        // The history comes first, so events a test adds before opening follow it.
        JSONObject(fixture("events.json")).getJSONArray("events").let { for (i in 0 until it.length()) events += it.getJSONObject(i) }
    }

    fun install(history: Boolean = true) {
        if (!history) events.clear()
        server.on("POST", "/agents") { JSONObject().put("agents", JSONArray(if (listed) listOf(agent) else emptyList())).toString() }
        server.respond("GET", "/agents/$session/events") { request -> eventsAnswer?.invoke(request) ?: CompanionTestServer.ok(page(request)) }
        server.respond("POST", "/agents/$session/messages") { request ->
            val body = JSONObject(lastBody("POST", "/agents/$session/messages"))
            sendAnswer?.invoke(body) ?: accept(body)
        }
    }

    /** The newest recorded body of [method] [path] (the harness reads the body before routing). */
    fun lastBody(method: String, path: String): String = server.requests(method, path).last().body

    private fun page(request: RecordedRequest): String {
        val after = request.requestUrl?.queryParameter("after")?.toLongOrNull()
        val list = events.filter { after == null || it.getLong("cursor") > after }
        val cursor = events.maxOfOrNull { it.getLong("cursor") } ?: 0
        return JSONObject().put("events", JSONArray(list)).put("next_cursor", cursor)
            .put("deliveries", JSONArray(deliveries.map { (id, d) -> JSONObject().put("message_id", id).put("delivery", d) })).toString()
    }

    private fun accept(body: JSONObject): MockResponse {
        val id = "m${nextId.incrementAndGet()}"
        val delivery = JSONObject().put("state", "queued").put("updated_at", iso(0))
        add("user_message", JSONObject().put("message_id", id).put("client_message_id", body.getString("client_message_id"))
            .put("text", body.optString("content")).put("delivery", delivery).also { p -> body.optJSONObject("metadata")?.let { p.put("metadata", it) } })
        return CompanionTestServer.ok(JSONObject().put("message_id", id).put("status", "queued").put("delivery", delivery).toString())
    }

    /** Appends a transcript event with the next cursor. */
    fun add(type: String, payload: JSONObject, agoSeconds: Long = 0): JSONObject {
        val cursor = (events.maxOfOrNull { it.getLong("cursor") } ?: 0) + 1
        return JSONObject().put("cursor", cursor).put("type", type).put("created_at", iso(agoSeconds)).put("payload", payload).also { events += it }
    }

    fun userMessage(id: String, text: String, state: String, reason: String? = null, agoSeconds: Long = 0): JSONObject =
        add("user_message", JSONObject().put("message_id", id).put("text", text)
            .put("delivery", JSONObject().put("state", state).put("updated_at", iso(agoSeconds)).also { d -> reason?.let { d.put("reason", it) } }), agoSeconds)

    /** A server S6 delivery update for [messageId], published with a live `changed` frame. */
    fun deliver(messageId: String, state: String, extra: JSONObject.() -> Unit = {}) {
        deliveries[messageId] = JSONObject().put("state", state).put("updated_at", iso(0)).apply(extra)
        changed()
    }

    fun changed() = server.changed("agents", listOf(session))

    fun cursorOf(messageId: String): Long = events.first { it.getJSONObject("payload").optString("message_id") == messageId }.getLong("cursor")

    companion object {
        fun iso(agoSeconds: Long): String = Instant.now().minusSeconds(agoSeconds).toString()
        fun render(text: String): String = Regex("\\{\\{ago:(\\d+)\\}\\}").replace(text) { iso(it.groupValues[1].toLong()) }
        fun fixture(name: String): String = render(Fixtures.read("conversation/$name"))
        /** The operator fixture with a console actor (`admin:1`), which room own-message detection needs. */
        fun operator(extra: JSONObject.() -> Unit = {}): String = JSONObject(Fixtures.read("shell/me-operator.json")).put("actor", "admin:1").apply(extra).toString()
    }
}

/** Opens [key] through its `orchestrator://chat/` link, as a notification or the inbox would. */
internal fun openConversation(key: String): ActivityScenario<MainActivity> {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    return ActivityScenario.launch(Intent(Intent.ACTION_VIEW, Uri.parse(DeepLinks.chat(key))).setClass(context, MainActivity::class.java))
}

internal fun ComposeTestRule.hasTag(tag: String) = onAllNodesWithTag(tag, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
internal fun ComposeTestRule.showsText(text: String) = onAllNodesWithText(text, substring = true, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()

/**
 * Waits until timeline row [tag] exists, scrolling the timeline to it: a conversation opens at its unread
 * divider, so with large text or a small screen the newest rows start below the fold and are not composed.
 */
internal fun ComposeTestRule.waitForRow(tag: String, timeout: Long = 15_000) {
    try {
        waitUntil(timeout) {
            if (!hasTag(tag) && hasTag("conversation-timeline")) runCatching { onNodeWithTag("conversation-timeline").performScrollToNode(hasTestTag(tag)) }
            hasTag(tag)
        }
    } catch (e: Throwable) {
        throw AssertionError("No timeline row tagged \"$tag\" after $timeout ms", e)
    }
}

/** The send button exists and is enabled. */
/** What the head reads out: name, state, host. */
internal fun ComposeTestRule.headSays(word: String): Boolean = onAllNodes(hasTestTag("conversation-header")).fetchSemanticsNodes()
    .any { node -> node.config.getOrNull(SemanticsProperties.ContentDescription).orEmpty().any { word in it } }

internal fun ComposeTestRule.canSend(): Boolean = onAllNodes(hasTestTag("composer-send")).fetchSemanticsNodes().any { !it.config.contains(SemanticsProperties.Disabled) }

/** The delivery semantics of bubble [key]: the word as description (latest) or state (glyph only). */
internal fun ComposeTestRule.deliveryOf(key: String): String? = onAllNodes(hasTestTag("delivery-state") and hasAnyAncestor(hasTestTag("delivery-$key")), useUnmergedTree = true)
    .fetchSemanticsNodes().firstOrNull()?.config?.let { config ->
        config.getOrElseNullable(SemanticsProperties.ContentDescription) { null }?.joinToString()
            ?: config.getOrElseNullable(SemanticsProperties.StateDescription) { null }
    }

internal fun ComposeTestRule.waitForDelivery(key: String, word: String, timeout: Long = 15_000) {
    try {
        waitUntil(timeout) {
            if (!hasTag("delivery-$key")) runCatching { onNodeWithTag("conversation-timeline").performScrollToNode(hasTestTag("delivery-$key")) }
            deliveryOf(key)?.startsWith(word) == true
        }
    } catch (e: Throwable) {
        throw AssertionError("delivery of $key is \"${deliveryOf(key)}\", expected \"$word\"", e)
    }
}

/** True when the word of [key] is drawn (description), false when only the glyph carries it (state). */
internal fun ComposeTestRule.deliveryWordShown(key: String): Boolean = onAllNodes(hasTestTag("delivery-state") and hasAnyAncestor(hasTestTag("delivery-$key")), useUnmergedTree = true)
    .fetchSemanticsNodes().first().config.getOrElseNullable(SemanticsProperties.ContentDescription) { null } != null

/** Direct conversations: timeline, delivery ladder, withdraw, decision bar, states. */
@RunWith(AndroidJUnit4::class)
class ConversationUiTest {
    @get:org.junit.Rule(order = 0) val server = CompanionTestServer()
    @get:org.junit.Rule(order = 1) val compose = createEmptyComposeRule()
    private val chat = ChatFixture(server)
    private var scenario: ActivityScenario<MainActivity>? = null
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private fun string(id: Int, vararg args: Any) = context.getString(id, *args)

    @After fun close() { scenario?.close() }

    private fun open(history: Boolean = true, wait: String = "conversation-timeline") {
        chat.install(history)
        pair()
        scenario = openConversation(chat.session)
        compose.waitForTag("screen-conversation", 20_000)
        compose.waitForTag(wait, 20_000)
    }

    /** Pairs with the test server. The transcript cache outlives the graph and every test reuses the session id: start without one. */
    private fun pair() {
        server.seedPairing()
        server.graph.session.value!!.transcripts.clear()
    }

    @Test fun markingOneBlockerResolvedClearsItAndKeepsTheChatAndFutureNotices() {
        val path = "/agents/${chat.session}/notices/resolve"
        val id = "e0805a40-a765-463f-8202-66c4e05ba575"
        val nextId = "9fa32d7b-d6f6-4d82-b61d-57b586724b79"
        val first = JSONObject().put("id", id).put("severity", "blocker").put("summary", "Disk full").put("since", ChatFixture.iso(100))
        val next = JSONObject().put("id", nextId).put("severity", "critical").put("summary", "Stop the job").put("since", ChatFixture.iso(0))
        chat.events.clear()
        chat.add("attention", JSONObject().put("notice_id", id).put("severity", "blocker").put("summary", "Disk full"), agoSeconds = 100)
        chat.agent.put("notices", JSONArray().put(first))
        server.respond("POST", path) { CompanionTestServer.error(502, "bad_gateway") }
        open()
        val button = "resolve-notice:$id"
        compose.waitForRow(button)
        compose.onNodeWithTag(button).performClick()
        waitForText(string(R.string.chat_problem_resolve))
        val original = JSONObject(chat.lastBody("POST", path))
        Assert.assertEquals(id, original.getString("notice_id"))
        Assert.assertTrue(original.getString("client_event_id").isNotBlank())
        server.on("POST", path) {
            chat.agent.put("notices", JSONArray())
            chat.add("attention_resolved", JSONObject().put("notice_id", id))
            "{}"
        }
        compose.onNodeWithTag(button).assertIsEnabled().performScrollTo().performClick()
        compose.waitUntil(10_000) { !compose.hasTag(button) && server.requests("POST", path).size == 2 }
        Assert.assertEquals(original.getString("client_event_id"), JSONObject(chat.lastBody("POST", path)).getString("client_event_id"))
        waitForText("Disk full")
        chat.agent.put("notices", JSONArray().put(next))
        chat.changed()
        compose.waitForRow("resolve-notice:$nextId")
        Assert.assertFalse(compose.hasTag(button))
    }

    @Test fun transcriptReaderCanSeeAnOpenNoticeWithoutResolvingIt() {
        server.me = ChatFixture.operator { put("capabilities", JSONArray(listOf("agent_portal.read", "agent_portal.reveal_transcript"))) }
        chat.agent.put("notices", JSONArray().put(JSONObject().put("id", "n1").put("severity", "important").put("summary", "Earlier result")))
        open(history = false)
        waitForText("Earlier result")
        Assert.assertFalse(compose.hasTag("resolve-notice:n1"))
    }

    private fun bubble(cursor: Long) = "message:$cursor"

    /** Focuses the composer and waits for the software keyboard. */
    private fun raiseKeyboard() {
        compose.onNodeWithTag("composer-field").performClick()
        compose.waitUntil(10_000) { imeTop() != null }
    }

    /** The window y where the keyboard begins, or null while it is hidden. */
    private fun imeTop(): Int? {
        var top: Int? = null
        scenario?.onActivity { activity ->
            val insets = ViewCompat.getRootWindowInsets(activity.window.decorView)
            if (insets?.isVisible(WindowInsetsCompat.Type.ime()) == true)
                top = activity.window.decorView.height - insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
        }
        return top
    }

    /** Each of [tags] is on screen and ends above the keyboard (the keyboard keeps the composer visible). */
    private fun assertAboveKeyboard(vararg tags: String) {
        val keyboard = imeTop() ?: error("the keyboard is not shown")
        for (tag in tags) {
            val bottom = compose.onNodeWithTag(tag).assertIsDisplayed().fetchSemanticsNode().boundsInWindow.bottom
            Assert.assertTrue("$tag ends at $bottom, the keyboard starts at $keyboard", bottom <= keyboard + 1)
        }
    }
    /** Every reply already read: the conversation opens at its end instead of the unread divider. */
    private fun readAll() { chat.agent.put("read_cursor", chat.events.filter { it.getString("type") == "assistant_message" }.maxOf { it.getLong("cursor") }) }
    private fun waitForText(text: String, timeout: Long = 15_000) = compose.waitUntil(timeout) { compose.showsText(text) }
    private fun scrollTo(tag: String) = compose.onNodeWithTag("conversation-timeline").performScrollToNode(hasTestTag(tag))

    private fun send(text: String) {
        compose.onNodeWithTag("composer-field").performTextReplacement(text)
        compose.waitForTag("composer-send")
        compose.onNodeWithTag("composer-send").performClick()
    }

    @Test fun historyShowsRepliesStepRunsAndTheUnreadDivider() {
        open()
        // Read up to cursor 2: the conversation opens on the divider before the first reply after it.
        compose.waitForTag("unread-divider")
        compose.waitForRow("bubble-${bubble(7)}")
        // The latest own message says its state; the older one keeps only the glyph.
        compose.waitForDelivery(bubble(6), string(R.string.chat_d_replied))
        Assert.assertTrue(compose.deliveryWordShown(bubble(6)))
        compose.waitForDelivery(bubble(1), string(R.string.chat_d_replied))
        val run = SemanticsMatcher("run") { it.config.getOrElseNullable(SemanticsProperties.TestTag) { null }?.startsWith("run-") == true }
        Assert.assertTrue("tool calls collapse into one run", compose.onAllNodes(run, useUnmergedTree = true).fetchSemanticsNodes().size == 1)
        Assert.assertFalse("older messages show the glyph only", compose.deliveryWordShown(bubble(1)))
        compose.onNodeWithTag("composer").assertIsDisplayed()
        compose.screenshot("conversation-history")
        scrollTo("unread-divider")
        compose.screenshot("conversation-unread")
    }

    @Test fun deliveryLadderShowsQueuedDeliveredReadWorkingReplied() {
        open()
        raiseKeyboard()
        send("Ship it once the FreeBSD check is green?")
        compose.waitUntil(10_000) { server.requests("POST", "/agents/${chat.session}/messages").isNotEmpty() }
        chat.changed()
        compose.waitUntil(15_000) { chat.events.any { it.getJSONObject("payload").optString("text").startsWith("Ship it") } }
        val id = chat.events.last().getJSONObject("payload").getString("message_id")
        val key = bubble(chat.cursorOf(id))
        compose.waitForDelivery(key, string(R.string.chat_d_queued))
        compose.waitForIdle()
        assertAboveKeyboard("composer", "delivery-$key")
        compose.screenshot("delivery-queued")
        chat.deliver(id, "delivered") { put("accepted_at", ChatFixture.iso(0)) }
        compose.waitForDelivery(key, string(R.string.chat_d_delivered))
        compose.screenshot("delivery-delivered")
        chat.deliver(id, "read") { put("read_at", ChatFixture.iso(0)) }
        compose.waitForDelivery(key, string(R.string.chat_d_read))
        compose.screenshot("delivery-read")
        chat.agent.put("presence", "working").put("active_turn_id", "t1").put("active_turn_started_at", ChatFixture.iso(70))
            .put("activity", JSONObject().put("state", "working").put("source", "connection"))
        chat.deliver(id, "working") { put("processing_at", ChatFixture.iso(70)) }
        compose.waitForDelivery(key, string(R.string.chat_d_working_plain))
        compose.waitUntil(10_000) { compose.headSays(string(R.string.chat_status_working_plain)) }
        compose.screenshot("delivery-working")
        chat.agent.put("presence", "idle").remove("active_turn_id")
        chat.agent.remove("activity")
        chat.add("assistant_message", JSONObject().put("text", "Green on the lab VM. Shipping."))
        chat.agent.put("reply_cursor", chat.events.last().getLong("cursor"))
        chat.deliver(id, "replied") { put("replied_at", ChatFixture.iso(0)) }
        compose.waitForDelivery(key, string(R.string.chat_d_replied))
        compose.waitUntil(10_000) { compose.headSays(string(R.string.chat_status_ready)) }
        compose.screenshot("delivery-replied")
    }

    @Test fun expiredAndFailedShowReasonAndStayVisible() {
        chat.userMessage("m3", "Also bump the Grok pin.", "expired", agoSeconds = 90_000)
        chat.userMessage("m4", "Ping me when the build is out.", "failed", reason = "receiver_not_ready", agoSeconds = 60)
        readAll()
        open()
        val expired = bubble(chat.cursorOf("m3"))
        val failed = bubble(chat.cursorOf("m4"))
        compose.waitForDelivery(failed, string(R.string.chat_d_failed_plain))
        Assert.assertTrue("the failed word names a reason", compose.deliveryOf(failed)!!.length > string(R.string.chat_d_failed_plain).length)
        Assert.assertTrue(compose.deliveryWordShown(failed))
        scrollTo("delivery-$expired")
        Assert.assertEquals(string(R.string.chat_d_expired), compose.deliveryOf(expired))
        Assert.assertTrue("an older expired message still says so", compose.deliveryWordShown(expired))
        Assert.assertFalse("nothing to withdraw", compose.hasTag("delivery-action-withdraw"))
        compose.screenshot("delivery-expired-failed")
    }

    @Test fun withdrawCancelsQueuedMessage() {
        chat.agent.put("presence", "working").put("activity", JSONObject().put("state", "working").put("source", "connection"))
        chat.userMessage("m5", "Draft the upgrade note too.", "queued", agoSeconds = 30)
        readAll()
        server.on("POST", "/agents/${chat.session}/messages/m5/cancel") {
            chat.deliver("m5", "withdrawn")
            """{"message_id":"m5","status":"canceled"}"""
        }
        open()
        val key = bubble(chat.cursorOf("m5"))
        compose.waitForTag("delivery-action-withdraw")
        compose.screenshot("delivery-withdrawable")
        compose.onNodeWithTag("delivery-action-withdraw").performClick()
        compose.waitUntil(10_000) { server.requests("POST", "/agents/${chat.session}/messages/m5/cancel").size == 1 }
        compose.waitForDelivery(key, string(R.string.chat_d_withdrawn))
        compose.waitUntil(10_000) { !compose.hasTag("delivery-action-withdraw") }
        compose.screenshot("delivery-withdrawn")
    }

    @Test fun decisionBarAnswersAndDisappearsOnResolve() {
        chat.agent.put("pending_prompt", JSONObject().put("id", "p1").put("version", 1).put("answer_mode", "buttons")
            .put("question", "Which channel gets the release note?")
            .put("choices", JSONArray().put(JSONObject().put("label", "Changelog only").put("value", "changelog"))
                .put(JSONObject().put("label", "Changelog and the fleet room").put("value", "both"))))
            .put("activity", JSONObject().put("state", "waiting").put("source", "portal-question"))
        server.on("POST", "/agents/${chat.session}/prompts/p1/answer") {
            chat.agent.remove("pending_prompt"); chat.agent.remove("activity")
            chat.changed()
            """{"status":"accepted"}"""
        }
        open()
        compose.waitForTag("decision-bar")
        // In a two-pane window the inbox row beside the conversation shows the same question.
        compose.onNode(hasText("Which channel gets the release note?", substring = true) and hasAnyAncestor(hasTestTag("decision-bar"))).assertExists()
        Assert.assertFalse("a buttons-only question offers no typed answer", compose.hasTag("answer-hint"))
        Assert.assertTrue("the head says what the agent waits for", compose.headSays(string(R.string.inbox_kind_question)))
        compose.screenshot("decision-bar")
        compose.onNodeWithTag("choice-both").performClick()
        compose.waitUntil(10_000) { server.requests("POST", "/agents/${chat.session}/prompts/p1/answer").isNotEmpty() }
        val body = JSONObject(chat.lastBody("POST", "/agents/${chat.session}/prompts/p1/answer"))
        Assert.assertEquals("Changelog and the fleet room", body.getString("answer"))
        Assert.assertEquals("both", body.getJSONObject("metadata").getString("choice_value"))
        compose.waitUntil(10_000) { !compose.hasTag("decision-bar") }
    }

    @Test fun legacyOptionsAllowATypedAnswer() {
        chat.agent.put("pending_prompt", JSONObject().put("id", "p2").put("question", "Tag the release now?")
            .put("options", JSONArray().put("Yes").put("Later")))
        open()
        compose.waitForTag("decision-bar")
        compose.waitForTag("choice-Yes")
        // Typing is the answer: the card says so, the field is headed "Your answer", and Send answers the question.
        compose.waitForTag("answer-hint")
        compose.onNode(hasTestTag("composer-field") and hasText(string(R.string.chat_your_answer), substring = true)).assertExists()
        compose.screenshot("decision-typed")
        server.on("POST", "/agents/${chat.session}/prompts/p2/answer") { """{"status":"accepted"}""" }
        send("After the lab run.")
        compose.waitUntil(10_000) { server.requests("POST", "/agents/${chat.session}/prompts/p2/answer").isNotEmpty() }
        Assert.assertEquals("After the lab run.", JSONObject(chat.lastBody("POST", "/agents/${chat.session}/prompts/p2/answer")).getString("answer"))
        Assert.assertTrue("no message goes out beside the answer", server.requests("POST", "/agents/${chat.session}/messages").isEmpty())
        compose.waitUntil(10_000) { !compose.hasTag("decision-bar") }
    }

    /** The server refuses an answer while the agent is busy, but hands it a typed message as the answer. */
    @Test fun aBusyAgentKeepsTheButtonsWaitingAndGetsTypedWordsAsAMessage() {
        chat.agent.put("pending_prompt", JSONObject().put("id", "p5").put("question", "Tag the release now?").put("options", JSONArray().put("Yes").put("Later")))
            .put("relay_ready", false).put("receiver", JSONObject().put("heartbeat_at", ChatFixture.iso(0)))
        open()
        compose.waitForTag("decision-bar")
        compose.onNodeWithTag("choice-Yes").assertIsNotEnabled()
        compose.onNode(hasTestTag("answer-hint") and hasText(string(R.string.chat_choices_wait_typed))).assertExists()
        // The head keeps room for the question: one word for the state, the card says that the buttons wait.
        for (word in listOf(R.string.inbox_word_busy, R.string.inbox_kind_question)) Assert.assertTrue(compose.headSays(string(word)))
        Assert.assertFalse(compose.headSays(string(R.string.chat_status_busy)))
        compose.screenshot("decision-busy")
        send("After the lab run.")
        compose.waitUntil(10_000) { server.requests("POST", "/agents/${chat.session}/messages").isNotEmpty() }
        Assert.assertEquals("After the lab run.", JSONObject(chat.lastBody("POST", "/agents/${chat.session}/messages")).getString("content"))
        Assert.assertTrue("no answer the server would refuse", server.requests("POST", "/agents/${chat.session}/prompts/p5/answer").isEmpty())
        Assert.assertTrue("the question stands until the agent has it", compose.hasTag("decision-bar"))
    }

    @Test fun aRefusedAnswerBringsTheQuestionBackAndItsWordsCanBeEdited() {
        chat.agent.put("pending_prompt", JSONObject().put("id", "p6").put("question", "Tag the release now?").put("options", JSONArray().put("Yes").put("Later")))
        open()
        compose.waitForTag("decision-bar")
        server.respond("POST", "/agents/${chat.session}/prompts/p6/answer") { CompanionTestServer.error(409, "agent_relay_not_ready") }
        send("After the lab run.")
        compose.waitUntil(10_000) { server.requests("POST", "/agents/${chat.session}/prompts/p6/answer").isNotEmpty() }
        compose.waitForTag("delivery-action-edit")
        compose.waitForTag("decision-bar")
        compose.onNodeWithTag("delivery-action-edit").performClick()
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("composer-field") and hasText("After the lab run.", substring = true)).fetchSemanticsNodes().isNotEmpty() }
        compose.screenshot("decision-refused")
    }

    /** A table asks for its width, so a frame that asks its content for a height first broke here. */
    @Test fun aTableInsideAQuoteIsDrawn() {
        chat.add("assistant_message", JSONObject().put("text", "They wrote:\n\n> | Host | State |\n> | --- | --- |\n> | web01 | *ready* |\n>\n> Nothing else."))
        open()
        waitForText("web01")
        waitForText("Nothing else.")
        compose.screenshot("conversation-quoted-table")
    }

    @Test fun longDecisionQuestionStaysCappedAboveTheKeyboard() {
        val question = (1..14).joinToString(" ") { "Step $it: check that the release branch, the changelog and the fleet room note all name the same build before tagging." }
        chat.agent.put("pending_prompt", JSONObject().put("id", "p3").put("question", question)
            .put("options", JSONArray().put("Yes").put("Later")))
        readAll()
        open()
        compose.waitForTag("decision-toggle")
        compose.onNodeWithTag("decision-toggle").performClick()
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("decision-toggle") and hasText(string(R.string.chat_show_less), substring = true)).fetchSemanticsNodes().isNotEmpty() }
        raiseKeyboard()
        // The whole question stays inside the bar: at most 40 % of what the keyboard leaves, scrolling inside.
        // The root insets report the keyboard as soon as it starts to slide in, while Compose follows the
        // animation frame by frame and Compose idleness does not wait for it, so the bar gets time to settle.
        val slack = context.resources.displayMetrics.density * 10
        fun barFits(): Boolean {
            val top = imeTop() ?: return false
            return compose.onNodeWithTag("decision-bar").fetchSemanticsNode().boundsInWindow.height <= top * 0.4f + slack
        }
        runCatching { compose.waitUntil(5_000) { barFits() } }
        val keyboard = imeTop() ?: error("the keyboard is not shown")
        val bar = compose.onNodeWithTag("decision-bar").fetchSemanticsNode().boundsInWindow
        Assert.assertTrue("the bar is ${bar.height} px high, the keyboard leaves $keyboard px", bar.height <= keyboard * 0.4f + slack)
        assertAboveKeyboard("composer-field", "composer-send")
        // The composer keeps its whole height in a short window (a tablet in landscape at font 2 squeezed it to 14 dp).
        val touchMin = context.resources.displayMetrics.density * 48 - 1
        for (tag in listOf("composer-field", "composer-send")) {
            val h = compose.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode().size.height
            Assert.assertTrue("$tag is $h px high, a touch target needs $touchMin", h >= touchMin)
        }
        // Typing folds the question to its first two lines, from its first word, with the way back in (AN7 R1-23).
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("decision-toggle") and hasText(string(R.string.chat_show_question), substring = true)).fetchSemanticsNodes().isNotEmpty() }
        val questionNode = compose.onNode(hasText("Step 1: check", substring = true) and hasAnyAncestor(hasTestTag("decision-bar")), useUnmergedTree = true)
        questionNode.assertIsDisplayed()
        // At least one whole line of it, not a sliver under the fade (phone at font 2 showed half a line).
        val line = with(androidx.compose.ui.unit.Density(context)) { 24.sp.toPx() }
        val shown = questionNode.fetchSemanticsNode().boundsInRoot.height
        Assert.assertTrue("the question shows $shown px, one line is $line px", shown >= line - 2f)
        compose.screenshot("decision-long-keyboard")
        // Opened again while typing, it stays within its share and scrolls inside.
        compose.onNodeWithTag("decision-toggle").performClick()
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("decision-toggle") and hasText(string(R.string.chat_show_less), substring = true)).fetchSemanticsNodes().isNotEmpty() }
        runCatching { compose.waitUntil(5_000) { barFits() } }
        val open = compose.onNodeWithTag("decision-bar").fetchSemanticsNode().boundsInWindow
        val left = imeTop() ?: error("the keyboard is not shown")
        Assert.assertTrue("the open bar is ${open.height} px high, the keyboard leaves $left px", open.height <= left * 0.4f + slack)
        compose.screenshot("decision-long-keyboard-open")
    }

    // FR-34: with a long question open and the keyboard up, the choices stay on screen above the answer field.
    @Test fun longQuestionKeepsChoicesAboveKeyboard() {
        val question = (1..14).joinToString(" ") { "Step $it: check that the release branch, the changelog and the fleet room note all name the same build before tagging." }
        chat.agent.put("pending_prompt", JSONObject().put("id", "p4").put("question", question)
            .put("options", JSONArray().put("Yes").put("Later")))
        server.on("POST", "/agents/${chat.session}/prompts/p4/answer") { """{"status":"accepted"}""" }
        readAll()
        open()
        compose.waitForTag("decision-toggle")
        raiseKeyboard()
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("decision-toggle") and hasText(string(R.string.chat_show_question), substring = true)).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("decision-toggle").performClick()
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("decision-toggle") and hasText(string(R.string.chat_show_less), substring = true)).fetchSemanticsNodes().isNotEmpty() }
        compose.waitForIdle()
        Thread.sleep(600)
        // No scrolling inside the bar: the choices are visible as they are, and a real tap on one answers.
        assertAboveKeyboard("choice-Yes", "choice-Later", "composer-field")
        compose.screenshot("decision-long-keyboard-choices")
        compose.onNodeWithTag("choice-Yes").performClick()
        compose.waitUntil(10_000) { server.requests("POST", "/agents/${chat.session}/prompts/p4/answer").isNotEmpty() }
    }

    @Test fun failedImmediateSendRetainsBubbleAndOffersEdit() {
        chat.sendAnswer = { CompanionTestServer.error(409, "agent_offline", "The agent went offline") }
        open()
        raiseKeyboard()
        send("Rebuild the wrapper.")
        compose.waitForTag("delivery-action-edit")
        waitForText("Rebuild the wrapper.")
        compose.waitForIdle()
        // With the keyboard up the definitive state, its actions and the composer stay in view.
        assertAboveKeyboard("composer", "delivery-action-edit", "delivery-action-discard")
        Assert.assertFalse("a definitive failure offers no unchanged resend", compose.hasTag("delivery-action-retrynow"))
        compose.screenshot("delivery-not-sent")
        compose.onNodeWithTag("delivery-action-edit").performClick()
        compose.waitUntil(10_000) { !compose.hasTag("delivery-action-edit") }
        compose.onNode(hasTestTag("composer-field") and hasText("Rebuild the wrapper.", substring = true)).assertExists()
    }

    @Test fun replyFromTheMessageSheetQuotesTheReply() {
        open()
        compose.waitForRow("bubble-${bubble(7)}")
        compose.onNodeWithTag("bubble-${bubble(7)}").performTouchInput { longClick() }
        compose.waitForTag("message-actions")
        compose.screenshot("conversation-message-actions")
        compose.onNodeWithText(string(R.string.chat_action_reply)).performClick()
        compose.waitForTag("reply-chip")
        send("Thanks, good to go.")
        compose.waitUntil(10_000) { server.requests("POST", "/agents/${chat.session}/messages").isNotEmpty() }
        val body = JSONObject(chat.lastBody("POST", "/agents/${chat.session}/messages"))
        Assert.assertEquals(7L, body.getJSONObject("metadata").getLong("reply_to"))
        compose.waitUntil(5_000) { !compose.hasTag("reply-chip") }
    }

    @Test fun emptyConversationInvitesTheFirstMessage() {
        open(history = false)
        waitForText(string(R.string.chat_empty_title))
        Assert.assertTrue("an open conversation invites the first message", compose.showsText(string(R.string.chat_empty_body)))
        compose.screenshot("conversation-empty")
    }

    @Test fun emptyEndedConversationDoesNotInvite() {
        chat.agent.put("liveness", "ended").put("presence", "ended").put("ended_at", ChatFixture.iso(300))
        open(history = false)
        waitForText(string(R.string.chat_empty_title))
        compose.waitForTag("composer-block")
        Assert.assertFalse("nothing can be sent, so nothing invites a message", compose.showsText(string(R.string.chat_empty_body)))
    }

    @Test fun loadingThenErrorThenRetryShowsTheTranscript() {
        val release = CountDownLatch(1)
        chat.eventsAnswer = { _ -> release.await(20, TimeUnit.SECONDS); CompanionTestServer.error(500, "internal", "boom") }
        readAll()
        chat.install()
        pair()
        scenario = openConversation(chat.session)
        compose.waitForTag("conversation-loading", 20_000)
        compose.screenshot("conversation-loading")
        release.countDown()
        compose.waitUntil(20_000) { compose.showsText(string(R.string.chat_error_title)) }
        compose.screenshot("conversation-error")
        chat.eventsAnswer = null
        compose.onNodeWithText(string(R.string.action_retry)).performClick()
        compose.waitForRow("bubble-${bubble(7)}", 20_000)
    }

    @Test fun removedConversationSaysItIsNoLongerAvailable() {
        chat.listed = false
        chat.eventsAnswer = { CompanionTestServer.error(404, "agent_not_found", "No such session") }
        open(wait = "conversation-unavailable")
        compose.screenshot("conversation-unavailable")
    }

    @Test fun offlineKeepsTheCachedTranscriptAndTheDraft() {
        open()
        compose.waitForRow("bubble-${bubble(7)}")
        compose.onNodeWithTag("composer-field").performTextReplacement("Check the arm64 build")
        compose.waitForIdle()
        scenario?.close()
        // Transcript reads now fail. (The harness `available` switch drops the socket at start, which MockWebServer
        // does not apply to HTTP/2 streams, so the refresh would still succeed; a 503 fails it deterministically.)
        chat.eventsAnswer = { CompanionTestServer.error(503, "unavailable", "Try later") }
        val before = server.requests("GET", "/agents/${chat.session}/events").size
        scenario = openConversation(chat.session)
        compose.waitForRow("bubble-${bubble(7)}", 20_000)
        try {
            compose.waitForTag("conversation-cached", 20_000)
        } catch (e: Throwable) {
            val state = server.graph.session.value?.transcripts?.transcript(chat.session)?.value
            throw AssertionError("offline note missing: events requests after reopen=${server.requests("GET", "/agents/${chat.session}/events").size - before}, " +
                "status=${state?.status}, fromCache=${state?.data?.fromCache}", e)
        }
        compose.onNode(hasTestTag("composer-field") and hasText("Check the arm64 build", substring = true)).assertExists()
        compose.screenshot("conversation-offline")
        // The note is not part of the scrolling timeline: at the oldest message it is still in view.
        scrollTo("bubble-${bubble(1)}")
        compose.onNodeWithTag("conversation-cached").assertIsDisplayed()
        // Its Retry reads again; once the server answers, the note goes.
        chat.eventsAnswer = null
        val failed = server.requests("GET", "/agents/${chat.session}/events").size
        compose.onNodeWithTag("conversation-cached-retry").performClick()
        compose.waitUntil(15_000) { server.requests("GET", "/agents/${chat.session}/events").size > failed }
        compose.waitUntil(15_000) { !compose.hasTag("conversation-cached") }
    }

    /** A dropped link shows the same link banner as the Inbox under the conversation's app bar (phone). */
    @Test fun aDroppedLinkShowsTheLinkBannerInTheConversation() {
        open()
        compose.waitForRow("bubble-${bubble(7)}")
        compose.waitUntil(10_000) { server.liveOpen() }
        server.liveBlocked.set(true)
        try {
            server.dropLive()
            compose.waitForTag("link-banner", 20_000)
            compose.screenshot("conversation-link-down")
        } finally { server.liveBlocked.set(false) }
    }

    @Test fun coldStartOfflineOffersRetryOnTheSavedCopy() {
        readAll()
        open()
        compose.waitForRow("bubble-${bubble(7)}")
        scenario?.close()
        // A cold start: a new graph restores the saved transcript from disk while every read fails.
        chat.eventsAnswer = { CompanionTestServer.error(503, "unavailable", "Try later") }
        server.seedPairing()
        scenario = openConversation(chat.session)
        compose.waitForRow("bubble-${bubble(7)}", 20_000)
        // The failed refresh wins over the saved-copy note: the strip says so and offers Retry.
        compose.waitForTag("conversation-cached-retry", 20_000)
        compose.onNode(hasText(string(R.string.chat_refresh_failed), substring = true) and hasAnyAncestor(hasTestTag("conversation-cached")), useUnmergedTree = true).assertExists()
        compose.screenshot("conversation-offline-cold")
        chat.eventsAnswer = null
        compose.onNodeWithTag("conversation-cached-retry").performClick()
        compose.waitUntil(15_000) { !compose.hasTag("conversation-cached") }
    }

    @Test fun endedAgentBlocksSendingButKeepsTheDraft() {
        chat.agent.put("liveness", "ended").put("presence", "ended").put("ended_at", ChatFixture.iso(300))
        open()
        compose.waitForTag("composer-block")
        Assert.assertFalse("nothing can be sent", compose.canSend())
        compose.screenshot("conversation-ended")
    }

    @Test fun daemonConversationWakesThenWorks() {
        chat.agent.put("daemon_session", true).put("remote_status", "queued").put("relay_ready", true)
            .put("liveness", "sleeping").put("presence", "idle")
        chat.add("user_message", JSONObject().put("message_id", "m6").put("text", "Resume the changelog work."))
        readAll()
        open()
        val key = bubble(chat.cursorOf("m6"))
        compose.waitForDelivery(key, string(R.string.chat_d_waking))
        compose.screenshot("delivery-waking")
        chat.agent.put("remote_status", "running").put("liveness", "live").put("presence", "working")
        chat.changed()
        compose.waitForDelivery(key, string(R.string.chat_d_working_plain))
    }

    @Test fun followFromTheMenuAsksForEveryReply() {
        server.on("PUT", "/agents/${chat.session}/follow") { """{"followed":true}""" }
        open()
        compose.onNodeWithTag("conversation-menu").performClick()
        compose.waitForTag("menu-follow")
        compose.screenshot("conversation-menu")
        compose.onNodeWithTag("menu-follow").performClick()
        compose.waitUntil(10_000) { server.requests("PUT", "/agents/${chat.session}/follow").isNotEmpty() }
        Assert.assertTrue(JSONObject(chat.lastBody("PUT", "/agents/${chat.session}/follow")).getBoolean("followed"))
    }

    @Test fun agentInfoSheetNamesHostAndSession() {
        open()
        compose.onNodeWithTag("conversation-header").performClick()
        compose.waitForTag("agent-info")
        waitForText("build01")
        compose.screenshot("conversation-info")
        compose.onNodeWithTag("info-technical").performScrollTo().performClick()
        compose.waitForTag("copy-session")
        compose.screenshot("conversation-info-technical")
    }

    @Test fun emptyChatShowsOutgoingMessageBeforeServerAcknowledgment() {
        val release = CountDownLatch(1)
        chat.sendAnswer = { release.await(20, TimeUnit.SECONDS); CompanionTestServer.error(503, "unavailable", "later") }
        open(history = false)
        send("First message, before any answer")
        waitForText("First message, before any answer")
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("delivery-state"), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty() }
        compose.screenshot("delivery-sending")
        release.countDown()
        compose.waitForTag("delivery-action-retrynow", 20_000)
        compose.screenshot("delivery-not-sent-retrying")
    }

    @Test fun unreachableAgentDisablesSendingAndKeepsDraft() {
        chat.agent.put("liveness", "offline").put("presence", "offline").put("relay_ready", false).put("heartbeat_at", ChatFixture.iso(4000))
        open()
        compose.waitForTag("composer-block")
        compose.onNodeWithTag("composer-field").performTextReplacement("For when you are back")
        Assert.assertFalse("an offline agent takes no message", compose.canSend())
        compose.screenshot("conversation-offline-agent")
        scenario?.close()
        scenario = openConversation(chat.session)
        compose.waitForTag("composer-block", 20_000)
        compose.onNode(hasTestTag("composer-field") and hasText("For when you are back", substring = true)).assertExists()
    }

    @Test fun transcriptPermissionLossHidesTheTranscript() {
        server.me = JSONObject(Fixtures.read("shell/me-operator.json")).apply {
            put("capabilities", JSONArray(getJSONArray("capabilities").let { a -> (0 until a.length()).map { a.getString(it) } }.filter { it != "agent_portal.reveal_transcript" }))
        }.toString()
        open(wait = "conversation-hidden")
        Assert.assertTrue("no transcript read without the right", server.requests("GET", "/agents/${chat.session}/events").isEmpty())
        compose.screenshot("conversation-hidden")
    }

    @Test fun importantMessagesShareTheTimelineWithoutResolution() {
        chat.add("attention", JSONObject().put("notice_id", "n1").put("severity", "important")
            .put("summary", "Disk on build01 is 92 % full").put("text", "Disk on build01 is 92 % full; the next build may fail."), agoSeconds = 120)
        readAll()
        open()
        waitForText("Disk on build01 is 92 % full")
        compose.waitForIdle()
        // The newest item opens whole above the composer, not cut off under it.
        val notice = compose.onAllNodes(hasText("the next build may fail", substring = true), useUnmergedTree = true).fetchSemanticsNodes().first().boundsInRoot
        val composer = compose.onNodeWithTag("composer").fetchSemanticsNode().boundsInRoot
        Assert.assertTrue("the notice ends above the composer (${notice.bottom} vs ${composer.top})", notice.bottom <= composer.top + 1f)
        compose.screenshot("conversation-notice")
    }

    @Test fun stopAsksFirstThenEndsTheDaemonSession() {
        server.me = JSONObject(Fixtures.read("shell/me-operator.json")).put("remote_stop_protocol", 1).toString()
        chat.agent.put("daemon_session", true).put("remote_status", "running").put("presence", "working")
        server.on("POST", "/daemon-sessions/${chat.session}/stop") { chat.agent.put("remote_status", "closed"); chat.changed(); """{"status":"stopping"}""" }
        open()
        compose.onNodeWithTag("conversation-menu").performClick()
        compose.waitForTag("menu-stop")
        compose.onNodeWithTag("menu-stop").performClick()
        waitForText(string(R.string.chat_stop_title))
        Assert.assertTrue("nothing stops before the confirm", server.requests("POST", "/daemon-sessions/${chat.session}/stop").isEmpty())
        compose.screenshot("conversation-stop-confirm")
        compose.onNode(hasText(string(R.string.chat_stop_confirm)) and androidx.compose.ui.test.hasAnyAncestor(androidx.compose.ui.test.isDialog())
            and androidx.compose.ui.test.hasClickAction()).performClick()
        compose.waitUntil(10_000) { server.requests("POST", "/daemon-sessions/${chat.session}/stop").size == 1 }
        compose.waitForTag("composer-block", 15_000)
    }
}

package io.uggs.orchestrator

import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.app.MainActivity
import io.uggs.orchestrator.core.live.LiveFrame
import io.uggs.orchestrator.core.live.parseLiveFrame
import io.uggs.orchestrator.harness.CompanionTestServer
import io.uggs.orchestrator.harness.screenshot
import io.uggs.orchestrator.harness.waitForTag
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.isSelected
import org.junit.Assert
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger

/** Room conversations: per-member ask states, recipients, retries and ending a conference. */
@RunWith(AndroidJUnit4::class)
class RoomConversationUiTest {
    @get:Rule(order = 0) val server = CompanionTestServer()
    @get:Rule(order = 1) val compose = createEmptyComposeRule()
    private var scenario: ActivityScenario<MainActivity>? = null
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private fun string(id: Int, vararg args: Any) = context.getString(id, *args)

    private val roomId = "room-release"
    private val room = JSONObject(ChatFixture.fixture("room.json"))
    private val events = CopyOnWriteArrayList<JSONObject>()
    /** Replaces the send answer (refusals); the default stores the event and answers with it. */
    @Volatile private var sendAnswer: (() -> okhttp3.mockwebserver.MockResponse)? = null
    private val nextId = AtomicInteger(10)

    @After fun close() { scenario?.close() }

    private fun install() {
        server.me = ChatFixture.operator { put("room_notifications_protocol", 1) }
        JSONArray(ChatFixture.fixture("room-events.json")).let { for (i in 0 until it.length()) events += it.getJSONObject(i) }
        server.on("GET", "/rooms") { JSONObject().put("rooms", JSONArray().put(room)).toString() }
        server.on("POST", "/rooms/read") { JSONObject().put("room_id", roomId).put("room", room).put("events", JSONArray(events.toList())).toString() }
        server.on("POST", "/rooms/seen") { "{}" }
        server.on("GET", "/rooms/$roomId/notifications") { """{"mode":"default"}""" }
        server.respond("POST", "/rooms/send") { sendAnswer?.invoke() ?: accept(JSONObject(server.requests("POST", "/rooms/send").last().body)) }
        server.on("POST", "/rooms/manage") { room.put("status", "adjourned"); "{}" }
    }

    private fun accept(body: JSONObject): okhttp3.mockwebserver.MockResponse {
        val asked = body.optJSONArray("recipients")?.let { list -> (0 until list.length()).map { list.getString(it) } }
            ?: if (body.optBoolean("ask_all")) listOf("addr-liliana", "addr-bruno", "addr-kira") else emptyList()
        val event = JSONObject().put("id", "ev-${nextId.incrementAndGet()}").put("room_id", roomId).put("kind", "chat").put("actor", "admin:1").put("name", "Chris")
            .put("content", body.getString("content")).put("created_at", ChatFixture.iso(0))
            .put("deliveries", JSONArray(asked.map { JSONObject().put("address_id", it).put("status", "queued").put("raw_status", "queued") }))
        events += event
        return CompanionTestServer.ok(event.toString())
    }

    private fun open() {
        install()
        server.seedPairing()
        scenario = openConversation("room:$roomId")
        compose.waitForTag("screen-conversation", 20_000)
        compose.waitForTag("conversation-timeline", 20_000)
        compose.waitForRow("bubble-event:ev-4", 20_000)
    }

    private fun activity(vararg working: Pair<String, String>) {
        val actors = JSONArray(working.map { (id, name) -> JSONObject().put("address_id", id).put("name", name).put("state", "working") })
        val frame = parseLiveFrame(JSONObject().put("type", "room_activity").put("room_id", roomId).put("actors", actors).put("ttl_s", 60).toString()) as LiveFrame.RoomActivity
        server.graph.session.value!!.rooms.onActivity(frame)
    }

    private fun member(id: String, word: String) =
        compose.onNode(hasTestTag("room-ask-member-$id") and hasContentDescription(word, substring = true)).assertExists()

    @Test fun roomAggregateDeliveryExpandsPerMember() {
        open()
        activity("addr-bruno" to "Bruno")
        compose.waitForRow("room-ask")
        compose.waitUntil(10_000) { compose.showsText(string(R.string.chat_ask_answered, 1, 3)) }
        compose.screenshot("room-ask")
        compose.onNodeWithTag("room-ask").performClick()
        compose.waitForTag("room-ask-members")
        member("addr-liliana", string(R.string.chat_rs_answered))
        member("addr-bruno", string(R.string.chat_rs_working))
        member("addr-kira", string(R.string.chat_rs_not_reached))
        compose.screenshot("room-ask-members")
    }

    @Test fun askChosenMembersNamesThemAndWarnsWhenNobodyIsOnline() {
        // A long name: the chip must leave the message field its room.
        room.getJSONArray("members").getJSONObject(2).put("name", "Kira, release captain for the arm64 and x86 builds")
        open()
        compose.onNodeWithTag("recipients-chip").performClick()
        compose.waitForTag("recipients-some")
        // The drawn radio buttons and checkboxes have no callback of their own: each row carries its role and state.
        compose.onNodeWithTag("recipients-share").assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.RadioButton)).assertIsSelected()
        compose.onNodeWithTag("recipients-all").assertIsNotSelected()
        compose.screenshot("room-recipients")
        // "Choose agents" opens the list and asks for a choice before anything can be sent.
        compose.onNodeWithTag("recipients-some").performClick()
        compose.waitForTag("recipients-member-addr-kira")
        compose.waitForTag("recipients-choose")
        compose.onNodeWithTag("recipients-member-addr-kira").assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Checkbox)).assertIsOff()
        compose.screenshot("room-recipients-choose")
        compose.onNodeWithTag("recipients-member-addr-kira").performClick()
        compose.waitForTag("recipients-warning")
        compose.onNodeWithTag("recipients-member-addr-kira").assertIsOn()
        compose.onNodeWithTag("recipients-share").assertIsNotSelected()
        // The chip stands in the row below the message, so a long name never takes room from the field.
        val chip = compose.onNodeWithTag("recipients-chip").fetchSemanticsNode().boundsInRoot
        val field = compose.onNodeWithTag("composer-field").fetchSemanticsNode().boundsInRoot
        Assert.assertTrue("the recipients chip (${chip.top}) starts below the field (${field.bottom})", chip.top >= field.bottom - 1f)
        compose.onNodeWithText(string(R.string.chat_recipients_nobody_online)).assertExists()
        compose.screenshot("room-recipients-offline")
        // The member list is a multi-select: it stays open until dismissed.
        compose.onNodeWithTag("recipients-member-addr-bruno").performClick()
        compose.waitUntil(5_000) { !compose.hasTag("recipients-warning") }
        InstrumentationRegistry.getInstrumentation().sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK)
        compose.waitUntil(5_000) { !compose.hasTag("recipients-member-addr-bruno") }
        compose.onNodeWithTag("composer-field").performTextReplacement("Can one of you tag the release?")
        compose.waitForTag("composer-send")
        compose.onNodeWithTag("composer-send").performClick()
        compose.waitUntil(10_000) { server.requests("POST", "/rooms/send").isNotEmpty() }
        val body = JSONObject(server.requests("POST", "/rooms/send").last().body)
        // A chosen member who cannot answer now is dropped from the ask (domain rule `forMembers`).
        Assert.assertEquals(listOf("addr-bruno"), (0 until body.getJSONArray("recipients").length()).map { body.getJSONArray("recipients").getString(it) })
        compose.waitUntil(15_000) { compose.hasTag("room-delivery-event:${events.last().getString("id")}") }
    }

    @Test fun sharedRoomRetriesTheSameMessage() {
        sendAnswer = { CompanionTestServer.error(503, "unavailable", "Try later") }
        open()
        compose.onNodeWithTag("composer-field").performTextReplacement("Release at 16:00.")
        compose.waitForTag("composer-send")
        compose.onNodeWithTag("composer-send").performClick()
        compose.waitForTag("delivery-action-retrynow", 15_000)
        compose.screenshot("room-not-sent")
        val first = JSONObject(server.requests("POST", "/rooms/send").first().body).getString("client_request_id")
        sendAnswer = null
        compose.onNodeWithTag("delivery-action-retrynow").performClick()
        compose.waitUntil(15_000) { events.any { it.optString("content") == "Release at 16:00." } }
        val retried = server.requests("POST", "/rooms/send").map { JSONObject(it.body).getString("client_request_id") }.toSet()
        Assert.assertEquals("every attempt carries the same request id", setOf(first), retried)
        compose.waitUntil(15_000) { !compose.hasTag("delivery-action-retrynow") }
    }

    @Test fun membersSheetAndEndingTheConferenceClosesTheComposer() {
        open()
        compose.onNodeWithTag("conversation-header").performClick()
        compose.waitForTag("members-sheet")
        compose.onNode(hasTestTag("member-addr-liliana") and hasAnyAncestor(hasTestTag("members-sheet"))).assertExists()
        compose.screenshot("room-members")
        compose.onNodeWithTag("end-conference").performClick()
        compose.waitUntil(10_000) { compose.showsText(string(R.string.chat_end_title)) }
        compose.screenshot("room-end-confirm")
        compose.onNode(hasText(string(R.string.chat_end_conference)) and hasAnyAncestor(isDialog()) and hasClickAction()).performClick()
        compose.waitUntil(10_000) { server.requests("POST", "/rooms/manage").isNotEmpty() }
        Assert.assertEquals("close", JSONObject(server.requests("POST", "/rooms/manage").last().body).getString("action"))
        compose.waitForTag("composer-block", 15_000)
        compose.screenshot("room-closed")
    }

    @Test fun notificationMenuSetsTheRoomPushMode() {
        open()
        server.on("PUT", "/rooms/$roomId/notifications") { """{"mode":"mute"}""" }
        compose.onNodeWithTag("conversation-menu").performClick()
        compose.waitForTag("menu-push-mute")
        // The current mode is announced as selected, not only drawn.
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("menu-push-default") and isSelected()).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("menu-push-mute").assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.RadioButton)).assertIsNotSelected()
        compose.screenshot("room-menu")
        compose.onNodeWithTag("menu-push-mute").performClick()
        compose.waitUntil(10_000) { server.requests("PUT", "/rooms/$roomId/notifications").isNotEmpty() }
        Assert.assertEquals("mute", JSONObject(server.requests("PUT", "/rooms/$roomId/notifications").last().body).getString("mode"))
    }
}

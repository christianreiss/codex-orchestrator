package io.uggs.orchestrator

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.Composable
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.app.AppGraph
import io.uggs.orchestrator.app.MainActivity
import io.uggs.orchestrator.call.CallSound
import io.uggs.orchestrator.chat.data.ActionRow
import io.uggs.orchestrator.chat.data.ChatAction
import io.uggs.orchestrator.chat.data.ChatEngine
import io.uggs.orchestrator.chat.data.ChatModel
import io.uggs.orchestrator.chat.data.Chosen
import io.uggs.orchestrator.chat.data.DocumentRef
import io.uggs.orchestrator.chat.data.Message
import io.uggs.orchestrator.chat.data.MessageError
import io.uggs.orchestrator.chat.data.Part
import io.uggs.orchestrator.chat.ui.ChatActions
import io.uggs.orchestrator.chat.ui.RowContext
import io.uggs.orchestrator.chat.voice.TalkActions
import io.uggs.orchestrator.chat.voice.TalkService
import io.uggs.orchestrator.chat.voice.TalkView
import io.uggs.orchestrator.chat.voice.VoiceEnd
import io.uggs.orchestrator.chat.voice.VoiceMode
import io.uggs.orchestrator.chat.voice.VoicePhase
import io.uggs.orchestrator.chat.voice.VoiceState
import io.uggs.orchestrator.harness.CompanionTestServer
import io.uggs.orchestrator.harness.screenshot
import io.uggs.orchestrator.harness.waitForTag
import io.uggs.orchestrator.navigation.DeepLinks
import io.uggs.orchestrator.ui.theme.OrchestratorTheme
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okio.ByteString.Companion.toByteString
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CopyOnWriteArrayList

/** Speaking in Iris Chat (docs/chat.md, "Speaking"): talk, dictation and reading out, against a server that speaks the protocol. */
@RunWith(AndroidJUnit4::class)
class ChatVoiceUiTest {
    @get:Rule(order = 0) val server = CompanionTestServer()
    @get:Rule(order = 1) val compose = createEmptyComposeRule()
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context: Context = instrumentation.targetContext
    private val manager = context.getSystemService(NotificationManager::class.java)
    private val voice get() = server.graph.voice
    private var scenario: ActivityScenario<MainActivity>? = null
    private val lines = CopyOnWriteArrayList<WebSocket>()
    private val told = CopyOnWriteArrayList<String>()
    /** The messages of every conversation, as the server would store them. */
    private val messages = CopyOnWriteArrayList<JSONObject>()

    private class QuietSound : CallSound {
        private var listener: CallSound.Listener? = null
        override fun open(listener: CallSound.Listener) { this.listener = listener }
        override fun play(piece: Int, rate: Int, samples: ByteArray) { listener?.started(piece) }
        override fun pause() = Unit
        override fun resume() = Unit
        override fun drop() = Unit
        override fun hold(on: Boolean) = Unit
        override fun waiting(on: Boolean) = Unit
        override fun close() { listener = null }
    }

    @Before fun setup() {
        val ui = instrumentation.uiAutomation
        if (Build.VERSION.SDK_INT >= 33) ui.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
        ui.grantRuntimePermission(context.packageName, Manifest.permission.RECORD_AUDIO)
        AppGraph.callSoundFactory = { QuietSound() }
        server.me = ChatFixture.operator { put("chat", true).put("chat_protocol", 1).getJSONArray("capabilities").put("chat.use") }
        status("ready")
        server.on("GET", "/chat/settings") { "{}" }
        server.on("GET", "/chat/projects") { """{"projects":[]}""" }
        server.on("GET", "/chat/conversations") { JSONObject().put("conversations", JSONArray().put(head(CHAT))).toString() }
        server.on("POST", "/chat/conversations") {
            val id = JSONObject(server.requests("POST", "/chat/conversations").last().body).getString("id")
            serve(id)
            "{}"
        }
        serve(CHAT)
        server.respond("GET", "/chat/voice/session") {
            MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) { lines += webSocket }
                override fun onMessage(webSocket: WebSocket, text: String) { told += text; if (""""type":"start"""" in text) webSocket.send("""{"type":"ready"}""") }
                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(1000, null) }
            })
        }
    }

    @After fun close() {
        voice.stop()
        until("the talk is gone") { voice.state.value == null && notification() == null }
        scenario?.close()
        AppGraph.callSoundFactory = null
    }

    private fun status(state: String, done: Int = 0) = server.on("GET", "/chat/status") {
        """{"enabled":true,"available":true,"engines":[{"engine":"claude","available":true,"web_search":true,"models":[{"id":"opus","label":"Claude Opus 5.6","efforts":["low","high"],"default_effort":"high"}]}],
            "default":{"engine":"claude","model":"opus","effort":"high"},"voice":{"state":"$state","bytes":100,"done":$done,"voices":["F2"]}}"""
    }
    private fun head(id: String) = JSONObject().put("id", id).put("title", "Wetter").put("updated_at", "2026-12-29T20:00:00Z")
    private fun serve(id: String) = server.on("GET", "/chat/conversations/$id") { JSONObject().put("conversation", head(id)).put("messages", JSONArray(messages.toList())).toString() }
    private fun message(id: String, role: String, vararg parts: JSONObject) = JSONObject().put("id", id).put("role", role).put("status", "complete").put("parts", JSONArray(parts.toList()))
    private fun text(words: String) = JSONObject().put("type", "text").put("text", words)
    private fun notification() = manager.activeNotifications.firstOrNull { it.id == TalkService.NOTIFICATION }
    private fun until(what: String, timeout: Long = 10_000, check: () -> Boolean) {
        val end = SystemClock.elapsedRealtime() + timeout
        while (!check()) { if (SystemClock.elapsedRealtime() > end) throw AssertionError("Not in time: $what"); SystemClock.sleep(50) }
    }
    private fun open(link: String) {
        server.seedPairing()
        scenario = ActivityScenario.launch(Intent(Intent.ACTION_VIEW, Uri.parse(link)).setClass(context, MainActivity::class.java))
        compose.waitForTag("chat-composer", 20_000)
    }
    private fun gone(tag: String) = compose.waitUntil(10_000) { compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isEmpty() }
    private fun shows(tag: String, words: String) = compose.waitUntil(10_000) {
        compose.onAllNodesWithTag(tag).fetchSemanticsNodes().any { node -> node.config.getOrNull(SemanticsProperties.Text).orEmpty().any { words in it.text } }
    }
    private fun field() = compose.onNodeWithTag("chat-field").fetchSemanticsNode().config.getOrNull(SemanticsProperties.EditableText)?.text
    private fun WebSocket.says(id: Int, words: String) { send("""{"type":"audio","id":$id,"rate":44100,"text":"$words"}"""); send(ByteArray(4).toByteString()) }

    @Test fun aTalkMakesItsConversationAndGoesOnOnItsPage() {
        open("${DeepLinks.SCHEME}://iris")
        compose.waitForTag("chat-talk")
        compose.onNodeWithTag("chat-talk").performClick()
        compose.waitForTag("talk")
        until("the line stands") { voice.state.value?.phase == VoicePhase.Listening }
        val id = voice.state.value!!.conversation!!
        assertEquals(id, JSONObject(told.first()).getString("conversation_id"))
        until("its page took over") { voice.state.value?.fresh == false }
        assertEquals(1, server.requests("POST", "/chat/conversations").size)
        until("the notification says that the microphone is on") { (notification()?.notification?.flags ?: 0) and Notification.FLAG_FOREGROUND_SERVICE != 0 }

        val line = lines.single()
        line.send("""{"type":"heard","text":"Regnet es morgen?","final":true}""")
        shows("talk-heard", "Regnet es morgen?")
        messages += message("m1", "user", text("Regnet es morgen?"))
        messages += message(
            "m2", "assistant", text("Morgen bleibt es trocken."),
            JSONObject().put("type", "document").put("document", JSONObject().put("id", "d1").put("title", "Wetterbericht").put("kind", "markdown").put("version", 1)),
            JSONObject().put("type", "action").put("action", JSONObject().put("id", "a1").put("kind", "schedule_task").put("title", "Jeden Morgen das Wetter").put("text", "Wie wird das Wetter?").put("confirm", "Anlegen").put("state", "pending")),
        )
        line.send("""{"type":"answer","run_id":"r1"}""")
        line.says(1, "Morgen bleibt es trocken.")
        shows("talk-saying", "Morgen bleibt es trocken.")
        compose.onNodeWithTag("talk-interrupt").assertIsEnabled()
        // What waits for a tap is decided here; what was written opens from here.
        compose.waitForTag("action-card")
        compose.waitForTag("talk-document")
        server.on("POST", "/chat/actions/a1/decision") { """{"id":"a1","kind":"schedule_task","title":"Jeden Morgen das Wetter","state":"declined"}""" }
        // The page behind the talk shows the same card.
        compose.onNode(hasTestTag("card-decline") and hasAnyAncestor(hasTestTag("talk"))).performScrollTo().performClick()
        until("decided") { server.requests("POST", "/chat/actions/a1/decision").size == 1 }

        compose.onNodeWithTag("talk-interrupt").performClick()
        until("the server falls silent") { """{"type":"hush"}""" in told }
        compose.waitUntil(5_000) { voice.state.value?.phase == VoicePhase.Listening }
        compose.onNodeWithTag("talk-interrupt").assertIsNotEnabled()
        compose.onNodeWithTag("talk-mute").performClick()
        until("muted") { voice.state.value?.muted == true }
        compose.onNodeWithTag("talk-end").performClick()
        gone("talk")
        until("the notification is gone") { notification() == null }
        compose.onNodeWithTag("chat-messages").assertExists()
    }

    @Test fun aLostLineSaysSoAndBeginsAgainInTheSameConversation() {
        open(DeepLinks.iris(CHAT))
        compose.waitForTag("chat-talk")
        compose.onNodeWithTag("chat-talk").performClick()
        until("the line stands") { voice.state.value?.phase == VoicePhase.Listening }
        lines.single().close(1011, "gone")
        compose.waitForTag("talk-again")
        compose.onNodeWithTag("talk-reason").assertTextContains(context.getString(R.string.ichat_v_end_lost))
        compose.onNodeWithTag("talk-again").performClick()
        until("again") { lines.size == 2 && voice.state.value?.phase == VoicePhase.Listening }
        assertTrue(told.all { JSONObject(it).getString("conversation_id") == CHAT })
        assertTrue(server.requests("POST", "/chat/conversations").isEmpty())
        // The way back ends the talk and stays on the page.
        scenario!!.onActivity { it.onBackPressedDispatcher.onBackPressed() }
        gone("talk")
        compose.onNodeWithTag("chat-composer").assertExists()
    }

    @Test fun dictationWritesIntoTheFieldUntilATapOrTyping() {
        open(DeepLinks.iris(CHAT))
        compose.waitForTag("chat-dictate")
        compose.onNodeWithTag("chat-field").performTextReplacement("Hallo")
        compose.waitUntil(5_000) { server.graph.session.value!!.chatDrafts.current(CHAT).text == "Hallo" }
        compose.onNodeWithTag("chat-dictate").performClick()
        val on = hasTestTag("chat-dictate") and hasContentDescription(context.getString(R.string.ichat_v_dictate_stop))
        compose.waitUntil(10_000) { compose.onAllNodes(on).fetchSemanticsNodes().isNotEmpty() }
        until("the line stands") { voice.state.value?.phase == VoicePhase.Listening }
        lines.single().send("""{"type":"heard","text":"wie geht","final":false}""")
        compose.waitUntil(10_000) { field() == "Hallo wie geht" }
        compose.screenshot("chat-dictation")
        compose.onNodeWithTag("chat-dictate").performClick()
        until("told") { """{"type":"finish"}""" in told }
        lines.single().send("""{"type":"heard","text":"Wie geht es dir?","final":true}""")
        lines.single().send("""{"type":"finished"}""")
        compose.waitUntil(10_000) { field() == "Hallo Wie geht es dir?" && compose.onAllNodes(on).fetchSemanticsNodes().isEmpty() }

        // Whoever types takes the field over; the words that come late do not write over it.
        compose.onNodeWithTag("chat-dictate").performClick()
        until("the second line stands") { lines.size == 2 && voice.state.value?.phase == VoicePhase.Listening }
        compose.onNodeWithTag("chat-field").performTextReplacement("Anders")
        compose.waitUntil(10_000) { voice.state.value == null }
        assertEquals("Anders", field())
    }

    @Test fun anAnswerIsReadOutAndStops() {
        messages += message("m1", "user", text("Regnet es morgen?"))
        messages += message("m2", "assistant", text("Morgen bleibt es trocken."))
        open(DeepLinks.iris(CHAT))
        compose.waitForTag("message-read")
        compose.onNodeWithTag("message-read").performClick()
        until("it reads") { voice.state.value?.mode == VoiceMode.Read && told.isNotEmpty() }
        assertEquals("m2", JSONObject(told.single()).getString("message_id"))
        val stop = hasTestTag("message-read") and hasContentDescription(context.getString(R.string.ichat_read_stop))
        compose.waitUntil(5_000) { compose.onAllNodes(stop).fetchSemanticsNodes().isNotEmpty() }
        compose.onNode(stop).performClick()
        until("silent") { voice.state.value == null }
    }

    @Test fun withoutItsModelsTheFirstUseLeadsToTheSettings() {
        status("downloading", done = 43)
        open(DeepLinks.iris(CHAT))
        compose.waitForTag("chat-talk")
        compose.onNodeWithTag("chat-talk").performClick()
        compose.waitUntil(10_000) { compose.showsText(context.getString(R.string.ichat_v_setup_loading, 43)) }
        compose.screenshot("chat-voice-setup")
        assertTrue(lines.isEmpty())
        // It goes by itself once the voice is there.
        status("ready")
        gone("confirm-dialog-confirm")
    }

    @Test fun everyStateOfTheTalk() {
        val model = Chosen(ChatEngine("claude", available = true), ChatModel("opus", "Claude Opus 5.6"))
        val talk = VoiceState(VoiceMode.Talk, CHAT, VoicePhase.Listening, heard = "Wie wird das Wetter morgen in Köln?")
        val speaking = talk.copy(phase = VoicePhase.Speaking, saying = "Morgen bleibt es in Köln trocken, bei höchstens acht Grad und wenig Wind.")
        val card = ChatAction("a1", "schedule_task", "Jeden Morgen das Wetter", listOf(ActionRow("Wann", "täglich um 7 Uhr")), "Wie wird das Wetter heute in Köln?", "Anlegen")
        val made = listOf(Message("m2", parts = listOf(Part.Document(DocumentRef("d1", "Wetterbericht")), Part.Action(card))))
        val none = emptyList<Message>()
        val states = listOf(
            Triple("talk-connecting", VoiceState(VoiceMode.Talk), none), Triple("talk-listening", talk, none), Triple("talk-thinking", talk.copy(phase = VoicePhase.Thinking), none),
            Triple("talk-speaking", speaking, none), Triple("talk-muted", talk.copy(muted = true), none), Triple("talk-held", talk.copy(held = true), none), Triple("talk-card", speaking, made),
            Triple("talk-trouble", talk.copy(trouble = MessageError("usage_limit", "")), none), Triple("talk-lost", talk.copy(phase = VoicePhase.Ended, end = VoiceEnd.Lost), none),
        )
        for ((name, state, messages) in states) page(name) { TalkView(state, model, messages, RowContext(), NoRows, TalkActions()) }
    }

    private fun page(name: String, content: @Composable () -> Unit) {
        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            scenario.onActivity { it.setContent { OrchestratorTheme { content() } } }
            compose.waitForTag("talk")
            compose.screenshot(name)
        }
    }

    private companion object {
        const val CHAT = "11111111-1111-4111-8111-111111111111"
        val NoRows = ChatActions({}, {}, {}, {}, {}, {}, {}, { _, _, _ -> }, {}, {})
    }
}

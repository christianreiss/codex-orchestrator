package io.uggs.orchestrator.chat.voice

import io.uggs.orchestrator.call.AgentCall
import io.uggs.orchestrator.call.CallEnd
import io.uggs.orchestrator.call.CallPhase
import io.uggs.orchestrator.call.CallSound
import io.uggs.orchestrator.call.CallState
import io.uggs.orchestrator.call.FRAME_BYTES
import io.uggs.orchestrator.chat.data.ChatApi
import io.uggs.orchestrator.chat.data.ChatPrefs
import io.uggs.orchestrator.chat.data.CreateRequest
import io.uggs.orchestrator.chat.data.Selection
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.errorOrNull
import io.uggs.orchestrator.support.MockApi
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.newSingleThreadContext
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit

/** Speaking in Iris Chat against a server that speaks docs/chat.md, "The socket", without a microphone or a loudspeaker. */
@OptIn(ExperimentalCoroutinesApi::class)
class VoiceControllerTest {
    private val api = MockApi()
    private val main = newSingleThreadContext("voice-main")
    private val scope = CoroutineScope(SupervisorJob() + main)
    private val chat = ChatApi(api.client())
    private val lines = CopyOnWriteArrayList<Line>()
    private val sounds = CopyOnWriteArrayList<FakeSound>()
    private val platform = CopyOnWriteArrayList<String>()
    private val answering = CopyOnWriteArrayList<String>()
    private val calls = MutableStateFlow<CallState?>(null)
    private val field = CopyOnWriteArrayList<String>()
    private val voice = VoiceController(scope, {
        object : VoiceChat {
            override suspend fun create(request: CreateRequest): AppError? = chat.create(request).errorOrNull()
            override fun open(listener: WebSocketListener) = chat.voice(listener)
            override fun answering(conversation: String) { answering += conversation }
        }
    }, { mode -> FakeSound(mode).also { sounds += it } }, object : VoicePlatform {
        override fun start(state: VoiceState) { platform += "start ${state.mode}" }
        override fun update(state: VoiceState) { platform += "update" }
        override fun takeBack() { platform += "take back" }
        override fun end() { platform += "end" }
    }, calls)

    private val order = TalkOrder(CHAT, Selection("claude", "opus", null), webSearch = true, ChatPrefs.Voice("F2", 1.05))

    /** One connection as the server sees it. */
    private class Line(val socket: WebSocket) {
        val told = CopyOnWriteArrayList<String>()
        val heard = CopyOnWriteArrayList<ByteString>()
        @Volatile var closed: Int? = null
        val start get() = AppJson.parseToJsonElement(told.first()) as JsonObject
        fun send(text: String) { socket.send(text) }
        fun piece(id: Int, text: String) { send("""{"type":"audio","id":$id,"rate":44100,"text":"$text"}"""); socket.send(byteArrayOf(1, 0, 2, 0).toByteString()) }
    }

    private class FakeSound(val mode: VoiceMode) : CallSound {
        @Volatile var listener: CallSound.Listener? = null
        val log = CopyOnWriteArrayList<String>()
        val closed get() = "close" in log
        override fun open(listener: CallSound.Listener) { this.listener = listener; log += "open" }
        override fun play(piece: Int, rate: Int, samples: ByteArray) { log += "play $piece $rate ${samples.size}" }
        override fun pause() { log += "pause" }
        override fun resume() { log += "resume" }
        override fun drop() { log += "drop" }
        override fun hold(on: Boolean) { log += "hold $on" }
        override fun waiting(on: Boolean) = Unit
        override fun close() { log += "close" }
    }

    init { serve("""{"type":"ready"}""") }
    @After fun close() { scope.cancel(); main.close(); api.close() }

    private fun serve(vararg greeting: String) {
        api.on("GET /chat/voice/session", MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
            private fun of(socket: WebSocket) = lines.first { it.socket === socket }
            override fun onOpen(webSocket: WebSocket, response: Response) { lines += Line(webSocket) }
            override fun onMessage(webSocket: WebSocket, text: String) { of(webSocket).let { it.told += text; if (it.told.size == 1) greeting.forEach(it::send) } }
            override fun onMessage(webSocket: WebSocket, bytes: ByteString) { of(webSocket).heard += bytes }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { of(webSocket).closed = code; webSocket.close(1000, null) }
        }))
    }
    private suspend fun state(predicate: (VoiceState) -> Boolean): VoiceState = withTimeout(5_000) { voice.state.first { it != null && predicate(it) }!! }
    private suspend fun gone() = withTimeout(5_000) { voice.state.first { it == null } }
    private suspend fun until(what: String, check: () -> Boolean) = try { withTimeout(5_000) { while (!check()) delay(5) } } catch (e: kotlinx.coroutines.TimeoutCancellationException) { throw AssertionError("Not in time: $what", e) }

    private suspend fun talk(order: TalkOrder = this.order): Line {
        val before = lines.size
        voice.talk(order)
        state { it.phase == VoicePhase.Listening }
        assertEquals(before + 1, lines.size)
        return lines.last()
    }

    // ---- Talk ----

    @Test fun aTalkGoesBackAndForth() = runBlocking<Unit> {
        val line = talk()
        assertEquals("""{"type":"start","mode":"talk","conversation_id":"$CHAT","selection":{"engine":"claude","model":"opus"},"web_search":true,"voice":"F2","speed":1.05}""", line.told.single())
        assertEquals(listOf("start Talk"), platform)
        val sound = sounds.single()
        sound.listener!!.microphone(ByteArray(FRAME_BYTES) { 7 })
        until("the server hears") { line.heard.size == 1 }

        line.send("""{"type":"speech"}""")
        line.send("""{"type":"heard","text":"Wie spät","final":false}""")
        assertEquals(VoicePhase.Listening, state { it.heard == "Wie spät" }.phase)
        line.send("""{"type":"heard","text":"Wie spät ist es?","final":true}""")
        assertEquals("Wie spät ist es?", state { it.phase == VoicePhase.Thinking }.heard)
        line.send("""{"type":"hush"}""")
        line.send("""{"type":"answer","run_id":"r1"}""")
        until("the conversation is read") { answering == listOf(CHAT) }

        line.piece(1, "Es ist acht."); line.piece(2, "Kurz danach.")
        until("both arrived") { sound.log.count { it.startsWith("play") } == 2 }
        assertEquals("drop", sound.log.last { !it.startsWith("play") })
        sound.listener!!.started(1)
        assertEquals("Es ist acht.", state { it.phase == VoicePhase.Speaking }.saying)
        sound.listener!!.ended(1)
        sound.listener!!.started(2)
        assertEquals(VoicePhase.Speaking, state { it.saying == "Kurz danach." }.phase)
        sound.listener!!.ended(2)
        // The answer is still being written.
        assertEquals("", state { it.phase == VoicePhase.Thinking }.saying)
        until("reported as played") { line.told.takeLast(2) == listOf("""{"type":"played","id":1}""", """{"type":"played","id":2}""") }
        line.send("""{"type":"end"}""")
        state { it.phase == VoicePhase.Listening }

        voice.stop()
        gone()
        until("hung up") { line.closed == 1000 }
        until("the microphone is off") { sound.closed }
        assertEquals("end", platform.last())
    }

    @Test fun speakingOverItPausesAndEitherGoesOnOrEndsIt() = runBlocking<Unit> {
        val line = talk()
        val sound = sounds.single()
        line.send("""{"type":"answer","run_id":"r1"}""")
        line.piece(1, "Eins."); line.piece(2, "Zwei.")
        until("both arrived") { sound.log.count { it.startsWith("play") } == 2 }
        sound.listener!!.started(1)
        state { it.phase == VoicePhase.Speaking }
        line.send("""{"type":"speech"}""")
        state { it.phase == VoicePhase.Listening }
        line.send("""{"type":"resume"}""")
        state { it.phase == VoicePhase.Speaking }
        line.send("""{"type":"hush"}""")
        assertEquals("", state { it.phase == VoicePhase.Listening }.saying)
        assertEquals(listOf("pause", "resume", "drop"), sound.log.filter { it in setOf("pause", "resume", "drop") })
        // What was thrown away is neither shown nor reported.
        sound.listener!!.ended(1)
        sound.listener!!.started(2)
        delay(50)
        assertEquals(VoicePhase.Listening, voice.state.value!!.phase)
        assertTrue(line.told.none { "played" in it })
    }

    @Test fun aTapInterruptsWhatIsBeingSaid() = runBlocking<Unit> {
        val line = talk()
        val sound = sounds.single()
        line.send("""{"type":"answer","run_id":"r1"}""")
        line.piece(1, "Eins.")
        until("arrived") { "play 1 44100 4" in sound.log }
        sound.listener!!.started(1)
        state { it.phase == VoicePhase.Speaking }
        voice.interrupt()
        state { it.phase == VoicePhase.Listening }
        assertEquals("drop", sound.log.last())
        until("the server falls silent") { """{"type":"hush"}""" in line.told }
    }

    @Test fun aFailedAnswerIsSaidAndTheTalkGoesOn() = runBlocking<Unit> {
        val line = talk()
        line.send("""{"type":"error","code":"usage_limit","message":"The limit"}""")
        line.send("""{"type":"end"}""")
        assertEquals("usage_limit", state { it.trouble != null }.trouble!!.code)
        line.send("""{"type":"heard","text":"Noch einmal.","final":true}""")
        assertNull(state { it.phase == VoicePhase.Thinking }.trouble)
        assertNull(line.closed)
    }

    @Test fun mutedOrHeldTheServerHearsSilenceInsteadOfNothing() = runBlocking<Unit> {
        val line = talk()
        val sound = sounds.single()
        voice.mute(true)
        state { it.muted }
        sound.listener!!.microphone(ByteArray(FRAME_BYTES) { 7 })
        until("silence") { line.heard.size == 1 }
        assertArrayEquals(ByteArray(FRAME_BYTES), line.heard.last().toByteArray())
        voice.mute(false)
        // An ordinary call: Iris waits for its end instead of talking into it.
        voice.hold(true)
        state { it.held && !it.muted }
        sound.listener!!.microphone(ByteArray(FRAME_BYTES) { 7 })
        until("silence") { line.heard.size == 2 }
        assertArrayEquals(ByteArray(FRAME_BYTES), line.heard.last().toByteArray())
        assertEquals("hold true", sound.log.last())
        voice.takeBack()
        until("asked for the sound") { "take back" in platform }
        voice.hold(false)
        state { !it.held }
        sound.listener!!.microphone(ByteArray(FRAME_BYTES) { 7 })
        until("words again") { line.heard.size == 3 && line.heard.last().toByteArray().all { it == 7.toByte() } }
    }

    // ---- A talk that makes its conversation ----

    @Test fun aNewConversationIsMadeOnceAlsoWhenTheLineBreaks() = runBlocking<Unit> {
        api.on("POST /chat/conversations", MockApi.ok("{}"))
        voice.talk(order.copy(conversation = null, project = "p1", temporary = true))
        // What is said before the line stands is not lost.
        until("the microphone is on") { sounds.firstOrNull()?.listener != null }
        repeat(3) { n -> sounds.single().listener!!.microphone(ByteArray(FRAME_BYTES) { n.toByte() }) }
        val first = state { it.phase == VoicePhase.Listening }
        val made = AppJson.parseToJsonElement(api.calls("POST /chat/conversations").single().body.readUtf8()) as JsonObject
        assertEquals(made.str("id"), first.conversation)
        assertEquals("p1", made.str("project_id"))
        assertTrue(first.fresh)
        assertEquals(first.conversation, lines.single().start.str("conversation_id"))
        until("the first words") { lines.single().heard.size == 3 }
        assertEquals(listOf<Byte>(0, 1, 2), lines.single().heard.map { it[0] })

        voice.entered(first.conversation)
        state { !it.fresh }
        lines.single().socket.close(1011, "gone")
        assertEquals(VoiceEnd.Lost, state { it.over }.end)
        voice.again()
        val second = state { it.phase == VoicePhase.Listening }
        assertEquals(first.conversation, second.conversation)
        assertEquals(first.conversation, lines.last().start.str("conversation_id"))
        assertEquals(2, lines.size)
        assertEquals(1, api.calls("POST /chat/conversations").size)
    }

    @Test fun aConversationThatCouldNotBeMadeIsTriedAgainUnderTheSameId() = runBlocking<Unit> {
        api.on("POST /chat/conversations", MockApi.error(503, "unavailable"), MockApi.ok("{}"))
        voice.talk(order.copy(conversation = null))
        val end = state { it.over }
        assertTrue(end.end is VoiceEnd.NotMade)
        assertNull(end.conversation)
        assertTrue(lines.isEmpty())
        until("the microphone is off") { sounds.single().closed }
        voice.again()
        val talk = state { it.phase == VoicePhase.Listening }
        val ids = api.calls("POST /chat/conversations").map { (AppJson.parseToJsonElement(it.body.readUtf8()) as JsonObject).str("id") }
        assertEquals(listOf(talk.conversation, talk.conversation), ids)
    }

    @Test fun endedWhileItConnectsNothingComesAfter() = runBlocking<Unit> {
        api.on("POST /chat/conversations", MockApi.ok("{}").setHeadersDelay(300, TimeUnit.MILLISECONDS))
        voice.talk(order.copy(conversation = null))
        until("asked for") { api.calls("POST /chat/conversations").size == 1 }
        voice.stop()
        gone()
        until("the microphone is off") { sounds.single().closed }
        delay(500)
        assertNull(voice.state.value)
        assertTrue("no line was opened", api.calls("GET /chat/voice/session").isEmpty())
    }

    // ---- Which page it belongs to ----

    @Test fun aTalkOutlivesItsPageButNotAnotherConversation() = runBlocking<Unit> {
        talk()
        voice.left(CHAT)
        voice.entered(CHAT)
        delay(50)
        assertEquals(VoicePhase.Listening, voice.state.value!!.phase)
        voice.entered("other")
        gone()
        talk()
        // Back on the page of a new conversation.
        voice.entered(null)
        gone()
    }

    // ---- Dictation ----

    @Test fun dictationWritesAtTheEndOfTheField() = runBlocking<Unit> {
        voice.dictate(null, "Hallo", 1_000, field::add)
        state { it.phase == VoicePhase.Listening }
        val line = lines.single()
        assertEquals("""{"type":"start","mode":"dictate"}""", line.told.single())
        line.send("""{"type":"heard","text":"wie geht","final":false}""")
        line.send("""{"type":"heard","text":"Wie geht es dir?","final":true}""")
        line.send("""{"type":"heard","text":"Mir","final":false}""")
        until("three times") { field.size == 3 }
        assertEquals(listOf("Hallo wie geht", "Hallo Wie geht es dir?", "Hallo Wie geht es dir? Mir"), field)
        assertEquals(field.last(), voice.state.value!!.written)

        voice.finish()
        state { it.finishing }
        until("told") { line.told.last() == """{"type":"finish"}""" }
        until("the microphone is off before the last word") { sounds.single().closed }
        sounds.single().listener!!.microphone(ByteArray(FRAME_BYTES))
        line.send("""{"type":"heard","text":"Mir auch.","final":true}""")
        line.send("""{"type":"finished"}""")
        gone()
        assertEquals("Hallo Wie geht es dir? Mir auch.", field.last())
        assertTrue("nothing after the end", line.heard.isEmpty())
        until("hung up") { line.closed == 1000 }
    }

    @Test fun dictationThatBreaksSaysWhy() = runBlocking<Unit> {
        serve()
        voice.dictate(CHAT, "", 1_000, field::add)
        until("connected") { lines.size == 1 }
        lines.single().socket.close(4003, "voice_missing")
        val end = state { it.over }
        assertEquals(VoiceEnd.NotSetUp, end.end)
        assertEquals(CHAT, end.conversation)
        voice.stop()
        gone()
    }

    @Test fun spacesStandWhereWritingWouldHaveThem() {
        assertEquals("Hallo Welt", DictatedText("Hallo").heard("Welt ", true))
        assertEquals("(so", DictatedText("(").heard("so", false))
        assertEquals("Ende.", DictatedText("Ende").heard(".", true))
        assertEquals("neu", DictatedText("").heard("neu", true))
        assertEquals("Zeile\nneu", DictatedText("Zeile\n").heard("neu", true))
        assertEquals("no longer than a message may be", "ab c", DictatedText("ab", 4).heard("cde", true))
        val two = DictatedText("")
        two.heard("Eins.", true)
        assertEquals("Eins. Zw", two.heard("Zw", false))
        assertEquals("Eins. Zwei.", two.heard("Zwei.", true))
    }

    // ---- Reading out ----

    @Test fun readingOutEndsWithTheAnswerOrWithATap() = runBlocking<Unit> {
        voice.read(CHAT, "m1", ChatPrefs.Voice("M1", 1.2))
        until("connected") { lines.size == 1 && lines.single().told.isNotEmpty() }
        assertEquals("""{"type":"start","mode":"read","conversation_id":"$CHAT","message_id":"m1","voice":"M1","speed":1.2}""", lines.single().told.single())
        assertEquals("m1", voice.state.value!!.message)
        lines.single().piece(1, "Vorgelesen.")
        until("arrived") { "play 1 44100 4" in sounds.single().log }
        sounds.single().listener!!.started(1)
        state { it.phase == VoicePhase.Speaking }
        sounds.single().listener!!.ended(1)
        lines.single().send("""{"type":"end"}""")
        gone()

        voice.read(CHAT, "m2", ChatPrefs.Voice("M1", 1.2))
        until("connected") { lines.size == 2 }
        voice.stop()
        gone()
        until("silent") { sounds.last().closed }
        // Leaving the page ends it, and so does something else that wants the sound.
        voice.read(CHAT, "m3", ChatPrefs.Voice("M1", 1.2))
        state { it.message == "m3" }
        voice.left("other")
        voice.left(CHAT)
        gone()
        voice.read(CHAT, "m4", ChatPrefs.Voice("M1", 1.2))
        state { it.message == "m4" }
        voice.hold(true)
        gone()
    }

    // ---- One at a time, and who goes first ----

    @Test fun startingOneEndsTheOther() = runBlocking<Unit> {
        voice.dictate(CHAT, "", 1_000, field::add)
        state { it.phase == VoicePhase.Listening }
        voice.read(CHAT, "m1", ChatPrefs.Voice("F2", 1.0))
        state { it.mode == VoiceMode.Read }
        until("the first line is closed") { lines.first().closed == 1000 }
        until("its microphone too") { sounds.first().closed }
        lines.first().send("""{"type":"heard","text":"zu spät","final":true}""")
        voice.talk(order)
        state { it.mode == VoiceMode.Talk && it.phase == VoicePhase.Listening }
        assertTrue(field.isEmpty())
        assertEquals(listOf(VoiceMode.Dictate, VoiceMode.Read, VoiceMode.Talk), sounds.map { it.mode })
        assertEquals(listOf("start Dictate", "end", "start Read", "end", "start Talk"), platform)
    }

    @Test fun theCallOfAnAgentGoesFirst() = runBlocking<Unit> {
        talk()
        val ringing = CallState(AgentCall("c1", "Karlotta", "claude", "x", "s1", null))
        calls.value = ringing
        assertEquals(VoiceEnd.Call, state { it.over }.end)
        until("the microphone is free") { sounds.single().closed }
        voice.again()
        delay(50)
        assertTrue("not while it rings", voice.state.value!!.over)
        assertEquals(1, sounds.size)
        calls.value = ringing.copy(phase = CallPhase.Ended, end = CallEnd.HungUp)
        voice.again()
        state { it.phase == VoicePhase.Listening }
    }

    @Test fun inTheBackgroundOnlyATalkWithItsServiceGoesOn() = runBlocking<Unit> {
        talk()
        voice.background(kept = true)
        delay(50)
        assertEquals(VoicePhase.Listening, voice.state.value!!.phase)
        voice.background(kept = false)
        assertEquals(VoiceEnd.Away, state { it.over }.end)
        voice.read(CHAT, "m1", ChatPrefs.Voice("F2", 1.0))
        state { it.mode == VoiceMode.Read }
        voice.background(kept = false)
        gone()
        voice.dictate(CHAT, "", 1_000, field::add)
        state { it.phase == VoicePhase.Listening }
        voice.background(kept = false)
        state { it.finishing }
    }

    @Test fun everyWayTheServerHangsUpHasItsReason() {
        assertEquals(VoiceEnd.SignedOut, VoiceController.endOf(4001, "signed out"))
        assertEquals(VoiceEnd.SwitchedOff, VoiceController.endOf(4003, "voice_off"))
        assertEquals(VoiceEnd.Unreachable, VoiceController.endOf(4003, "voice_unreachable"))
        assertEquals(VoiceEnd.Busy, VoiceController.endOf(4003, "voice_busy"))
        assertEquals(VoiceEnd.Refused, VoiceController.endOf(4003, "not_found"))
        assertEquals(VoiceEnd.Lost, VoiceController.endOf(1000, ""))
        assertEquals(VoiceEnd.SignedOut, VoiceController.endOf(401))
        assertEquals(VoiceEnd.Refused, VoiceController.endOf(404))
        assertEquals(VoiceEnd.Lost, VoiceController.endOf(502))
        assertEquals(VoiceEnd.Lost, VoiceController.endOf(null))
    }

    private companion object { const val CHAT = "11111111-1111-4111-8111-111111111111" }
}

package io.uggs.orchestrator.call

import io.uggs.orchestrator.core.time.Clock
import io.uggs.orchestrator.support.MockApi
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.newSingleThreadContext
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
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

/** One call against a server that speaks docs/calls.md, without a microphone, a loudspeaker or Telecom. */
@OptIn(ExperimentalCoroutinesApi::class)
class CallControllerTest {
    private val api = MockApi()
    private val main = newSingleThreadContext("call-main")
    private val scope = CoroutineScope(SupervisorJob() + main)
    private val lines = CopyOnWriteArrayList<WebSocket>()
    private val told = CopyOnWriteArrayList<String>()
    private val heard = CopyOnWriteArrayList<ByteString>()
    private val sound = FakeSound()
    private val platform = CopyOnWriteArrayList<String>()
    private val calls = CallController(scope, Clock.System, { api.client() }, { sound }, object : CallPlatform {
        override fun ring(state: CallState) { platform += "ring" }
        override fun talk(state: CallState) { platform += "talk" }
        override fun update(state: CallState) = Unit
        override fun speaker(on: Boolean) { platform += "speaker $on" }
        override fun takeBack() { platform += "take back" }
        override fun end(state: CallState) { platform += "end ${state.end}" }
    })
    private val call = AgentCall("c1", "Karlotta", "claude", "Database is down", "s1", null)

    private class FakeSound : CallSound {
        lateinit var listener: CallSound.Listener
        val log = CopyOnWriteArrayList<String>()
        override fun open(listener: CallSound.Listener) { this.listener = listener; log += "open" }
        override fun play(piece: Int, rate: Int, samples: ByteArray) { log += "play $piece $rate ${samples.size}" }
        override fun pause() { log += "pause" }
        override fun resume() { log += "resume" }
        override fun drop() { log += "drop" }
        override fun hold(on: Boolean) { log += "hold $on" }
        override fun waiting(on: Boolean) = Unit
        override fun close() { log += "close" }
    }

    @After fun close() { scope.cancel(); main.close(); api.close() }

    private fun serve(vararg greeting: String) {
        api.on("GET /calls/c1/audio", MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) { lines += webSocket; greeting.forEach(webSocket::send) }
            override fun onMessage(webSocket: WebSocket, text: String) { told += text }
            override fun onMessage(webSocket: WebSocket, bytes: ByteString) { heard += bytes }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(1000, null) }
        }))
    }
    private suspend fun state(predicate: (CallState) -> Boolean): CallState = withTimeout(5_000) { calls.state.first { it != null && predicate(it) }!! }
    private suspend fun until(what: String, check: () -> Boolean) = withTimeout(5_000) { while (!check()) kotlinx.coroutines.delay(5) }.also { assertTrue(what, check()) }
    private suspend fun talk(): WebSocket {
        serve("""{"type":"call","call_id":"c1","agent":"Karlotta","engine":"claude","reason":"x","seconds":0,"agent_listens":false}""")
        calls.ring(call)
        state { it.phase == CallPhase.Ringing }
        calls.answer()
        state { it.phase == CallPhase.Working }
        return lines.last()
    }
    private fun WebSocket.piece(id: Int, text: String) {
        send("""{"type":"audio","id":$id,"rate":22050,"text":"$text"}""")
        send(byteArrayOf(1, 0, 2, 0).toByteString())
    }

    @Test fun itTalksBackAndForth() = runBlocking {
        val line = talk()
        assertEquals(listOf("ring", "talk"), platform)
        line.piece(1, "The database is down.")
        until("played") { "play 1 22050 4" in sound.log }
        sound.listener.started(1)
        assertEquals("The database is down.", state { it.phase == CallPhase.Speaking }.saying)
        line.send("""{"type":"agent","listens":true}""")
        sound.listener.ended(1)
        state { it.phase == CallPhase.Listening }
        until("reported as played") { """{"type":"played","id":1}""" in told }
        sound.listener.microphone(ByteArray(FRAME_BYTES) { 7 })
        until("microphone") { heard.size == 1 }
        line.send("""{"type":"heard","text":"Restart it","final":false}""")
        line.send("""{"type":"heard","text":"Restart it.","final":true}""")
        line.send("""{"type":"agent","listens":false}""")
        assertEquals("Restart it.", state { it.phase == CallPhase.Working }.heard)
        calls.hangUp()
        assertEquals(CallEnd.HungUp, state { it.phase == CallPhase.Ended }.end)
        until("told the server") { """{"type":"hangup"}""" in told }
        until("closed the sound") { "close" in sound.log }
        assertEquals("end HungUp", platform.last())
    }

    @Test fun itFallsSilentWhenSomebodySpeaksAndGoesOnWhenItWasNothing() = runBlocking {
        val line = talk()
        line.piece(1, "One."); line.piece(2, "Two.")
        until("both arrived") { sound.log.count { it.startsWith("play") } == 2 }
        sound.listener.started(1)
        state { it.phase == CallPhase.Speaking }
        line.send("""{"type":"speech"}""")
        state { it.phase == CallPhase.Listening }
        line.send("""{"type":"resume"}""")
        state { it.phase == CallPhase.Speaking }
        line.send("""{"type":"hush"}""")
        state { it.phase == CallPhase.Working }
        assertEquals(listOf("pause", "resume", "drop"), sound.log.filter { it in setOf("pause", "resume", "drop") }.takeLast(3))
        // What was thrown away is not reported as played.
        sound.listener.ended(1)
        kotlinx.coroutines.delay(50)
        assertTrue(told.none { "played" in it })
    }

    /** The phone fell silent when the speech began. Whatever comes next has to be heard, with or without a `hush`. */
    @Test fun afterAnAnswerTheNextSentenceSoundsAgain() = runBlocking {
        val line = talk()
        line.send("{\"type\":\"speech\"}")
        until("silent") { sound.log.last() == "pause" }
        line.send("{\"type\":\"heard\",\"text\":\"Yes.\",\"final\":true}")
        until("no longer paused") { sound.log.last() == "drop" }
    }

    @Test fun anOrdinaryCallHoldsItWithoutTouchingTheMute() = runBlocking {
        talk()
        calls.mute(true)
        state { it.muted }
        calls.hold(true)
        state { it.held }
        until("held") { sound.log.last() == "hold true" }
        calls.takeBack()
        until("asked for") { "take back" in platform }
        calls.hold(false)
        assertTrue(state { !it.held }.muted)
        until("sounds again") { sound.log.last() == "hold false" }
    }

    @Test fun hangingUpWithoutANetworkStillReachesTheServer() = runBlocking {
        api.on("POST /calls/c1/decline", MockApi.ok("{\"declined\":true}"))
        val line = talk()
        api.on("GET /calls/c1/audio", MockApi.error(503, "unavailable"))
        line.close(1001, "gone")
        state { it.phase == CallPhase.Reconnecting }
        calls.hangUp()
        assertEquals(CallEnd.HungUp, state { it.phase == CallPhase.Ended }.end)
        until("told") { api.calls("POST /calls/c1/decline").size == 1 }
    }

    @Test fun pushesInTheWrongOrderAndLostOnesDoNotRingForACallThatIsOver() = runBlocking {
        calls.over("c1", "missed")
        calls.ring(call)
        kotlinx.coroutines.delay(50)
        assertNull(calls.state.value)
        // The end of the first was never delivered: the server has moved on, so the second rings.
        calls.ring(call.copy(id = "c2"))
        state { it.call.id == "c2" }
        calls.ring(call.copy(id = "c3"))
        assertEquals(CallPhase.Ringing, state { it.call.id == "c3" }.phase)
        assertEquals(listOf("ring", "end Missed", "ring"), platform)
    }

    @Test fun onlyAnEndThatNeedsAWordKeepsThePageOpen() {
        val answered = CallState(call, CallPhase.Ended, answeredAt = 1)
        assertTrue(answered.copy(end = CallEnd.HungUp).endedQuietly)
        assertTrue(answered.copy(end = CallEnd.AgentHungUp).endedQuietly)
        assertTrue(!answered.copy(end = CallEnd.ConnectionLost).endedQuietly)
        // Never answered: there is nothing to read, and on a locked device nothing to show.
        assertTrue(CallState(call, CallPhase.Ended, end = CallEnd.VoiceFailed).endedQuietly)
    }

    @Test fun mutedItSendsSilenceInsteadOfNothing() = runBlocking {
        talk()
        calls.mute(true)
        state { it.muted }
        sound.listener.microphone(ByteArray(FRAME_BYTES) { 7 })
        until("silence") { heard.size == 1 }
        assertArrayEquals(ByteArray(FRAME_BYTES), heard.single().toByteArray())
    }

    @Test fun itComesBackIntoTheCallAfterAGapInTheNetwork() = runBlocking {
        val line = talk()
        line.piece(1, "One.")
        until("arrived") { "play 1 22050 4" in sound.log }
        line.close(1001, "gone")
        state { it.phase == CallPhase.Reconnecting }
        state { it.phase == CallPhase.Working }
        assertEquals(2, lines.size)
        // The server sends what was not played once more, so the rest of the old piece goes.
        assertEquals("drop", sound.log.last { it != "open" && !it.startsWith("hold") })
        assertEquals(1, sound.log.count { it == "open" })
        lines.last().send("""{"type":"ended","reason":"agent_hung_up"}""")
        assertEquals(CallEnd.AgentHungUp, state { it.phase == CallPhase.Ended }.end)
    }

    @Test fun aCallAnotherDeviceTookEndsAtOnce() = runBlocking {
        api.on("GET /calls/c1/audio", MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) { webSocket.close(4003, "call_taken") }
        }))
        calls.ring(call)
        calls.answer()
        assertEquals(CallEnd.AnsweredElsewhere, state { it.phase == CallPhase.Ended }.end)
        calls.dismiss()
        withTimeout(5_000) { calls.state.first { it == null } }
        assertNull(calls.state.value)
    }

    @Test fun decliningTellsTheServerAndAPushStopsTheRinging() = runBlocking {
        api.on("POST /calls/c1/decline", MockApi.ok("""{"declined":true}"""))
        calls.ring(call)
        calls.decline()
        assertEquals(CallEnd.Declined, state { it.phase == CallPhase.Ended }.end)
        until("declined on the server") { api.calls("POST /calls/c1/decline").size == 1 }
        calls.ring(call.copy(id = "c2"))
        state { it.call.id == "c2" && it.phase == CallPhase.Ringing }
        // A push about another call changes nothing.
        calls.over("c1", "missed")
        calls.over("c2", "answered_elsewhere")
        assertEquals(CallEnd.AnsweredElsewhere, state { it.phase == CallPhase.Ended }.end)
    }

    @Test fun aPushThatComesTooLateDoesNotRing() = runBlocking {
        calls.ring(call.copy(expiresAt = System.currentTimeMillis() - 1))
        kotlinx.coroutines.delay(50)
        assertNull(calls.state.value)
        calls.ring(call.copy(expiresAt = System.currentTimeMillis() + 80))
        assertEquals(CallEnd.Missed, state { it.phase == CallPhase.Ended }.end)
    }

    @Test fun openingTheAppFindsACallThatRings() = runBlocking {
        api.on("GET /calls/current", MockApi.ok("""{"call":{"call_id":"c9","state":"ringing","agent_name":"Karlotta","engine":"claude","reason":"x","target_id":"s1","expires_at":"2099-01-01T00:00:00Z"}}"""))
        calls.look()
        assertEquals("c9", state { it.phase == CallPhase.Ringing }.call.id)
    }

    @Test fun settingsNameOneThingAtATime() {
        assertEquals(CallHealth.Ready, callHealth(notifications = true, channel = true, microphone = true, fullScreen = true))
        assertEquals(CallHealth.NoNotifications, callHealth(notifications = false, channel = false, microphone = false, fullScreen = false))
        assertEquals(CallHealth.ChannelOff, callHealth(notifications = true, channel = false, microphone = false, fullScreen = false))
        assertEquals(CallHealth.NoMicrophone, callHealth(notifications = true, channel = true, microphone = false, fullScreen = false))
        assertEquals(CallHealth.NoFullScreen, callHealth(notifications = true, channel = true, microphone = true, fullScreen = false))
    }
}

package io.uggs.orchestrator

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import android.service.notification.StatusBarNotification
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.app.AppGraph
import io.uggs.orchestrator.call.AgentCall
import io.uggs.orchestrator.call.CallActions
import io.uggs.orchestrator.call.CallActivity
import io.uggs.orchestrator.call.CallEnd
import io.uggs.orchestrator.call.CallNotifications
import io.uggs.orchestrator.call.CallPhase
import io.uggs.orchestrator.call.CallScreen
import io.uggs.orchestrator.call.CallSound
import io.uggs.orchestrator.call.CallState
import io.uggs.orchestrator.call.DeviceCallSound
import io.uggs.orchestrator.call.HEAR_RATE
import io.uggs.orchestrator.harness.CompanionTestServer
import io.uggs.orchestrator.harness.screenshot
import io.uggs.orchestrator.harness.waitForTag
import io.uggs.orchestrator.push.NotificationChannels
import io.uggs.orchestrator.ui.theme.OrchestratorTheme
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okio.ByteString.Companion.toByteString
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicReference

/** An agent calls (docs/calls.md): push, notification, foreground service and page, against a server that speaks the protocol. */
@RunWith(AndroidJUnit4::class)
class CallUiTest {
    @get:Rule(order = 0) val server = CompanionTestServer()
    @get:Rule(order = 1) val compose = createEmptyComposeRule()
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context: Context = instrumentation.targetContext
    private val manager = context.getSystemService(NotificationManager::class.java)
    private val calls get() = server.graph.calls
    private val line = AtomicReference<WebSocket>()
    private val told = CopyOnWriteArrayList<String>()
    private val sound = QuietSound()

    private class QuietSound : CallSound {
        @Volatile var listener: CallSound.Listener? = null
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
        AppGraph.callSoundFactory = { sound }
        server.seedPairing()
        server.respond("GET", "/calls/$CALL/audio") {
            MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    line.set(webSocket)
                    webSocket.send("""{"type":"call","call_id":"$CALL","agent":"Karlotta","engine":"claude","reason":"$REASON","seconds":0,"agent_listens":false}""")
                }
                override fun onMessage(webSocket: WebSocket, text: String) { told += text }
                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(1000, null) }
            })
        }
    }

    @After fun close() {
        calls.hangUp()
        until("the call is gone") { notification() == null }
        calls.dismiss()
        AppGraph.callSoundFactory = null
    }

    private fun notification(id: Int? = null): StatusBarNotification? = manager.activeNotifications.firstOrNull { if (id == null) it.id in CallNotifications.ALL else it.id == id }
    private fun until(what: String, timeout: Long = 10_000, check: () -> Boolean) {
        val end = SystemClock.elapsedRealtime() + timeout
        while (!check()) { if (SystemClock.elapsedRealtime() > end) throw AssertionError("Not in time: $what"); SystemClock.sleep(50) }
    }
    private fun ring() {
        server.push(mapOf("kind" to "call", "notification_id" to CALL, "device_id" to server.deviceId, "call_id" to CALL, "target_id" to CHAT, "agent_name" to "Karlotta",
            "engine" to "claude", "reason" to REASON, "expires_at" to Instant.now().plusSeconds(45).toString()))
        until("it rings") { notification() != null && calls.state.value?.phase == CallPhase.Ringing }
    }
    private fun openPage() { context.startActivity(CallActivity.intent(context, CallActivity.ACTION_SHOW).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); compose.waitForTag("screen-call") }

    @Test fun aPushRingsAndTheCallRunsUntilSomebodyHangsUp() {
        ring()
        val ringing = notification()!!.notification
        assertEquals(NotificationChannels.CALLS, ringing.channelId)
        assertEquals(Notification.CATEGORY_CALL, ringing.category)
        assertNotNull("fills the locked screen", ringing.fullScreenIntent)
        assertTrue("rings until somebody reacts", ringing.flags and Notification.FLAG_INSISTENT != 0)
        assertEquals("the lock screen does not say why", null, ringing.publicVersion.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()?.takeIf { REASON in it })
        until("the service holds it") { notification()!!.notification.flags and Notification.FLAG_FOREGROUND_SERVICE != 0 }

        openPage()
        compose.onNodeWithTag("call-agent").assertTextContains("Karlotta")
        compose.onNodeWithTag("call-reason").assertTextContains(REASON)
        compose.onNodeWithTag("call-answer").performClick()
        compose.waitForTag("call-hang-up")
        until("answered") { line.get() != null && calls.state.value?.phase == CallPhase.Working }
        // The ringtone repeats for as long as its notification stands.
        until("it no longer rings") { notification(CallNotifications.RINGING) == null && notification(CallNotifications.ONGOING) != null }
        assertEquals(0, notification(CallNotifications.ONGOING)!!.notification.flags and Notification.FLAG_INSISTENT)
        line.get().send("""{"type":"audio","id":1,"rate":22050,"text":"The database is down. Shall I restart it?"}""")
        line.get().send(ByteArray(4).toByteString())
        compose.waitForTag("call-saying")
        compose.onNodeWithTag("call-saying").assertTextContains("The database is down. Shall I restart it?")
        line.get().send("""{"type":"heard","text":"Yes, please.","final":true}""")
        compose.waitForTag("call-heard")

        compose.onNodeWithTag("call-mute").performClick()
        until("muted") { calls.state.value?.muted == true }
        compose.onNodeWithTag("call-hang-up").performClick()
        until("the server knows") { """{"type":"hangup"}""" in told }
        until("the notification is gone") { notification() == null }
        compose.waitUntil(10_000) { compose.onAllNodesWithTag("screen-call").fetchSemanticsNodes(atLeastOneRootRequired = false).isEmpty() }
    }

    @Test fun decliningFromTheNotificationTellsTheServer() {
        ring()
        // CallStyle puts Decline before Answer.
        notification()!!.notification.actions.first().actionIntent.send()
        until("declined") { server.requests("POST", "/calls/$CALL/decline").size == 1 }
        until("the notification is gone") { notification() == null }
        assertEquals(CallEnd.Declined, calls.state.value?.end)
    }

    @Test fun anotherDeviceThatAnswersStopsTheRinging() {
        ring()
        server.push(mapOf("kind" to "call_ended", "notification_id" to "n2", "device_id" to server.deviceId, "call_id" to CALL, "target_id" to CHAT, "reason" to "answered_elsewhere"))
        until("silent") { notification() == null }
        assertEquals(CallEnd.AnsweredElsewhere, calls.state.value?.end)
    }

    /** A device that was away gets both pushes at once. Android ends an app that stops its service before it showed itself. */
    @Test fun aCallThatIsOverAsSoonAsItRingsLeavesNothingBehind() {
        repeat(8) { n ->
            val id = CALL.dropLast(1) + n
            server.push(mapOf("kind" to "call", "notification_id" to id, "device_id" to server.deviceId, "call_id" to id, "target_id" to CHAT, "agent_name" to "Karlotta",
                "engine" to "claude", "reason" to REASON, "expires_at" to Instant.now().plusSeconds(45).toString()))
            server.push(mapOf("kind" to "call_ended", "notification_id" to "e$n", "device_id" to server.deviceId, "call_id" to id, "target_id" to CHAT, "reason" to "missed"))
        }
        until("nothing rings") { calls.state.value?.phase == CallPhase.Ended && notification() == null }
        SystemClock.sleep(1_500)
        assertEquals(null, notification())
    }

    /** The real microphone and loudspeaker classes, whose errors no stand-in would show. */
    @Test fun theDevicesOwnSoundHearsAndPlaysToTheEnd() {
        val events = CopyOnWriteArrayList<String>()
        val frames = CopyOnWriteArrayList<Int>()
        val device = DeviceCallSound()
        device.open(object : CallSound.Listener {
            override fun microphone(samples: ByteArray) { frames += samples.size }
            override fun started(piece: Int) { events += "started $piece" }
            override fun ended(piece: Int) { events += "ended $piece" }
        })
        try {
            until("it hears") { frames.size > HEAR_RATE / 512 / 2 }
            assertTrue(frames.all { it == 1024 })
            // An odd length must not keep it for ever.
            device.play(1, 22_050, ByteArray(22_050 / 2))
            device.play(2, 22_050, ByteArray(22_050 / 2))
            until("both were played") { events == listOf("started 1", "ended 1", "started 2", "ended 2") }
            device.play(3, 22_050, ByteArray(22_050 * 2 * 20))
            until("it plays") { "started 3" in events }
            device.pause()
            device.resume()
            device.hold(true)
            device.drop()
            device.play(5, 22_050, ByteArray(4_410))
            SystemClock.sleep(400)
            assertTrue("held, nothing sounds", "started 5" !in events)
            device.hold(false)
            device.play(4, 22_050, ByteArray(4_410))
            until("what was dropped is not reported") { "ended 4" in events }
            assertTrue(events.toString(), "ended 3" !in events)
        } finally { device.close() }
    }

    @Test fun everyStateOfThePage() {
        val call = AgentCall(CALL, "Karlotta", "claude", REASON, CHAT, null)
        val talking = CallState(call, CallPhase.Speaking, answeredAt = System.nanoTime() / 1_000_000 - 83_000, saying = "The database server in Cologne is down. Shall I restart it, or wait until six?", heard = "What happened exactly?")
        val states = listOf(
            Triple("call-ringing", CallState(call), false), Triple("call-ringing-locked", CallState(call), true),
            Triple("call-speaking", talking, false), Triple("call-listening-muted", talking.copy(phase = CallPhase.Listening, muted = true, speaker = true), false),
            Triple("call-working", talking.copy(phase = CallPhase.Working), false), Triple("call-reconnecting", talking.copy(phase = CallPhase.Reconnecting), false),
            Triple("call-held", talking.copy(held = true), false), Triple("call-speaking-locked", talking, true),
            Triple("call-lost", talking.copy(phase = CallPhase.Ended, end = CallEnd.ConnectionLost), false),
        )
        for ((name, state, locked) in states) page(name) { CallScreen(state, locked, microphoneRefused = false, CallActions()) }
        page("call-no-microphone") { CallScreen(CallState(call), locked = false, microphoneRefused = true, CallActions()) }
    }

    private fun page(name: String, content: @androidx.compose.runtime.Composable () -> Unit) {
        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            scenario.onActivity { it.setContent { OrchestratorTheme { content() } } }
            compose.waitForTag("screen-call")
            compose.screenshot(name)
        }
    }

    private companion object {
        const val CALL = "33333333-3333-4333-8333-333333333333"
        const val CHAT = "11111111-1111-4111-8111-111111111111"
        const val REASON = "Database in Cologne is down"
    }
}

package io.uggs.orchestrator.call

import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.getOrNull
import io.uggs.orchestrator.core.network.Endpoints
import io.uggs.orchestrator.core.network.errorOrNull
import io.uggs.orchestrator.core.time.Clock
import io.uggs.orchestrator.core.time.epochMillis
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.intOrNull
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString

/** What the rest of the device does about a call: ringing, the foreground service, routes and headsets. */
interface CallPlatform {
    fun ring(state: CallState)
    /** Answered; from here on the microphone may be used. */
    fun talk(state: CallState)
    /** [state] changed in a way the notification shows. */
    fun update(state: CallState)
    fun speaker(on: Boolean)
    /** Takes the call back after an ordinary one. */
    fun takeBack() {}
    fun end(state: CallState)
    /** The page of the call, for an answer that did not come from there. */
    fun open() {}
}

/**
 * The one call of this device, from the first ring to the last word (docs/calls.md). The server decides what
 * is said when; this keeps up with it: it plays, falls silent when somebody speaks, and comes back into the
 * call after a gap in the network. [scope] must be confined to one thread (the main one).
 */
class CallController(
    private val scope: CoroutineScope,
    private val clock: Clock,
    /** The API of the current pairing. */
    private val api: () -> ApiClient?,
    private val sounds: () -> CallSound,
    private val platform: CallPlatform,
) {
    private val current = MutableStateFlow<CallState?>(null)
    val state: StateFlow<CallState?> = current.asStateFlow()

    private var sound: CallSound? = null
    private var socket: WebSocket? = null
    private var ringing: Job? = null
    private var retry: Job? = null
    private var attempts = 0
    private var agentListens = false
    private var header: Header? = null
    /** What lies on the loudspeaker and was not played to its end. */
    private val pieces = linkedMapOf<Int, String>()

    /** Calls that are over: a push that rings for one comes too late. */
    private val gone = ArrayDeque<String>()

    private class Header(val id: Int, val rate: Int, val text: String)

    // ---- before it is answered -------------------------------------------------------------------------

    fun ring(call: AgentCall) = onMain {
        val now = current.value
        if (call.id in gone || now?.call?.id == call.id || now?.ongoing == true) return@onMain
        // The server knows one call at a time: the one that still rings here is over, and its push got lost.
        if (now?.phase == CallPhase.Ringing) finish(CallEnd.Missed)
        val left = call.expiresAt?.let { it - clock.now() } ?: RING_MS
        if (left <= 0) return@onMain
        set(CallState(call))
        platform.ring(current.value!!)
        ringing = scope.launch { delay(left.coerceAtMost(RING_MS)); if (current.value?.phase == CallPhase.Ringing) finish(CallEnd.Missed) }
    }

    /** The app came to the front: a call may be ringing whose push has not arrived. */
    fun look() = onMain {
        if (current.value?.phase.let { it != null && it != CallPhase.Ended }) return@onMain
        val call = api()?.get<JsonObject>(Endpoints.CALLS + "/current")?.getOrNull()?.get("call") as? JsonObject ?: return@onMain
        if (call.str("state") == "ringing") parse(call)?.let(::ring)
    }

    /** The server says that a call is over, or that another device took it. */
    fun over(id: String, reason: String?) = onMain {
        forget(id)
        if (current.value?.call?.id == id && current.value?.phase == CallPhase.Ringing) finish(CallEnd.of(reason))
    }

    fun decline() = onMain {
        val call = current.value?.takeIf { it.phase == CallPhase.Ringing }?.call ?: return@onMain
        finish(CallEnd.Declined)
        tell(call.id)
    }

    /** From a notification that outlived the app: nothing rings here any more, but the server still waits. */
    fun decline(id: String) = onMain { if (current.value?.call?.id == id) decline() else { forget(id); tell(id) } }

    /** Declines, or hangs up a call whose socket is gone; tried again while the server may still wait. */
    private suspend fun tell(id: String) {
        repeat(5) { attempt ->
            val answer = api()?.post<JsonObject, JsonObject>("${Endpoints.CALLS}/$id/decline", JsonObject(emptyMap())) ?: return
            val error = answer.errorOrNull() ?: return
            if (error !is AppError.Offline && error !is AppError.Timeout && error !is AppError.Server) return
            delay(1_000L * (attempt + 1))
        }
    }

    // ---- the call --------------------------------------------------------------------------------------

    /** Needs the microphone permission; the page asks for it first. */
    fun answer() = onMain {
        val now = current.value?.takeIf { it.phase == CallPhase.Ringing } ?: return@onMain
        ringing?.cancel()
        attempts = 0
        set(now.copy(phase = CallPhase.Connecting))
        platform.talk(current.value!!)
        connect(now.call.id)
    }

    fun hangUp() = onMain {
        val now = current.value ?: return@onMain
        if (now.phase == CallPhase.Ringing) { decline(); return@onMain }
        if (!now.ongoing) return@onMain
        val told = socket?.send(HANG_UP) == true
        finish(CallEnd.HungUp)
        if (!told) tell(now.call.id)
    }

    fun mute(on: Boolean) = onMain { change { it.copy(muted = on) } }
    fun speaker(on: Boolean) = onMain { if (current.value?.ongoing == true) platform.speaker(on) }
    /** The sound goes somewhere else now, whoever moved it. */
    fun routed(speaker: Boolean) = onMain { change { it.copy(speaker = speaker) } }
    /** An ordinary call came in between: neither side hears anything until it is over. */
    fun hold(on: Boolean) = onMain { change { it.copy(held = on) }; sound?.hold(on) }
    fun takeBack() = onMain { if (current.value?.held == true) platform.takeBack() }
    fun dismiss() = onMain { if (current.value?.phase == CallPhase.Ended) current.value = null }

    private fun connect(id: String) {
        val client = api() ?: return finish(CallEnd.Stopped)
        socket = client.callSocket("${Endpoints.CALLS}/$id/audio", Line(id))
    }

    private inner class Line(private val id: String) : WebSocketListener() {
        private fun mine(webSocket: WebSocket, block: suspend () -> Unit) = onMain { if (socket === webSocket && current.value?.call?.id == id) block() }
        override fun onMessage(webSocket: WebSocket, text: String) = mine(webSocket) { (runCatching { AppJson.parseToJsonElement(text) }.getOrNull() as? JsonObject)?.let(::message) }
        override fun onMessage(webSocket: WebSocket, bytes: ByteString) = mine(webSocket) { heardSound(bytes.toByteArray()) }
        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
            mine(webSocket) { if (code == 1000 || code == 4003 || code == 4001) finish(CallEnd.of(reason)) else lost() }
        }
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = mine(webSocket) {
            // The server answered, and the answer was no: trying again changes nothing.
            if (response != null && response.code in 400..499) finish(CallEnd.Over) else lost()
        }
    }

    private fun lost() {
        val now = current.value?.takeIf { it.ongoing } ?: return
        socket = null
        silence()
        if (attempts >= RETRY_MS.size) return finish(CallEnd.ConnectionLost)
        set(now.copy(phase = CallPhase.Reconnecting))
        retry = scope.launch { delay(RETRY_MS[attempts++]); connect(now.call.id) }
    }

    private fun message(event: JsonObject) {
        when (event.str("type")) {
            "call" -> {
                attempts = 0
                silence()
                agentListens = event.flag("agent_listens")
                if (sound == null) sound = sounds().also { it.open(ears); it.hold(current.value?.held == true) }
                val seconds = event.number("seconds") ?: 0
                change { it.copy(phase = rest(), answeredAt = it.answeredAt ?: (clock.elapsed() - seconds * 1000L)) }
            }
            "speech" -> { sound?.pause(); change { it.copy(phase = CallPhase.Listening) } }
            "resume" -> { sound?.resume(); change { it.copy(phase = if (pieces.isEmpty()) rest() else CallPhase.Speaking) } }
            "heard" -> {
                // Whatever was still to be said gives way to these words, also when nothing sounded.
                if (event.flag("final")) silence()
                change { it.copy(heard = event.str("text").orEmpty(), phase = if (event.flag("final")) rest() else it.phase) }
            }
            "hush" -> { silence(); change { it.copy(phase = rest()) } }
            "audio" -> header = Header(event.number("id") ?: return, event.number("rate") ?: return, event.str("text").orEmpty())
            "agent" -> { agentListens = event.flag("listens"); if (pieces.isEmpty()) change { it.copy(phase = rest()) } }
            "ended" -> finish(CallEnd.of(event.str("reason")))
        }
        sound?.waiting(current.value?.phase == CallPhase.Working)
    }

    private fun heardSound(samples: ByteArray) {
        val next = header ?: return
        header = null
        pieces[next.id] = next.text
        sound?.play(next.id, next.rate, samples)
    }

    /** What stands while nobody speaks. */
    private fun rest() = if (agentListens) CallPhase.Listening else CallPhase.Working
    private fun silence() { header = null; pieces.clear(); sound?.drop() }

    private val ears = object : CallSound.Listener {
        /** Muted it is silent, not away: a sentence that was just said still ends. */
        override fun microphone(samples: ByteArray) {
            val now = current.value ?: return
            if (now.ongoing) socket?.send((if (now.muted || now.held) ByteArray(samples.size) else samples).toByteString())
        }
        override fun started(piece: Int) = onMain { pieces[piece]?.let { text -> change { it.copy(phase = CallPhase.Speaking, saying = text) } } }
        override fun ended(piece: Int) = onMain {
            if (pieces.remove(piece) == null) return@onMain
            socket?.send("""{"type":"played","id":$piece}""")
            if (pieces.isEmpty()) change { it.copy(phase = if (it.phase == CallPhase.Speaking) rest() else it.phase) }
            sound?.waiting(current.value?.phase == CallPhase.Working)
        }
    }

    // ---- the end ---------------------------------------------------------------------------------------

    private fun finish(end: CallEnd) {
        val now = current.value?.takeIf { it.phase != CallPhase.Ended } ?: return
        ringing?.cancel(); retry?.cancel()
        forget(now.call.id)
        val line = socket
        socket = null
        line?.close(1000, null)
        header = null; pieces.clear()
        val device = sound
        sound = null
        // Closing waits for the threads of the sound; the page must not.
        if (device != null) Thread({ device.close() }, "call-close").start()
        set(now.copy(phase = CallPhase.Ended, end = end))
        platform.end(current.value!!)
    }

    private fun change(edit: (CallState) -> CallState) {
        val now = current.value?.takeIf { it.ongoing } ?: return
        val next = edit(now)
        if (next == now) return
        set(next)
        if (next.phase != now.phase || next.muted != now.muted || next.held != now.held) platform.update(next)
    }
    private fun forget(id: String) { if (id !in gone) { gone.addLast(id); if (gone.size > 20) gone.removeFirst() } }
    private fun set(state: CallState) { current.value = state }
    private fun onMain(block: suspend () -> Unit) { scope.launch { block() } }

    companion object {
        const val RING_MS = 45_000L
        /** Together a little less than the 20 seconds the server keeps the call. */
        private val RETRY_MS = longArrayOf(300, 700, 1_500, 2_500, 3_500, 4_500, 5_000)
        private const val HANG_UP = """{"type":"hangup"}"""

        fun parse(call: JsonObject): AgentCall? {
            return AgentCall(
                id = call.str("call_id") ?: return null,
                agentName = call.str("agent_name")?.takeIf { it.isNotBlank() } ?: return null,
                engine = call.str("engine"),
                reason = call.str("reason").orEmpty(),
                conversation = call.str("target_id") ?: return null,
                expiresAt = epochMillis(call.str("expires_at")),
            )
        }
        private fun JsonObject.number(name: String): Int? = (get(name) as? JsonPrimitive)?.intOrNull
        private fun JsonObject.flag(name: String): Boolean = (get(name) as? JsonPrimitive)?.booleanOrNull == true
    }
}

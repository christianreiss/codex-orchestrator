package io.uggs.orchestrator.chat.voice

import io.uggs.orchestrator.call.CallPhase
import io.uggs.orchestrator.call.CallSound
import io.uggs.orchestrator.call.CallState
import io.uggs.orchestrator.call.VoicePieces
import io.uggs.orchestrator.chat.data.ChatPrefs
import io.uggs.orchestrator.chat.data.CreateRequest
import io.uggs.orchestrator.chat.data.MessageError
import io.uggs.orchestrator.chat.data.Selection
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.bool
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.Idempotency
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString

/** What speaking needs of the chat of the current pairing. */
interface VoiceChat {
    /** Null once the conversation is there. Asked again with the same id it makes no second one. */
    suspend fun create(request: CreateRequest): AppError?
    fun open(listener: WebSocketListener): WebSocket
    /** An answer is being written in [conversation], also one that an agent's message began. */
    fun answering(conversation: String)
}

/** What the rest of the device does about speaking: who has the sound, where it comes out, and what keeps the microphone in the background. */
interface VoicePlatform {
    fun start(state: VoiceState)
    /** [state] changed in a way the notification shows. */
    fun update(state: VoiceState)
    /** Asks for the sound back after something else took it. */
    fun takeBack()
    /** May be called more than once. */
    fun end()
}

/**
 * The one microphone and loudspeaker of Iris Chat: a talk, a dictation or a reading, never two. It lives outside the pages, so
 * a talk goes on while the page of its new conversation opens. The server decides what is said when (docs/chat.md, "The
 * socket"); unlike a call the line has no way back in: when it breaks, a talk says so and offers to begin again. An agent's
 * call always goes first. [scope] must be confined to one thread (the main one).
 */
class VoiceController(
    private val scope: CoroutineScope,
    private val chat: () -> VoiceChat?,
    private val sounds: (VoiceMode) -> CallSound,
    private val platform: VoicePlatform,
    private val calls: StateFlow<CallState?>,
) {
    private val current = MutableStateFlow<VoiceState?>(null)
    val state: StateFlow<VoiceState?> = current.asStateFlow()
    private var line: Line? = null
    /** The last talk, for another try. */
    private var talk: Talk? = null

    private class Talk(val order: TalkOrder) {
        val id = order.conversation ?: Idempotency.newKey()
        var made = order.conversation != null
        var fresh = false
    }

    init { scope.launch { calls.collect { if (line != null && calling()) over(VoiceEnd.Call) } } }
    private fun calling() = calls.value.let { it != null && it.phase != CallPhase.Ended }

    // ---- What the pages ask for ------------------------------------------------------------------------

    /** Needs the microphone permission, as [dictate] does; the page asks for it first. */
    fun talk(order: TalkOrder) = onMain { begin(Talk(order)) }
    /** Once more, in the same conversation. */
    fun again() = onMain { if (current.value?.over == true) talk?.let(::begin) }

    private fun begin(talk: Talk) {
        this.talk = talk
        val order = talk.order
        start(VoiceState(VoiceMode.Talk, talk.id.takeIf { talk.made }, fresh = talk.fresh, known = order.known)) {
            if (!talk.made) {
                chat.create(CreateRequest(talk.id, order.selection, order.project, order.temporary.takeIf { it }, order.fleetAdmin.takeIf { it }, order.memoryOff.takeIf { it }))?.let { return@start VoiceEnd.NotMade(it) }
                talk.made = true
                if (line !== this) return@start null
                talk.fresh = true
                change { it.copy(conversation = talk.id, fresh = true) }
            }
            connect {
                put("conversation_id", talk.id)
                put("selection", AppJson.encodeToJsonElement(Selection.serializer(), order.selection))
                put("web_search", order.webSearch)
                sounding(order.voice)
            }
        }
    }

    /** The words go to the end of [before]; [write] gets the whole field each time, also while its last words may still change. */
    fun dictate(conversation: String?, before: String, limit: Int, write: (String) -> Unit) = onMain {
        val text = DictatedText(before, limit)
        start(VoiceState(VoiceMode.Dictate, conversation, written = before), { heard, final ->
            val next = text.heard(heard, final)
            change { it.copy(written = next) }
            write(next)
        }) { connect {} }
    }

    fun read(conversation: String, message: String, voice: ChatPrefs.Voice) = onMain {
        start(VoiceState(VoiceMode.Read, conversation, message = message)) {
            connect {
                put("conversation_id", conversation)
                put("message_id", message)
                sounding(voice)
            }
        }
    }

    private fun JsonObjectBuilder.sounding(voice: ChatPrefs.Voice) { put("voice", voice.name); put("speed", voice.speed) }

    /** The microphone of a dictation goes off; the last words still come. */
    fun finish() = onMain { line?.let(::finish) }
    private fun finish(line: Line) {
        if (line.mode != VoiceMode.Dictate || current.value?.finishing == true) return
        change { it.copy(finishing = true) }
        line.send(FINISH)
        line.deafen()
        platform.end()
        // No last word comes from a line that hangs.
        line.work = scope.launch { delay(FINISH_MS); if (this@VoiceController.line === line) over(null) }
    }

    /** Whatever runs is over, and so is the sentence that says why something ended. */
    fun stop() = onMain { over(null) }
    fun mute(on: Boolean) = onMain { change { it.copy(muted = on) } }
    /** The answer falls silent; it is still written. */
    fun interrupt() = onMain {
        val line = line?.takeIf { it.mode == VoiceMode.Talk } ?: return@onMain
        line.pieces.drop()
        line.writing = false
        line.send(HUSH)
        change { it.copy(phase = VoicePhase.Listening, saying = "") }
    }
    fun takeBack() = onMain { if (current.value?.held == true) platform.takeBack() }

    // ---- What the pages and the device report ----------------------------------------------------------

    /** A page of the chat came up, with null for the one of a new conversation. A talk that belongs to another one ends: nobody should speak into a page they do not see. */
    fun entered(conversation: String?) = onMain {
        val now = current.value?.takeIf { it.mode == VoiceMode.Talk } ?: return@onMain
        when {
            conversation == null -> if (now.conversation != null && !now.fresh) over(null)
            conversation != now.conversation -> over(null)
            else -> { talk?.fresh = false; current.value = now.copy(fresh = false) }
        }
    }
    /** The page of [conversation] is gone. A talk goes on without it, as a call would. */
    fun left(conversation: String?) = onMain { current.value?.let { if (it.mode != VoiceMode.Talk && it.conversation == conversation) over(null) } }

    /** Something else took the sound, or gave it back. A talk waits; the others have nothing to wait for. */
    fun hold(on: Boolean) = onMain {
        val line = line ?: return@onMain
        when {
            line.mode == VoiceMode.Talk -> { line.sound.hold(on); change { it.copy(held = on) } }
            on && line.mode == VoiceMode.Dictate -> finish(line)
            on -> over(null)
        }
    }

    /** The app left the screen. [kept]: a service holds the microphone; without one Android hands out silence. */
    fun background(kept: Boolean) = onMain {
        val line = line ?: return@onMain
        when (line.mode) {
            VoiceMode.Talk -> if (!kept) over(VoiceEnd.Away)
            VoiceMode.Dictate -> finish(line)
            VoiceMode.Read -> over(null)
        }
    }

    // ---- One line --------------------------------------------------------------------------------------

    /** [open] connects, and answers with the reason when it cannot. */
    private fun start(state: VoiceState, words: (String, Boolean) -> Unit = { _, _ -> }, open: suspend Line.() -> VoiceEnd?) {
        over(null)
        current.value = state
        if (calling()) return over(VoiceEnd.Call)
        val next = Line(state.mode, chat() ?: return over(VoiceEnd.SignedOut), words)
        line = next
        platform.start(state)
        next.sound.open(next)
        next.work = scope.launch { next.open()?.let { if (line === next) over(it) } }
    }

    private inner class Line(val mode: VoiceMode, val chat: VoiceChat, private val words: (String, Boolean) -> Unit) : WebSocketListener(), CallSound.Listener {
        val sound = sounds(mode)
        val pieces = VoicePieces({ sound }, ::send)
        /** An answer is being written, so silence is not the end of it. */
        var writing = false
        /** Before the socket is there what leads to it, later the wait for the last words. */
        var work: Job? = null
        private var socket: WebSocket? = null
        private var opened = false
        private var deaf = false
        /** Said while the conversation was still being made. */
        private val early = ArrayDeque<ByteString>()

        fun connect(start: JsonObjectBuilder.() -> Unit): VoiceEnd? {
            if (line !== this) return null
            val mode = when (mode) { VoiceMode.Talk -> "talk"; VoiceMode.Dictate -> "dictate"; VoiceMode.Read -> "read" }
            // What is sent before the socket stands waits in it, in order.
            socket = chat.open(this).also { socket ->
                socket.send(buildJsonObject { put("type", "start"); put("mode", mode); start() }.toString())
                early.forEach(socket::send)
                if (current.value?.finishing == true) socket.send(FINISH)
            }
            early.clear()
            return null
        }
        fun send(text: String) { socket?.send(text) }

        /** Closing waits for the threads of the sound; the page must not. */
        fun deafen() { if (!deaf) { deaf = true; Thread({ sound.close() }, "voice-close").start() } }
        fun close() {
            work?.cancel()
            socket?.let { if (opened) it.close(1000, null) else it.cancel() }
            pieces.forget()
            deafen()
        }

        private fun mine(block: () -> Unit) = onMain { if (line === this) block() }

        override fun onOpen(webSocket: WebSocket, response: Response) = mine { opened = true }
        override fun onMessage(webSocket: WebSocket, text: String) = mine { (runCatching { AppJson.parseToJsonElement(text) }.getOrNull() as? JsonObject)?.let(::message) }
        override fun onMessage(webSocket: WebSocket, bytes: ByteString) = mine { pieces.arrived(bytes.toByteArray()) }
        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(1000, null); mine { over(endOf(code, reason)) } }
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = mine { over(endOf(response?.code)) }

        private fun message(event: JsonObject) {
            when (event.str("type")) {
                "ready" -> change { if (it.phase == VoicePhase.Connecting && mode != VoiceMode.Read) it.copy(phase = VoicePhase.Listening) else it }
                "speech" -> { sound.pause(); change { it.copy(phase = VoicePhase.Listening) } }
                "resume" -> { sound.resume(); change { it.copy(phase = if (pieces.empty) rest() else VoicePhase.Speaking) } }
                "heard" -> heard(event.str("text").orEmpty(), event.bool("final") == true)
                "hush" -> {
                    pieces.drop()
                    writing = false
                    change { it.copy(phase = if (it.phase == VoicePhase.Speaking) VoicePhase.Listening else it.phase, saying = "") }
                }
                "answer" -> {
                    writing = true
                    change { it.copy(phase = VoicePhase.Thinking, trouble = null) }
                    current.value?.conversation?.let(chat::answering)
                }
                "audio" -> pieces.announced(event)
                "end" -> { writing = false; if (mode == VoiceMode.Read) over(null) else change { it.copy(phase = VoicePhase.Listening, saying = "") } }
                "finished" -> over(null)
                "error" -> {
                    writing = false
                    val error = MessageError(event.str("code").orEmpty(), event.str("message").orEmpty())
                    // A talk shows an answer that failed and goes on; the others have nothing left to wait for.
                    if (mode != VoiceMode.Talk) over(VoiceEnd.Failed(error))
                    else change { it.copy(trouble = error, phase = if (pieces.empty) VoicePhase.Listening else it.phase) }
                }
            }
        }

        private fun heard(text: String, final: Boolean) {
            if (mode != VoiceMode.Talk) { words(text, final); return }
            // Whatever was still to be said gives way to these words, also when nothing sounded.
            if (final) pieces.drop()
            change { if (final) it.copy(heard = text, saying = "", trouble = null, phase = VoicePhase.Thinking) else it.copy(heard = text, trouble = null) }
        }

        private fun rest() = if (writing) VoicePhase.Thinking else VoicePhase.Listening

        /** Muted it is silent, not away: a sentence that was just said still ends. */
        override fun microphone(samples: ByteArray) = mine {
            val now = current.value ?: return@mine
            if (now.finishing) return@mine
            val sent = (if (now.muted || now.held) ByteArray(samples.size) else samples).toByteString()
            val socket = socket
            if (socket != null) socket.send(sent) else if (early.size < EARLY) early.addLast(sent)
        }
        override fun started(piece: Int) = mine { pieces.text(piece)?.let { text -> change { it.copy(phase = VoicePhase.Speaking, saying = text) } } }
        override fun ended(piece: Int) = mine {
            if (pieces.played(piece) && pieces.empty) change { if (it.phase == VoicePhase.Speaking) it.copy(phase = rest(), saying = "") else it }
        }
    }

    private fun over(end: VoiceEnd?) {
        val now = current.value ?: return
        line?.close()
        line = null
        platform.end()
        current.value = if (end == null) null else now.copy(phase = VoicePhase.Ended, held = false, end = end)
    }

    private fun change(edit: (VoiceState) -> VoiceState) {
        val now = current.value?.takeIf { !it.over } ?: return
        val next = edit(now)
        if (next == now) return
        current.value = next
        if (next.muted != now.muted || next.held != now.held || next.conversation != now.conversation) platform.update(next)
    }
    private fun onMain(block: () -> Unit) { scope.launch { block() } }

    companion object {
        private const val FINISH = """{"type":"finish"}"""
        private const val HUSH = """{"type":"hush"}"""
        private const val FINISH_MS = 20_000L
        /** Half a minute of frames, as many as the server keeps itself. */
        private const val EARLY = 1_000

        /** Why the server closed the line: 4001, or 4003 with a code as the reason. Anything else is a line that broke. */
        internal fun endOf(code: Int, reason: String?): VoiceEnd = when {
            code == 4001 -> VoiceEnd.SignedOut
            reason == "voice_missing" -> VoiceEnd.NotSetUp
            reason == "voice_unreachable" -> VoiceEnd.Unreachable
            reason == "voice_off" -> VoiceEnd.SwitchedOff
            reason == "voice_busy" -> VoiceEnd.Busy
            code == 4003 -> VoiceEnd.Refused
            else -> VoiceEnd.Lost
        }
        /** The line did not come up, or broke. With a [status] the server answered, and the answer was no. */
        internal fun endOf(status: Int?): VoiceEnd = when (status) { 401 -> VoiceEnd.SignedOut; in 400..499 -> VoiceEnd.Refused; else -> VoiceEnd.Lost }
    }
}

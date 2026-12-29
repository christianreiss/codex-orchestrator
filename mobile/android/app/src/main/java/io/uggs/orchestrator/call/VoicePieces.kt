package io.uggs.orchestrator.call

import io.uggs.orchestrator.core.model.int
import io.uggs.orchestrator.core.model.str
import kotlinx.serialization.json.JsonObject

/**
 * What lies on the loudspeaker and was not played to its end, in a call as in Iris Chat (docs/chat.md, "The socket"):
 * `audio` announces a piece, the binary message after it is its sound, and only what was heard to its end is reported
 * back. Confined to one thread.
 */
internal class VoicePieces(private val sound: () -> CallSound?, private val send: (String) -> Unit) {
    private class Header(val id: Int, val rate: Int, val text: String)
    private var header: Header? = null
    private val texts = linkedMapOf<Int, String>()

    val empty: Boolean get() = texts.isEmpty()
    /** The words of a piece; null once it was thrown away. */
    fun text(piece: Int): String? = texts[piece]

    fun announced(event: JsonObject) { header = Header(event.int("id") ?: return, event.int("rate") ?: return, event.str("text").orEmpty()) }
    fun arrived(samples: ByteArray) {
        val next = header ?: return
        header = null
        texts[next.id] = next.text
        sound()?.play(next.id, next.rate, samples)
    }
    /** False for a piece that was thrown away meanwhile: nobody waits for it any more. */
    fun played(piece: Int): Boolean {
        texts.remove(piece) ?: return false
        send("""{"type":"played","id":$piece}""")
        return true
    }
    fun forget() { header = null; texts.clear() }
    /** Nothing of it is heard any more, also not the one that sounds right now. */
    fun drop() { forget(); sound()?.drop() }
}

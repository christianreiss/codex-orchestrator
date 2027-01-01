package io.uggs.orchestrator.chat.voice

import androidx.compose.runtime.Immutable
import io.uggs.orchestrator.chat.data.ChatPrefs
import io.uggs.orchestrator.chat.data.MessageError
import io.uggs.orchestrator.chat.data.Selection
import io.uggs.orchestrator.core.network.AppError

/** A conversation by voice, words for the field, or an answer that is read out (docs/chat.md, "Speaking"). */
enum class VoiceMode { Talk, Dictate, Read }

enum class VoicePhase {
    /** The line is not up, or the server still loads its models. What is said meanwhile is not lost. */
    Connecting,
    Listening,
    /** The words are understood and the answer has not begun to sound. */
    Thinking,
    Speaking,
    /** Over by itself, and [VoiceState.end] says why. Ended by the user it simply goes. */
    Ended,
}

/** Why it ended without the user having asked for it. */
@Immutable
sealed interface VoiceEnd {
    data object Lost : VoiceEnd
    data object SignedOut : VoiceEnd
    /** The server has not downloaded its speech models. */
    data object NotSetUp : VoiceEnd
    data object Unreachable : VoiceEnd
    data object SwitchedOff : VoiceEnd
    /** The same person speaks on too many devices. */
    data object Busy : VoiceEnd
    data object Refused : VoiceEnd
    /** An agent rings or is on the line; its call goes first. */
    data object Call : VoiceEnd
    /** The app left the screen, and Android gave the microphone to nobody. */
    data object Away : VoiceEnd
    /** The conversation of a talk could not be made. */
    data class NotMade(val error: AppError) : VoiceEnd
    data class Failed(val error: MessageError) : VoiceEnd
}

@Immutable
data class VoiceState(
    val mode: VoiceMode,
    /** The conversation it belongs to; null while a talk is still making its own, and for dictation into a new one. */
    val conversation: String? = null,
    val phase: VoicePhase = VoicePhase.Connecting,
    /** The answer that is read out. */
    val message: String? = null,
    val muted: Boolean = false,
    /** An ordinary call or another app has the sound: neither side hears anything until it is given back. */
    val held: Boolean = false,
    /** The last words understood; they may still change while somebody speaks. */
    val heard: String = "",
    /** The sentence on the loudspeaker. */
    val saying: String = "",
    /** An answer that failed; the talk goes on. */
    val trouble: MessageError? = null,
    /** The talk made [conversation], and no page shows it yet. */
    val fresh: Boolean = false,
    /** Decided cards and documents that were there before the talk: they are the conversation's business. */
    val known: Set<String> = emptySet(),
    /** Dictation: what the field holds if nobody else wrote into it. */
    val written: String = "",
    /** Dictation was told to stop and waits for the last words. */
    val finishing: Boolean = false,
    val end: VoiceEnd? = null,
) {
    val over: Boolean get() = phase == VoicePhase.Ended
}

/** What a talk begins with. */
@Immutable
data class TalkOrder(
    /** Null for a new one, which is made before the first word goes out; [project], [temporary], [fleetAdmin] and [memoryOff] are for that. */
    val conversation: String?,
    val selection: Selection,
    val webSearch: Boolean,
    val voice: ChatPrefs.Voice,
    val project: String? = null,
    val temporary: Boolean = false,
    val fleetAdmin: Boolean = false,
    val known: Set<String> = emptySet(),
    val memoryOff: Boolean = false,
)

/** The field while somebody dictates at its end: what stood there, what was heard for good, and what may still change. */
class DictatedText(private val before: String, private val limit: Int = Int.MAX_VALUE) {
    private var sure = ""

    fun heard(text: String, final: Boolean): String {
        val spoken = join(sure, text.trim())
        if (final) sure = spoken
        return join(before, spoken).take(limit)
    }

    private companion object {
        val OPEN = Regex("""[\s(\[\{„“"'/\-]$""")
        val CLOSING = Regex("""^[\s.,;:!?…)\]\}]""")
        /** With a space where writing would have one. */
        fun join(left: String, right: String) = left + (if (left.isEmpty() || right.isEmpty() || OPEN.containsMatchIn(left) || CLOSING.containsMatchIn(right)) "" else " ") + right
    }
}

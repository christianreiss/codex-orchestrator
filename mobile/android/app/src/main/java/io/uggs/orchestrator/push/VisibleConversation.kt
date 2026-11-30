package io.uggs.orchestrator.push

import androidx.compose.runtime.Composable
import androidx.lifecycle.compose.LifecycleResumeEffect
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.data.outbox.ConversationKeys
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * The conversation on screen right now (PLAN §2.6), process-wide: its replies are recorded but post without
 * sound or heads-up, its room pushes are skipped, and the server is told through `PATCH /device`
 * `visible_session_id` so it does not push them at all. The server keeps the mark for 45 s, so it is renewed
 * every [RENEW_MS] while the screen stays resumed, and cleared when it pauses or the conversation closes.
 */
object VisibleConversation {
    /** The conversation key (`<session>` or `room:<id>`); null when none is resumed on screen. */
    @Volatile var key: String? = null
        private set

    const val RENEW_MS = 30_000L
    internal const val CLEAR_DELAY_MS = 300L

    /** [target] is a session id or a room id (pushes name rooms without the prefix). */
    fun isVisible(target: String): Boolean = key.let { it != null && (it == target || it == ConversationKeys.room(target)) }

    fun show(value: String?) { key = value }

    /** The id the server knows: the session id, or the room id without its prefix. */
    fun serverId(key: String): String = key.removePrefix(ConversationKeys.ROOM_PREFIX)
}

/**
 * Reports [key] (the open conversation, null for none) as visible while the screen is resumed. The shell
 * calls it once with the conversation route's key, so phones and the two-pane layout behave alike.
 */
@Composable
fun ReportVisibleConversation(session: SessionGraph, key: String?) {
    LifecycleResumeEffect(session, key) {
        VisibleConversation.show(key)
        val job = if (key == null) null else session.scope.launch {
            while (true) {
                session.me.setVisibleConversation(VisibleConversation.serverId(key))
                delay(VisibleConversation.RENEW_MS)
            }
        }
        onPauseOrDispose {
            job?.cancel()
            if (VisibleConversation.key == key) VisibleConversation.show(null)
            // Cleared on the server only when no other conversation took over meanwhile (that one reports itself).
            if (key != null) session.scope.launch { delay(VisibleConversation.CLEAR_DELAY_MS); if (VisibleConversation.key == null) session.me.setVisibleConversation(null) }
        }
    }
}

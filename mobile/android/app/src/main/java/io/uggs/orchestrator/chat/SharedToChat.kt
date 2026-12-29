package io.uggs.orchestrator.chat

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.content.IntentCompat
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.chat.data.ChatDrafts
import io.uggs.orchestrator.feature.conversation.copyPicked

/** What another app handed over with "Share": it becomes the draft of a new conversation, and nothing is sent by itself. */
data class SharedToChat(val text: String, val files: List<Uri>) {
    /** False when not everything could be read or taken. */
    suspend fun into(context: Context, session: SessionGraph): Boolean {
        val drafts = session.chatDrafts
        if (session.chat.status.value.data == null) session.chat.refreshStatus()
        val limits = session.chat.status.value.data?.limits
        val most = limits?.textChars ?: 0
        val words = drafts.current(ChatDrafts.NEW).text.let { old -> if (old.isBlank()) text else old.trimEnd() + "\n\n" + text }
        if (text.isNotBlank()) drafts.setText(ChatDrafts.NEW, if (most > 0) words.take(most) else words)
        return (most == 0 || text.isBlank() || words.length <= most) and files.map { uri -> limits != null && copyPicked(context, uri)?.let { drafts.add(ChatDrafts.NEW, it.file, it.name, it.mime, limits) == null } == true }.all { it }
    }

    companion object {
        fun of(intent: Intent?): SharedToChat? {
            val files = when (intent?.action) {
                Intent.ACTION_SEND -> listOfNotNull(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java))
                Intent.ACTION_SEND_MULTIPLE -> IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
                else -> return null
            }
            val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)?.trim().orEmpty()
            val words = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()?.trim().orEmpty()
            // A page shared from a browser is its title and its address.
            val text = if (subject.isNotEmpty() && !words.contains(subject)) listOf(subject, words).filter { it.isNotEmpty() }.joinToString("\n") else words
            return SharedToChat(text, files.filter { it.scheme == "content" }.take(MAX_FILES)).takeIf { it.text.isNotEmpty() || it.files.isNotEmpty() }
        }
        private const val MAX_FILES = 20
    }
}

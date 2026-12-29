package io.uggs.orchestrator.chat

import android.app.NotificationManager
import android.content.Context
import androidx.core.app.NotificationCompat
import io.uggs.orchestrator.R
import io.uggs.orchestrator.navigation.DeepLinks
import io.uggs.orchestrator.push.NotificationChannels
import io.uggs.orchestrator.push.NotificationPresenter
import io.uggs.orchestrator.push.PushEvent

/** "Answer ready": one notification per conversation of Iris Chat. It goes when the conversation is opened, or with the pairing. */
object ChatNotifications {
    private const val ID = 4_301
    private const val PREFIX = "iris:"

    fun post(context: Context, event: PushEvent.Chat) {
        val words = context.getString(when (event.event) { "research" -> R.string.ichat_ready_research; "failed" -> R.string.ichat_ready_failed; "agent" -> R.string.ichat_ready_agent; else -> R.string.ichat_ready })
        val open = NotificationPresenter.openIntent(context, DeepLinks.iris(event.conversation))
        // What a conversation is about is not for everybody who sees the device.
        val public = NotificationChannels.builder(context, NotificationChannels.CHAT).setContentTitle(context.getString(R.string.ichat_channel)).setContentText(words).build()
        manager(context).notify(PREFIX + event.conversation, ID, NotificationChannels.builder(context, NotificationChannels.CHAT)
            .setContentTitle(event.title ?: context.getString(R.string.ichat_new)).setContentText(words).setContentIntent(open).setAutoCancel(true)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE).setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setPublicVersion(public).build())
    }

    fun opened(context: Context, conversation: String) = manager(context).cancel(PREFIX + conversation, ID)
    fun clear(context: Context) = manager(context).run { activeNotifications.filter { it.tag?.startsWith(PREFIX) == true }.forEach { cancel(it.tag, it.id) } }

    private fun manager(context: Context) = context.getSystemService(NotificationManager::class.java)
}

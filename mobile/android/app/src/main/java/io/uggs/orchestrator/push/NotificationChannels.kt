package io.uggs.orchestrator.push

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.media.AudioAttributes
import android.provider.Settings
import androidx.annotation.DrawableRes
import androidx.core.app.NotificationCompat
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.store.KeyValueStore
import io.uggs.orchestrator.core.store.PrefsStore

/**
 * The channels: `calls` (an agent rings; high, with the ringtone), `needs_you` (questions, blockers, approvals; high),
 * `messages` (replies and rooms; high), `chat` (an answer of Iris Chat is ready; high), `quota` (default) and `background` (the silent unread counter and
 * background sending; min). On the first 1.0 start the six 0.x channels are deleted once (Android also
 * removes their notifications), so their per-channel settings do not linger; a flag records it.
 */
object NotificationChannels {
    const val CALLS = "calls"
    const val NEEDS_YOU = "needs_you"
    const val MESSAGES = "messages"
    const val CHAT = "chat"
    const val QUOTA = "quota"
    const val BACKGROUND = "background"
    val ALL = listOf(CALLS, NEEDS_YOU, MESSAGES, CHAT, QUOTA, BACKGROUND)

    /** The 0.10.2 channel ids (`PushService.kt`), deleted once. */
    val LEGACY = listOf("approvals", "agents", "agent-replies", "unread-replies", "quota-warnings", "rooms")
    const val FLAGS = "push-channels"
    const val LEGACY_DELETED = "legacy_deleted_v1"
    /** 0.x dedupe and policy preferences (push ids and cursors only), superseded by [PushJournal]. */
    private val LEGACY_PREFERENCES = listOf("push-seen", "reply-notification-policy")

    @Volatile private var ensured = false

    /** The small icon of a channel's notifications (receiver, message, shield, gauge, app). */
    @DrawableRes fun icon(channel: String): Int = when (channel) {
        CALLS -> R.drawable.ic_notification_call
        NEEDS_YOU -> R.drawable.ic_notification_shield
        MESSAGES, CHAT -> R.drawable.ic_notification_message
        QUOTA -> R.drawable.ic_notification_gauge
        else -> R.drawable.ic_notification_app
    }

    /** Every notification starts here: its channel's icon and the app's pine. Android adapts the colour to the shade. */
    fun builder(context: Context, channel: String): NotificationCompat.Builder =
        NotificationCompat.Builder(context, channel).setSmallIcon(icon(channel)).setColor(context.getColor(R.color.brand))

    /** Creates the channels (names follow the locale; user settings are kept) and runs the one-time migration. */
    fun ensure(context: Context, flags: KeyValueStore = PrefsStore(context, FLAGS)) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        if (!flags.getBoolean(LEGACY_DELETED, false)) {
            LEGACY.forEach { runCatching { manager.deleteNotificationChannel(it) } }
            LEGACY_PREFERENCES.forEach { runCatching { context.deleteSharedPreferences(it) } }
            flags.edit { putBoolean(LEGACY_DELETED, true) }
        }
        if (ensured && manager.getNotificationChannel(BACKGROUND) != null) return
        manager.createNotificationChannel(NotificationChannel(CALLS, context.getString(R.string.call_channel), NotificationManager.IMPORTANCE_HIGH).apply {
            description = context.getString(R.string.call_channel_desc)
            setSound(Settings.System.DEFAULT_RINGTONE_URI, AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build())
            enableVibration(true)
            vibrationPattern = longArrayOf(0, 900, 700)
            setShowBadge(false)
        })
        manager.createNotificationChannel(NotificationChannel(NEEDS_YOU, context.getString(R.string.push_channel_needs_you), NotificationManager.IMPORTANCE_HIGH).apply {
            description = context.getString(R.string.push_channel_needs_you_desc)
            // A pending approval, question or blocker alone also puts a dot on the launcher icon.
            setShowBadge(true)
        })
        manager.createNotificationChannel(NotificationChannel(MESSAGES, context.getString(R.string.push_channel_messages), NotificationManager.IMPORTANCE_HIGH).apply {
            description = context.getString(R.string.push_channel_messages_desc)
            // The launcher counts conversations through the one silent counter in `background` (and needs-you items).
            setShowBadge(false)
        })
        manager.createNotificationChannel(NotificationChannel(CHAT, context.getString(R.string.ichat_channel), NotificationManager.IMPORTANCE_HIGH).apply {
            description = context.getString(R.string.ichat_channel_desc)
            setShowBadge(true)
        })
        manager.createNotificationChannel(NotificationChannel(QUOTA, context.getString(R.string.push_channel_quota), NotificationManager.IMPORTANCE_DEFAULT).apply {
            description = context.getString(R.string.push_channel_quota_desc)
            setShowBadge(false)
        })
        manager.createNotificationChannel(NotificationChannel(BACKGROUND, context.getString(R.string.push_channel_background), NotificationManager.IMPORTANCE_MIN).apply {
            description = context.getString(R.string.push_channel_background_desc)
            setShowBadge(true)
            setSound(null, null)
            enableVibration(false)
        })
        ensured = true
    }

    fun allowed(manager: NotificationManager, channel: String): Boolean =
        manager.getNotificationChannel(channel)?.importance.let { it != null && it != NotificationManager.IMPORTANCE_NONE }
}

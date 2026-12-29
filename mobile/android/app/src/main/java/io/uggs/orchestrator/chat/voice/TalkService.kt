package io.uggs.orchestrator.chat.voice

import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.MainActivity
import io.uggs.orchestrator.app.OrchestratorApp
import io.uggs.orchestrator.call.ServiceStarts
import io.uggs.orchestrator.navigation.DeepLinks
import io.uggs.orchestrator.push.NotificationChannels

/** Keeps the microphone and the line of a talk while the screen is off or another app is in front. Its notification says that the microphone is on, and ends the talk. */
class TalkService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val voice = OrchestratorApp.from(this).graph.voice
        if (intent?.action == ACTION_END) voice.stop() else starts.arrived()
        val talk = voice.state.value?.takeIf { it.mode == VoiceMode.Talk && !it.over }
        // A service that was started for the foreground has to go there once, even to leave again.
        running = foreground(notification(this, talk)) && talk != null
        if (running) return START_NOT_STICKY
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
        return START_NOT_STICKY
    }

    private fun foreground(notification: Notification): Boolean {
        val type = if (Build.VERSION.SDK_INT >= 30) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0
        return runCatching { ServiceCompat.startForeground(this, NOTIFICATION, notification, type) }.isSuccess
    }

    override fun onDestroy() { running = false; super.onDestroy() }

    companion object {
        const val NOTIFICATION = 4_203
        private const val ACTION_END = "io.uggs.orchestrator.chat.voice.END"
        private const val FLAGS = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        private val starts = ServiceStarts(TalkService::class.java)

        /** The microphone stays on when the app leaves the screen. */
        @Volatile var running = false
            private set

        fun start(context: Context) = starts.start(context)
        fun stop(context: Context) = starts.stop(context)

        /** Silent beside a call, whose channel it uses: both are a voice on the line. What the talk is about is not said, the shade is for everybody who sees the device. */
        fun notification(context: Context, talk: VoiceState?): Notification {
            val link = talk?.conversation?.let { Uri.parse(DeepLinks.iris(it)) }
            val open = Intent(Intent.ACTION_VIEW, link, context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            val end = Intent(context, TalkService::class.java).setAction(ACTION_END)
            return NotificationChannels.builder(context, NotificationChannels.CALLS)
                .setContentTitle(context.getString(R.string.ichat_v_notification))
                .setContentText(context.getString(when { talk?.held == true -> R.string.call_held; talk?.muted == true -> R.string.call_muted; else -> R.string.ichat_v_notification_on }))
                .setContentIntent(PendingIntent.getActivity(context, 4, open, FLAGS))
                .addAction(0, context.getString(R.string.ichat_v_end), PendingIntent.getService(context, 5, end, FLAGS))
                .setOngoing(true).setSilent(true).setShowWhen(false).setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
                .build()
        }
    }
}

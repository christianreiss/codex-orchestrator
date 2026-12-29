package io.uggs.orchestrator.call

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import io.uggs.orchestrator.R
import io.uggs.orchestrator.push.NotificationChannels

/** The notification of a call: it rings and fills the locked screen, and later holds the call in the shade. */
object CallNotifications {
    /** Two of them: the ringtone repeats until its notification goes, so the one that rang cannot become the one that holds the call. */
    const val RINGING = 4_201
    const val ONGOING = 4_202
    val ALL = listOf(RINGING, ONGOING)

    /** [locked]: what the call is about is not for everybody who sees the device. */
    fun ringing(context: Context, call: AgentCall): Notification {
        val answer = page(context, call, CallActivity.ACTION_ANSWER)
        val decline = PendingIntent.getService(context, 2, Intent(context, CallService::class.java).setAction(CallService.ACTION_DECLINE).putExtra(CallService.EXTRA_CALL, call.id), FLAGS)
        val open = page(context, call, CallActivity.ACTION_SHOW)
        val public = base(context, call, NotificationChannels.CALLS).setContentText(context.getString(R.string.call_rings)).build()
        return base(context, call, NotificationChannels.CALLS)
            .setContentText(call.reason.ifBlank { context.getString(R.string.call_rings) })
            .setStyle(NotificationCompat.CallStyle.forIncomingCall(person(call), decline, answer))
            .setPriority(NotificationCompat.PRIORITY_MAX).setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setPublicVersion(public)
            .setContentIntent(open).setFullScreenIntent(open, true)
            // Should the app be killed, nothing else would end the ringtone.
            .setTimeoutAfter(CallController.RING_MS)
            .build().apply { flags = flags or Notification.FLAG_INSISTENT }
    }

    fun ongoing(context: Context, state: CallState, startedAtWall: Long?): Notification {
        val hangUp = PendingIntent.getService(context, 3, Intent(context, CallService::class.java).setAction(CallService.ACTION_HANG_UP), FLAGS)
        return base(context, state.call, NotificationChannels.CALLS)
            .setContentText(context.getString(when { state.held -> R.string.call_held; state.muted -> R.string.call_muted; else -> phaseText(state.phase) }))
            .setStyle(NotificationCompat.CallStyle.forOngoingCall(person(state.call), hangUp))
            .setContentIntent(page(context, state.call, CallActivity.ACTION_SHOW)).setSilent(true)
            .apply { if (startedAtWall != null) setWhen(startedAtWall).setShowWhen(true).setUsesChronometer(true) }
            .build()
    }

    /** For a service that was started for a call that is already over: it has to show something once. */
    fun over(context: Context): Notification = NotificationChannels.builder(context, NotificationChannels.BACKGROUND).setContentTitle(context.getString(R.string.call_ended)).build()

    private fun base(context: Context, call: AgentCall, channel: String) = NotificationChannels.builder(context, channel)
        .setContentTitle(context.getString(R.string.call_title, call.agentName)).setCategory(NotificationCompat.CATEGORY_CALL).setOngoing(true).setAutoCancel(false)

    private fun person(call: AgentCall) = Person.Builder().setName(call.agentName).setImportant(true).build()

    private fun page(context: Context, call: AgentCall, action: String) =
        PendingIntent.getActivity(context, if (action == CallActivity.ACTION_ANSWER) 1 else 0, CallActivity.intent(context, action).putExtra("call", call.id), FLAGS)

    private const val FLAGS = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE

    /** Whether a call may fill the locked screen. Android 14 lets the user take that away. */
    fun fullScreenAllowed(context: Context): Boolean =
        Build.VERSION.SDK_INT < 34 || context.getSystemService(NotificationManager::class.java).canUseFullScreenIntent()

    fun phaseText(phase: CallPhase): Int = when (phase) {
        CallPhase.Ringing -> R.string.call_rings
        CallPhase.Connecting -> R.string.call_connecting
        CallPhase.Listening -> R.string.call_listening
        CallPhase.Speaking -> R.string.call_speaking
        CallPhase.Working -> R.string.call_working
        CallPhase.Reconnecting -> R.string.call_reconnecting
        CallPhase.Ended -> R.string.call_ended
    }
}

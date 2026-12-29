package io.uggs.orchestrator.call

import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.ServiceCompat
import io.uggs.orchestrator.app.OrchestratorApp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel

/** Keeps the app alive while a call rings or runs, and holds the microphone while somebody talks. */
class CallService : Service() {
    private val calls get() = OrchestratorApp.from(this).graph.calls

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_DECLINE -> calls.decline()
            ACTION_HANG_UP -> calls.hangUp()
        }
        val state = calls.state.value
        if (state == null || state.phase == CallPhase.Ended) {
            // A service that was started for the foreground has to go there once, even to leave again.
            if (state != null) show(state)
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
            stopSelf()
        } else show(state)
        return START_NOT_STICKY
    }

    private fun show(state: CallState) {
        val ringing = state.phase == CallPhase.Ringing
        val notification = if (ringing) CallNotifications.ringing(this, state.call) else CallNotifications.ongoing(this, state, AndroidCallPlatform.startedAtWall)
        val type = when {
            Build.VERSION.SDK_INT < 29 -> 0
            ringing || state.phase == CallPhase.Ended || Build.VERSION.SDK_INT < 30 -> ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL
            else -> ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        }
        runCatching { ServiceCompat.startForeground(this, CallNotifications.ID, notification, type) }
            .onFailure { getSystemService(NotificationManager::class.java).notify(CallNotifications.ID, notification) }
    }

    companion object {
        const val ACTION_DECLINE = "io.uggs.orchestrator.call.DECLINE"
        const val ACTION_HANG_UP = "io.uggs.orchestrator.call.HANG_UP"
    }
}

/** [CallPlatform] of the running app: the service with its notification, and the route of the sound. */
class AndroidCallPlatform(private val context: Context, private val calls: () -> CallController) : CallPlatform {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val manager = context.getSystemService(NotificationManager::class.java)
    private var route: CallRoute? = null

    override fun ring(state: CallState) {
        startedAtWall = null
        route = TelecomRoute(context, scope, state.call.agentName, RouteEvents(
            // From a headset or a car: the page asks for what is still missing, such as an unlocked device.
            answer = { if (calls().state.value?.phase == CallPhase.Ringing) open() },
            hangUp = { calls().hangUp() },
            hold = { calls().hold(it) },
            routed = { calls().routed(it) },
        )).also { it.ring() }
        serve(state)
    }

    override fun talk(state: CallState) {
        startedAtWall = System.currentTimeMillis()
        route?.talk()
        serve(state)
    }

    override fun update(state: CallState) {
        manager.notify(CallNotifications.ID, CallNotifications.ongoing(context, state, startedAtWall))
    }

    override fun speaker(on: Boolean) { route?.speaker(on) }

    override fun end(state: CallState) {
        route?.end(state.end)
        route = null
        context.stopService(Intent(context, CallService::class.java))
        manager.cancel(CallNotifications.ID)
    }

    override fun open() { context.startActivity(CallActivity.intent(context, CallActivity.ACTION_ANSWER)) }

    private fun serve(state: CallState) {
        // Refused when Google delivered the push late and the app may not start a service any more: the
        // notification rings without it.
        runCatching { context.startForegroundService(Intent(context, CallService::class.java)) }.onFailure {
            manager.notify(CallNotifications.ID, if (state.phase == CallPhase.Ringing) CallNotifications.ringing(context, state.call) else CallNotifications.ongoing(context, state, startedAtWall))
        }
    }

    fun close() { scope.cancel() }

    companion object {
        /** When the running call was answered, for the clock in the notification. */
        @Volatile var startedAtWall: Long? = null
            private set
    }
}

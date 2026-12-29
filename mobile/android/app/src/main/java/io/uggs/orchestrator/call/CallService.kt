package io.uggs.orchestrator.call

import android.Manifest
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import io.uggs.orchestrator.app.OrchestratorApp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import java.util.concurrent.atomic.AtomicInteger

/** Keeps the app alive while a call rings or runs, and holds the microphone while somebody talks. */
class CallService : Service() {
    private val calls get() = OrchestratorApp.from(this).graph.calls

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_DECLINE -> intent.getStringExtra(EXTRA_CALL)?.let(calls::decline)
            ACTION_HANG_UP -> calls.hangUp()
            else -> started()
        }
        val state = calls.state.value
        if (state != null && state.phase != CallPhase.Ended) { show(state); return START_NOT_STICKY }
        // A service that was started for the foreground has to go there once, even to leave again.
        foreground(CallNotifications.ONGOING, CallNotifications.over(this), false)
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        getSystemService(NotificationManager::class.java).let { manager -> CallNotifications.ALL.forEach(manager::cancel) }
        stopSelf()
        return START_NOT_STICKY
    }

    private fun show(state: CallState) {
        if (state.phase == CallPhase.Ringing) return foreground(CallNotifications.RINGING, CallNotifications.ringing(this, state.call), false)
        foreground(CallNotifications.ONGOING, CallNotifications.ongoing(this, state, AndroidCallPlatform.startedAtWall), true)
        getSystemService(NotificationManager::class.java).cancel(CallNotifications.RINGING)
    }

    private fun foreground(id: Int, notification: Notification, talks: Boolean) {
        val type = when {
            Build.VERSION.SDK_INT < 29 -> 0
            !talks || Build.VERSION.SDK_INT < 30 -> ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL
            else -> ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        }
        runCatching { ServiceCompat.startForeground(this, id, notification, type) }
            .onFailure { getSystemService(NotificationManager::class.java).notify(id, notification) }
    }

    companion object {
        const val ACTION_DECLINE = "io.uggs.orchestrator.call.DECLINE"
        const val ACTION_HANG_UP = "io.uggs.orchestrator.call.HANG_UP"
        const val EXTRA_CALL = "call"

        /** Starts that have not reached [onStartCommand]. Android ends an app that stops its service before. */
        private val underway = AtomicInteger()
        fun start(context: Context) {
            underway.incrementAndGet()
            try { context.startForegroundService(Intent(context, CallService::class.java)) } catch (e: RuntimeException) { underway.decrementAndGet(); throw e }
        }
        private fun started() { underway.updateAndGet { maxOf(0, it - 1) } }
        /** One that is on its way finds the call over and leaves by itself. */
        fun stop(context: Context) { if (underway.get() == 0) context.stopService(Intent(context, CallService::class.java)) }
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
            answer = ::answerFromOutside,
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
        manager.notify(CallNotifications.ONGOING, CallNotifications.ongoing(context, state, startedAtWall))
    }

    override fun speaker(on: Boolean) { route?.speaker(on) }
    override fun takeBack() { route?.takeBack() }

    /**
     * A headset or a car answers only what the page could answer too: in front, unlocked, with the microphone allowed.
     * Otherwise the page comes to the front, where Android lets it, and rings on.
     */
    private fun answerFromOutside(): Boolean {
        val ready = CallActivity.inFront && !context.getSystemService(KeyguardManager::class.java).isKeyguardLocked &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (ready) calls().answer() else runCatching { open() }
        return ready
    }

    override fun end(state: CallState) {
        route?.end(state.end)
        route = null
        CallService.stop(context)
        CallNotifications.ALL.forEach(manager::cancel)
    }

    override fun open() { context.startActivity(CallActivity.intent(context, CallActivity.ACTION_ANSWER)) }

    private fun serve(state: CallState) {
        // Refused when Google delivered the push late and the app may not start a service any more: the
        // notification rings without it.
        runCatching { CallService.start(context) }.onFailure {
            if (state.phase == CallPhase.Ringing) manager.notify(CallNotifications.RINGING, CallNotifications.ringing(context, state.call))
            else { manager.cancel(CallNotifications.RINGING); update(state) }
        }
    }

    fun close() { scope.cancel() }

    companion object {
        /** When the running call was answered, for the clock in the notification. */
        @Volatile var startedAtWall: Long? = null
            private set
    }
}

package io.uggs.orchestrator.call

import android.app.Service
import android.content.Context
import android.content.Intent
import java.util.concurrent.atomic.AtomicInteger

/** Starts and stops one foreground service. Android ends an app that stops its service before it went to the foreground, so a start that is still on its way is left to find out for itself that there is nothing to do. */
internal class ServiceStarts(private val service: Class<out Service>) {
    /** Starts that have not reached `onStartCommand`. */
    private val underway = AtomicInteger()

    fun start(context: Context) {
        underway.incrementAndGet()
        try { context.startForegroundService(Intent(context, service)) } catch (e: RuntimeException) { underway.decrementAndGet(); throw e }
    }
    fun arrived() { underway.updateAndGet { maxOf(0, it - 1) } }
    fun stop(context: Context) { if (underway.get() == 0) context.stopService(Intent(context, service)) }
}

package io.uggs.orchestrator.app

import android.app.Application
import android.content.Context
import androidx.annotation.VisibleForTesting
import androidx.lifecycle.ProcessLifecycleOwner

/**
 * The Application (PLAN §2.1): builds the [AppGraph] once, restores the stored pairing and binds the
 * process lifecycle to the session ([SessionLifecycle]). Everything else reaches the graph through [graph].
 */
class OrchestratorApp : Application() {
    @Volatile private var current: AppGraph? = null
    private var lifecycle: SessionLifecycle? = null

    /** The process graph. */
    val graph: AppGraph get() = current ?: synchronized(this) { current ?: build { AppGraph(it, outboxScheduler = WorkOutboxScheduler(it)) } }

    override fun onCreate() {
        super.onCreate()
        // The 1.0 channels, and the one-time removal of the 0.x ones (AN5).
        runCatching { io.uggs.orchestrator.push.NotificationChannels.ensure(this) }
        graph
    }

    private fun build(factory: (Context) -> AppGraph): AppGraph {
        val created = factory(this)
        current = created
        created.restore()
        lifecycle = SessionLifecycle(this, created).also { binder ->
            ProcessLifecycleOwner.get().lifecycle.addObserver(binder)
        }
        return created
    }

    /**
     * Instrumentation tests: drop the graph and build a new one (after swapping `AppGraph.networkFactory`
     * for the test server's TLS stack). Must run on the main thread, before the activity is launched.
     */
    @VisibleForTesting
    fun replaceGraph(factory: (Context) -> AppGraph = { AppGraph(it, outboxScheduler = WorkOutboxScheduler(it)) }): AppGraph = synchronized(this) {
        lifecycle?.let { ProcessLifecycleOwner.get().lifecycle.removeObserver(it); it.close() }
        current?.close()
        current = null
        build(factory)
    }

    companion object {
        fun from(context: Context): OrchestratorApp = context.applicationContext as OrchestratorApp
    }
}

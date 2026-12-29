package io.uggs.orchestrator.app

import android.content.Context
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import io.uggs.orchestrator.push.NotificationPresenter
import io.uggs.orchestrator.push.NotificationSync
import io.uggs.orchestrator.push.PushRegistration
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.merge
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.launch

/**
 * Maps the process lifecycle to the session (hand-over): while any activity is started the
 * current session runs in the foreground (live link, sync); in the background the link stops and pushes
 * take over. A session opened while the app is in front (a new pairing) is foregrounded at once.
 * A confirmed revoke ends the pairing locally ([AppGraph.revoked]). Each session registers for pushes.
 */
class SessionLifecycle(private val context: Context, private val graph: AppGraph) : DefaultLifecycleObserver {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val started = MutableStateFlow(false)

    init {
        scope.launch {
            combine(graph.session, started) { session, inFront -> session to inFront }.distinctUntilChanged().collect { (session, inFront) ->
                if (session == null) return@collect
                if (inFront) { session.foreground(); graph.calls.look() } else session.background()
            }
        }
        scope.launch {
            @OptIn(ExperimentalCoroutinesApi::class)
            graph.session.collectLatest { session ->
                // Signed out or revoked: every notification of the pairing goes (AN5).
                if (session == null) { graph.calls.hangUp(); NotificationPresenter.reconcile(context); return@collectLatest }
                NotificationSync.start(context, graph, session)
                launch {
                    // The pairing's Firebase project first; a changed configuration on `/me` re-registers.
                    merge(flowOf(session.connection.firebase), session.me.me.mapNotNull { it.data }.map { it.firebase })
                        .filterNotNull().distinctUntilChanged().collect { config -> PushRegistration.register(context, session, config) }
                }
                session.revoked.first { it }
                graph.revoked()
            }
        }
    }

    override fun onStart(owner: LifecycleOwner) { started.value = true }
    override fun onStop(owner: LifecycleOwner) { started.value = false }

    fun close() { scope.cancel() }
}

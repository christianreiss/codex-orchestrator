package io.uggs.orchestrator.core.sync

import io.uggs.orchestrator.core.live.LiveEvent
import io.uggs.orchestrator.core.live.LiveScopes
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.supervisorScope

/** Why a scope is refreshed by the coordinator. */
enum class SyncReason {
    /** A `changed` frame named the scope. */
    Live,
    /** `hello` with `resync`, or the link returned after a long gap: everything is reloaded. */
    Resync,
    /** A foreground backstop timer (Quotas, Hosts). */
    Backstop,
}

/** One refresh request for a scope; [sessions] / [rooms] / [chats] are the live hints (null: anything may have changed). */
data class SyncTrigger(val reason: SyncReason, val sessions: Set<String>? = null, val rooms: Set<String>? = null, val chats: Set<String>? = null)

/** A repository refresh bound to a scope. It must not throw for expected failures (repositories keep their own error state). */
fun interface ScopeHandler { suspend fun refresh(trigger: SyncTrigger) }

/** The last outcome per scope, for diagnostics and the "as of" banner. */
data class ScopeStatus(val lastRunAt: Long? = null, val failures: Int = 0)

/**
 * Maps live events to repository refreshes (SyncCoordinator):
 * - each `changed` scope refreshes that scope's handlers, passing the S1 hints along;
 * - `hello` with `resync`, or a reconnect after more than [resyncAfterMs] down, refreshes every scope
 *   (`me` first, so capability changes apply before the other reads);
 * - foreground backstops: [backstops] (scope → period) run only while [setVisible] says the screen is shown.
 *
 * Handlers of one trigger run concurrently in a `supervisorScope`: one failing scope never cancels another.
 * There is no background polling.
 */
class SyncCoordinator(
    private val scope: CoroutineScope,
    private val handlers: Map<String, List<ScopeHandler>>,
    private val clock: () -> Long,
    private val backstops: Map<String, Long> = DEFAULT_BACKSTOPS,
    private val resyncAfterMs: Long = RESYNC_AFTER_MS,
) {
    private val statuses = MutableStateFlow<Map<String, ScopeStatus>>(emptyMap())
    val status: StateFlow<Map<String, ScopeStatus>> = statuses.asStateFlow()
    private val visible = mutableMapOf<String, Job>()
    /** The screens that show a scope right now. */
    private val watching = mutableMapOf<String, MutableSet<Any>>()
    private var collector: Job? = null

    /** Starts consuming [events] (the live connection's). Idempotent. */
    @Synchronized fun attach(events: Flow<LiveEvent>) {
        if (collector?.isActive == true) return
        collector = scope.launch { events.collect(::onEvent) }
    }

    @Synchronized fun close() {
        collector?.cancel(); collector = null
        visible.values.forEach { it.cancel() }; visible.clear(); watching.clear()
    }

    fun onEvent(event: LiveEvent) {
        when (event) {
            is LiveEvent.Connected ->
                if (event.resync || (event.downForMs ?: Long.MAX_VALUE) > resyncAfterMs) launchRefreshAll()
            is LiveEvent.Invalidated -> {
                val i = event.invalidation
                launchRefresh(listOf(i.scope), SyncTrigger(SyncReason.Live, i.sessions, i.rooms, i.chats))
            }
            is LiveEvent.RoomActivity -> Unit // RoomsRepository consumes these directly.
        }
    }

    /** Reloads every scope now: `me` first, then the rest in parallel. Also the pull-to-refresh path. */
    suspend fun refreshAll(reason: SyncReason = SyncReason.Resync) {
        run(listOf(LiveScopes.ME), SyncTrigger(reason))
        run(handlers.keys.filter { it != LiveScopes.ME }, SyncTrigger(reason))
    }

    /**
     * A screen showing [scope] became visible or hidden; its backstop timer runs only while visible. [by] names the screen:
     * Overview shows what Accounts and Hosts own, and on a tab switch the new screen starts before the old one stops.
     */
    @Synchronized fun setVisible(scope: String, shown: Boolean, by: Any = scope) {
        val period = backstops[scope] ?: return
        val watchers = watching.getOrPut(scope) { mutableSetOf() }
        if (shown) watchers += by else watchers -= by
        if (watchers.isEmpty()) { visible.remove(scope)?.cancel(); return }
        if (visible[scope]?.isActive == true) return
        visible[scope] = this.scope.launch {
            while (isActive) {
                delay(period)
                run(listOf(scope), SyncTrigger(SyncReason.Backstop))
            }
        }
    }

    private fun launchRefreshAll() { scope.launch { refreshAll() } }
    private fun launchRefresh(scopes: List<String>, trigger: SyncTrigger) { scope.launch { run(scopes, trigger) } }

    private suspend fun run(scopes: List<String>, trigger: SyncTrigger) = supervisorScope {
        for (name in scopes) for (handler in handlers[name].orEmpty()) launch {
            val ok = try { handler.refresh(trigger); true } catch (e: CancellationException) { throw e } catch (_: Exception) { false }
            statuses.update { all ->
                val previous = all[name] ?: ScopeStatus()
                all + (name to ScopeStatus(clock(), if (ok) 0 else previous.failures + 1))
            }
        }
    }

    companion object {
        const val RESYNC_AFTER_MS = 60_000L
        /** Quotas every 5 min while visible; Hosts every 60 s, because `expires_at` lapses without an event. */
        val DEFAULT_BACKSTOPS = mapOf(LiveScopes.QUOTAS to 5 * 60_000L, LiveScopes.HOSTS to 60_000L)
    }
}

package io.uggs.orchestrator.data

import io.uggs.orchestrator.core.network.AppError
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** What a repository is doing right now. */
sealed interface LoadStatus {
    data object Idle : LoadStatus
    /** First load, nothing to show yet. */
    data object Loading : LoadStatus
    /** Reloading while [Resource.data] stays visible. */
    data object Refreshing : LoadStatus
    data class Failed(val error: AppError) : LoadStatus
}

/**
 * The state of one repository (PLAN §2.3). Data stays visible when a refresh fails: the UI then
 * says "as of [loadedAt]" next to the error.
 */
data class Resource<out T>(val data: T? = null, val loadedAt: Long? = null, val status: LoadStatus = LoadStatus.Idle) {
    val error: AppError? get() = (status as? LoadStatus.Failed)?.error
    val isLoading: Boolean get() = status == LoadStatus.Loading || status == LoadStatus.Refreshing
}

/** Why a refresh runs; repositories may use it to choose a cheaper read. */
enum class RefreshReason { Start, Live, Resync, Pull, Action, Backstop, Open }

/**
 * Coalesces refreshes: at most one load in flight plus one pending. Callers that arrive while a load
 * runs all await the single follow-up load, so a burst of live invalidations costs two requests.
 * [load] returns the new data or an error; the previous data is kept on failure.
 */
class RefreshingResource<T>(private val clock: () -> Long, private val load: suspend (RefreshReason) -> Result<T>) {
    private val state = MutableStateFlow(Resource<T>())
    val flow: StateFlow<Resource<T>> = state.asStateFlow()
    private val lock = Mutex()
    private var running: CompletableDeferred<Unit>? = null
    private var pending: CompletableDeferred<Unit>? = null
    private var pendingReason: RefreshReason = RefreshReason.Live

    suspend fun refresh(reason: RefreshReason) {
        val wait: CompletableDeferred<Unit>
        val runNow: Boolean
        lock.withLock {
            if (running == null) {
                wait = CompletableDeferred(); running = wait; runNow = true
            } else {
                wait = pending ?: CompletableDeferred<Unit>().also { pending = it }
                pendingReason = reason; runNow = false
            }
        }
        if (runNow) drive(reason, wait)
        wait.await()
    }

    private suspend fun drive(first: RefreshReason, firstDone: CompletableDeferred<Unit>) {
        var reason = first
        var done = firstDone
        try {
            while (true) {
                try { loadOnce(reason) } finally { done.complete(Unit) }
                val next = lock.withLock {
                    val queued = pending
                    pending = null
                    running = queued
                    queued?.let { it to pendingReason }
                } ?: return
                done = next.first; reason = next.second
            }
        } catch (e: CancellationException) {
            // The caller driving the loop went away: release everyone waiting; the next refresh starts afresh.
            withContext(NonCancellable) { lock.withLock { pending?.complete(Unit); pending = null; running = null } }
            throw e
        }
    }

    private suspend fun loadOnce(reason: RefreshReason) {
        state.update { it.copy(status = if (it.data == null) LoadStatus.Loading else LoadStatus.Refreshing) }
        val result = try { load(reason) } catch (e: CancellationException) {
            state.update { it.copy(status = LoadStatus.Idle) }; throw e
        } catch (e: Exception) { Result.failure(e) }
        result.fold(
            onSuccess = { data -> state.value = Resource(data, clock(), LoadStatus.Idle) },
            onFailure = { e -> state.update { it.copy(status = LoadStatus.Failed(e.toAppError())) } },
        )
    }

    /** Local updates (an optimistic change, a decided approval) without a network round trip. */
    fun set(data: T?) { state.update { it.copy(data = data) } }
    fun update(transform: (T) -> T) { state.update { current -> current.data?.let { current.copy(data = transform(it)) } ?: current } }
    /** Sign-out, permission loss: forget everything. */
    fun reset() { state.value = Resource() }
}

fun Throwable.toAppError(): AppError = (this as? io.uggs.orchestrator.core.network.AppException)?.error ?: AppError.Local(this)

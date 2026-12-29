package io.uggs.orchestrator.core.live

import io.uggs.orchestrator.core.time.Clock
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.merge
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import kotlin.random.Random

/** The live link as the app shows it. */
sealed interface LinkState {
    /** Not running: the app is in the background, or there is no pairing. */
    data object Idle : LinkState
    /** The first attempt since start. */
    data object Connecting : LinkState
    /** Connected since [since] (wall-clock ms). */
    data class Live(val since: Long) : LinkState
    /** Waiting for attempt [attempt] at [nextAt] (wall-clock ms). */
    data class Reconnecting(val attempt: Int, val nextAt: Long) : LinkState
    /** No validated network: waiting for connectivity to return. */
    data object Offline : LinkState
    /** The device was revoked or expired (confirmed by a second `/me`). Terminal. */
    data object Revoked : LinkState
    /** `/me.companion_api` < 2: the server must be updated first. */
    data object ServerTooOld : LinkState
    /** The administrator switched the API off (503 `api_disabled`); retried with backoff. */
    data object ServiceDisabled : LinkState
}

/** One `changed` scope, with the S1 hints when the frame had them. */
data class Invalidation(val scope: String, val sessions: Set<String>?, val rooms: Set<String>?, val cursor: LiveCursor?, val chats: Set<String>? = null)

sealed interface LiveEvent {
    /** The link is up (the `hello` frame). [downForMs]: how long it was down; null on the first connect. */
    data class Connected(val resync: Boolean, val downForMs: Long?) : LiveEvent
    data class Invalidated(val invalidation: Invalidation) : LiveEvent
    /** A `room_activity` frame received at [receivedAt] (monotonic ms) for the TTL bookkeeping. */
    data class RoomActivity(val frame: LiveFrame.RoomActivity, val receivedAt: Long) : LiveEvent
}

/** What a 401 / close 4001 turned out to be after `/me` was asked again (revoke rule). */
enum class AuthVerdict { Valid, Unverified, Revoked }

data class LiveTiming(
    /** The server pings every 15 s; after this long without a valid frame the socket is replaced. */
    val silenceMs: Long = 40_000,
    /** How long to wait for `hello` after opening. */
    val helloTimeoutMs: Long = 20_000,
)

/**
 * The process-scoped live socket to `/companion/v1/ws`. It runs between [start] and [stop] (the app
 * calls them from `ProcessLifecycleOwner`), reconnects with 1–30 s jittered backoff, waits for a
 * validated network while offline, and replaces a socket that stays silent for 40 s.
 *
 * A 401 or close code 4001 does not end the session by itself: [verify] asks `/me` again, and only a
 * confirmed revoke makes the state [LinkState.Revoked]. A non-null [hold] (e.g. [LinkState.ServerTooOld])
 * closes the socket and is shown until it clears.
 */
class LiveConnection(
    /** Opens the socket (`ApiClient.webSocket`); null when there is no pairing. */
    private val open: (WebSocketListener) -> WebSocket?,
    private val scope: CoroutineScope,
    private val network: StateFlow<Boolean>,
    private val verify: suspend () -> AuthVerdict,
    private val clock: Clock = Clock.System,
    private val hold: StateFlow<LinkState?> = MutableStateFlow(null),
    private val timing: LiveTiming = LiveTiming(),
    private val random: Random = Random.Default,
) {
    private val linkState = MutableStateFlow<LinkState>(LinkState.Idle)
    val state: StateFlow<LinkState> = linkState.asStateFlow()
    private val liveEvents = MutableSharedFlow<LiveEvent>(extraBufferCapacity = 256)
    val events: SharedFlow<LiveEvent> = liveEvents.asSharedFlow()
    private val poke = Channel<Unit>(Channel.CONFLATED)
    private var job: Job? = null

    @Synchronized fun start() {
        if (job?.isActive == true) return
        job = scope.launch { try { run() } finally { if (linkState.value !is LinkState.Revoked) linkState.value = LinkState.Idle } }
    }

    @Synchronized fun stop() {
        job?.cancel(); job = null
        linkState.value = LinkState.Idle
    }

    /** Connectivity returned or the operator asked to retry: the next attempt runs now. */
    fun reconnectNow() { poke.trySend(Unit) }

    private sealed interface End {
        data class Lost(val wasLive: Boolean) : End
        data object Unauthorized : End
        data object Disabled : End
        data object Unpaired : End
    }

    private sealed interface Signal {
        data class Text(val text: String) : Signal
        data class Closed(val code: Int) : Signal
        data class Failed(val status: Int?) : Signal
        data object Interrupted : Signal
    }

    private suspend fun run() {
        var attempt = 0
        var lostAt: Long? = null
        while (true) {
            hold.value?.let { held -> linkState.value = held; hold.first { it == null }; attempt = 0; continue }
            if (!network.value) { linkState.value = LinkState.Offline; network.first { it }; attempt = 0; continue }
            if (lostAt == null && attempt == 0) linkState.value = LinkState.Connecting
            while (poke.tryReceive().isSuccess) Unit
            val end = session(lostAt)
            when (end) {
                End.Unpaired -> return
                is End.Lost -> if (end.wasLive) { lostAt = clock.elapsed(); attempt = 0 }
                End.Unauthorized -> if (verify() == AuthVerdict.Revoked) { linkState.value = LinkState.Revoked; return }
                End.Disabled -> Unit
            }
            val wait = reconnectDelay(attempt, random)
            attempt++
            linkState.value = if (end == End.Disabled) LinkState.ServiceDisabled else LinkState.Reconnecting(attempt, clock.now() + wait)
            val woke = withTimeoutOrNull(wait) {
                merge(poke.receiveAsFlow().map { true }, network.filter { !it }.map { false }, hold.filter { it != null }.map { false }).first()
            }
            if (woke == true) attempt = 0
        }
    }

    private suspend fun session(lostAt: Long?): End = coroutineScope {
        val signals = Channel<Signal>(Channel.UNLIMITED)
        val listener = object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) { signals.trySend(Signal.Text(text)) }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(code, null); signals.trySend(Signal.Closed(code)) }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) { signals.trySend(Signal.Closed(code)) }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) { signals.trySend(Signal.Failed(response?.code)) }
        }
        val socket = open(listener) ?: return@coroutineScope End.Unpaired
        val watcher = launch {
            combine(network, hold) { up, held -> up && held == null }.first { !it }
            signals.trySend(Signal.Interrupted)
        }
        var live = false
        var lastValid = clock.elapsed()
        var end: End? = null
        try {
            while (end == null) {
                val budget = (if (live) timing.silenceMs else timing.helloTimeoutMs) - (clock.elapsed() - lastValid)
                val signal = if (budget > 0) withTimeoutOrNull(budget) { signals.receive() } else null
                end = when (signal) {
                    null -> End.Lost(live)
                    is Signal.Text -> {
                        parseLiveFrame(signal.text)?.let { frame ->
                            lastValid = clock.elapsed()
                            if (frame is LiveFrame.Hello && !live) {
                                live = true
                                linkState.value = LinkState.Live(clock.now())
                                liveEvents.emit(LiveEvent.Connected(frame.resync, lostAt?.let { clock.elapsed() - it }))
                            } else if (live) deliver(frame)
                        }
                        null
                    }
                    is Signal.Closed -> if (signal.code == CLOSE_UNAUTHORIZED) End.Unauthorized else End.Lost(live)
                    is Signal.Failed -> when (signal.status) {
                        401 -> End.Unauthorized
                        503 -> End.Disabled
                        else -> End.Lost(live)
                    }
                    Signal.Interrupted -> End.Lost(live)
                }
            }
            end
        } finally {
            watcher.cancel()
            socket.cancel()
        }
    }

    private suspend fun deliver(frame: LiveFrame) {
        when (frame) {
            is LiveFrame.Changed -> frame.scopes.forEach { scope ->
                liveEvents.emit(LiveEvent.Invalidated(Invalidation(scope,
                    frame.sessions.takeIf { scope == LiveScopes.AGENTS }, frame.rooms.takeIf { scope == LiveScopes.ROOMS }, frame.cursor, frame.chats.takeIf { scope == LiveScopes.CHAT })))
            }
            is LiveFrame.RoomActivity -> liveEvents.emit(LiveEvent.RoomActivity(frame, clock.elapsed()))
            is LiveFrame.Hello, LiveFrame.Ping -> Unit
        }
    }

    companion object {
        /** The server closes with 4001 when the device was revoked or expired. */
        const val CLOSE_UNAUTHORIZED = 4001
    }
}

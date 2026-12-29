package io.uggs.orchestrator.chat.data

import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.int
import io.uggs.orchestrator.core.model.obj
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.AppException
import io.uggs.orchestrator.core.network.ServerEvent
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.serialization.json.JsonObject

/*
 * The live answer: `text/event-stream` of one run (docs/chat.md, "Live answer"). `reduce` folds its events into the parts of
 * the answer, `followRun` keeps the stream open and reconnects with `Last-Event-ID`, so nothing is lost or counted twice.
 */

data class RunState(val lastId: Long = 0, val parts: List<Part> = emptyList(), val done: Message? = null)

/** An event already folded in (a repeated id) changes nothing, and neither does one that cannot be read. */
fun RunState.reduce(event: ServerEvent): RunState {
    val id = event.id
    if (done != null || (id != null && id <= lastId)) return this
    val data = runCatching { AppJson.parseToJsonElement(event.data) as? JsonObject }.getOrNull() ?: return this
    val next = copy(lastId = id ?: lastId)
    return when (event.event) {
        "delta" -> {
            val at = data.int("part") ?: return next
            val text = data.str("text").orEmpty()
            val old = parts.getOrNull(at)
            next.copy(parts = parts.put(at, if (data.str("type") == "thinking") Part.Thinking((old as? Part.Thinking)?.text.orEmpty() + text)
                else Part.Text((old as? Part.Text)?.text.orEmpty() + text)))
        }
        "part" -> {
            val at = data.int("part") ?: return next
            val value = data["value"] ?: return next
            next.copy(parts = parts.put(at, runCatching { AppJson.decodeFromJsonElement(PartSerializer, value) }.getOrDefault(Part.Unknown)))
        }
        "done" -> {
            val message = data.obj("message")?.let { runCatching { AppJson.decodeFromJsonElement(Message.serializer(), it) }.getOrNull() } ?: return next
            next.copy(parts = message.parts, done = message)
        }
        else -> next
    }
}

private fun List<Part>.put(at: Int, part: Part): List<Part> {
    if (at < 0 || at > MAX_PARTS) return this
    val out = toMutableList()
    while (out.size <= at) out += Part.Unknown
    out[at] = part
    return out
}
private const val MAX_PARTS = 2_000

/** How the follower ended: with the finished answer, or because the server no longer knows it (the stored conversation is the truth then). */
sealed interface RunEnd {
    data class Finished(val message: Message) : RunEnd
    data object Gone : RunEnd
}

/**
 * Follows one run to its end. [open] starts a stream after an event id and fails with an [AppException]. [onState] gets every
 * step, [onConnected] whether the stream stands. Cancel the coroutine to let go of it.
 */
suspend fun followRun(
    open: (lastEventId: Long?) -> Flow<ServerEvent>,
    from: RunState = RunState(),
    onConnected: (Boolean) -> Unit = {},
    pause: suspend (Long) -> Unit = { delay(it) },
    onState: (RunState) -> Unit,
): RunEnd {
    var state = from
    var attempt = 0
    while (true) {
        try {
            open(state.lastId.takeIf { it > 0 }).collect { event ->
                onConnected(true)
                val next = state.reduce(event)
                if (next === state) return@collect
                state = next
                attempt = 0
                onState(state)
                state.done?.let { throw Finished(it) }
            }
        } catch (e: Finished) {
            return RunEnd.Finished(e.message_)
        } catch (e: CancellationException) {
            throw e
        } catch (e: AppException) {
            if (e.error is AppError.NotFound || e.error is AppError.Forbidden || e.error is AppError.Unauthorized) return RunEnd.Gone
        }
        onConnected(false)
        pause((500L shl attempt.coerceAtMost(5)).coerceAtMost(10_000))
        attempt++
    }
}

private class Finished(val message_: Message) : CancellationException("finished")

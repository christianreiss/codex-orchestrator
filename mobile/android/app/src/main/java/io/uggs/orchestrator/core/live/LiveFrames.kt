package io.uggs.orchestrator.core.live

import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.arr
import io.uggs.orchestrator.core.model.bool
import io.uggs.orchestrator.core.model.int
import io.uggs.orchestrator.core.model.objects
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.model.strings
import io.uggs.orchestrator.core.model.text
import kotlinx.serialization.json.JsonObject
import kotlin.random.Random

/** The scopes the app subscribes to; the server filters them by capability (S1). */
object LiveScopes {
    const val ME = "me"
    const val AGENTS = "agents"
    const val APPROVALS = "approvals"
    const val HOSTS = "hosts"
    const val ROOMS = "rooms"
    const val QUOTAS = "quotas"
    /** Iris Chat: conversations of this user. */
    const val CHAT = "chat"
    val ALL = listOf(ME, AGENTS, APPROVALS, HOSTS, ROOMS, QUOTAS, CHAT)
}

/** The server's publisher cursor (`epoch`, `sequence`) carried on `hello` and `changed` frames. */
data class LiveCursor(val epoch: String, val sequence: String)

/** Someone working in a room right now (`room_activity` actors). */
data class RoomActivityActor(val addressId: String, val name: String, val state: String)

/** One frame of `/companion/v1/ws`. */
sealed interface LiveFrame {
    /** Sent once per connection; [resync] asks the client to reload every scope (the server always sets it). */
    data class Hello(val resync: Boolean, val cursor: LiveCursor?) : LiveFrame
    /**
     * Scopes that changed. [sessions] / [rooms] / [chats] are the optional S1 hints: when present, only those ids
     * changed; when absent, anything in the scope may have.
     */
    data class Changed(val scopes: Set<String>, val sessions: Set<String>?, val rooms: Set<String>?, val cursor: LiveCursor?, val chats: Set<String>? = null) : LiveFrame
    data object Ping : LiveFrame
    /** Ephemeral: who works in a room, valid for [ttlSeconds] unless renewed (0 or no actors clears). */
    data class RoomActivity(val roomId: String, val actors: List<RoomActivityActor>, val ttlSeconds: Int) : LiveFrame
}

private fun cursorOf(frame: JsonObject): LiveCursor? {
    val epoch = frame.str("epoch") ?: return null
    val sequence = frame.str("sequence") ?: return null
    return LiveCursor(epoch, sequence)
}

private fun idSet(frame: JsonObject, key: String): Set<String>? =
    frame.arr(key)?.strings()?.map { it.lowercase() }?.filter { it.isNotBlank() }?.toSet()

/** Null for malformed or unknown frames; those do not count as liveness. */
fun parseLiveFrame(text: String): LiveFrame? {
    val frame = runCatching { AppJson.parseToJsonElement(text) as? JsonObject }.getOrNull() ?: return null
    return when (frame.str("type")) {
        "hello" -> LiveFrame.Hello(frame.bool("resync") ?: false, cursorOf(frame))
        "changed" -> LiveFrame.Changed(frame.arr("scopes")?.strings()?.toSet().orEmpty(), idSet(frame, "sessions"), idSet(frame, "rooms"), cursorOf(frame), idSet(frame, "chats"))
        "ping" -> LiveFrame.Ping
        "room_activity" -> {
            val room = frame.text("room_id")?.takeIf { it.length <= 64 } ?: return null
            val actors = frame.arr("actors")?.objects().orEmpty().mapNotNull { actor ->
                val id = actor.text("address_id") ?: return@mapNotNull null
                RoomActivityActor(id, actor.text("name").orEmpty(), actor.text("state") ?: "working")
            }.distinctBy { it.addressId }.take(20)
            LiveFrame.RoomActivity(room, actors, (frame.int("ttl_s") ?: 0).coerceAtLeast(0))
        }
        else -> null
    }
}

/** Reconnect backoff without jitter: 1 s doubling to at most 30 s (0.x `reconnectDelay`). */
fun reconnectBaseDelay(attempt: Int): Long = (1000L shl attempt.coerceIn(0, 5)).coerceAtMost(30_000L)

/** [reconnectBaseDelay] with ±20 % jitter, so a fleet of devices does not reconnect in lockstep. */
fun reconnectDelay(attempt: Int, random: Random = Random.Default): Long {
    val base = reconnectBaseDelay(attempt)
    return (base * (0.8 + 0.4 * random.nextDouble())).toLong().coerceIn(500L, 30_000L)
}

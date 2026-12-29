package io.uggs.orchestrator.domain

import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.Presence
import io.uggs.orchestrator.core.model.Room
import io.uggs.orchestrator.core.model.RoomMember
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.model.text
import io.uggs.orchestrator.domain.timeline.ChatMessage
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/*
 * Pure room rules (carried from 0.x RoomChats.kt / RoomSync.kt / ChatTimeline.kt): who is online, where
 * each agent stopped reading, who a message asks, and how far an ask got. No Android imports.
 */

/** The operator's own pseudo member (`engine: server`) is never an agent. */
private fun RoomMember.isAgentMember() = engine != "server"

/** Ids an agent card answers to in a room roster: its own id and, for a daemon session, the Portal session id. */
private fun AgentSession.rosterIds(): List<String> = listOfNotNull(id, portalSessionId).filter { it.isNotBlank() }

/**
 * A room is active when a reachable member is also a live agent by the inbox rules ([liveness]); the
 * server's `reachable` only means a fresh heartbeat. Without an agent overview ([agents] null: no
 * transcript permission) the roster's `reachable` flag is the only signal left.
 */
fun roomHasActiveAgent(room: Room, agents: List<AgentSession>? = null): Boolean {
    val online = agents?.filter { liveness(it) == Liveness.Live }?.flatMap { it.rosterIds() }?.toSet()
    return room.members.any { it.isAgentMember() && it.reachable && (online == null || it.sessionId in online) }
}

/** Live state of one room member, by the rules of [roomHasActiveAgent]. */
enum class MemberPresence {
    Working, Listening, Idle,
    /** Reachable, but only the roster is known (no agent overview). */
    Available,
    Offline,
}

fun roomMemberPresence(member: RoomMember, agents: List<AgentSession>? = null): MemberPresence {
    if (!member.reachable) return MemberPresence.Offline
    if (agents == null) return MemberPresence.Available
    val session = member.sessionId?.takeIf { it.isNotBlank() } ?: return MemberPresence.Offline
    val agent = agents.firstOrNull { session in it.rosterIds() }?.takeIf { liveness(it) == Liveness.Live } ?: return MemberPresence.Offline
    return when (agent.presence) {
        Presence.Working -> MemberPresence.Working
        Presence.Listening -> MemberPresence.Listening
        Presence.Idle -> MemberPresence.Idle
        else -> MemberPresence.Available
    }
}

/** A member's display name; null (the UI says "Unnamed agent") when the server sent none — never "null". */
fun roomPersonName(member: RoomMember): String? = member.name?.trim()?.takeIf { it.isNotEmpty() && it != "null" }

/**
 * Where each agent stopped reading: a member is listed under the newest loaded event at or before its
 * server `read_through` time. Members that never read, or whose position lies before the loaded
 * history, have no marker. [events] must be sorted oldest first.
 */
fun roomReadMarkers(events: List<JsonObject>, members: List<RoomMember>): Map<String, List<RoomMember>> {
    val out = LinkedHashMap<String, MutableList<RoomMember>>()
    for (member in members) {
        val through = member.readThrough?.takeIf { it.isNotBlank() } ?: continue
        val last = events.lastOrNull { (it.str("created_at") ?: "") <= through } ?: continue
        val id = last.str("id") ?: continue
        out.getOrPut(id) { mutableListOf() }.add(member)
    }
    return out
}

/**
 * Whether a room event is this operator's own message. The local bubble of an unconfirmed send
 * (`admin:local`) always is; with the `/me` [selfActor] only that exact actor is (another admin's message
 * is not); without it (older server) every `admin:` actor counts.
 */
fun isOwnRoomActor(actor: String?, selfActor: String?): Boolean = when {
    actor == LOCAL_ROOM_ACTOR -> true
    selfActor != null -> actor == selfActor
    else -> actor?.startsWith("admin:") == true
}

/** The actor of a local room bubble. */
const val LOCAL_ROOM_ACTOR = "admin:local"

/**
 * The `/rooms/seen` position: the newest confirmed event's exact `created_at`. Local bubbles never count,
 * so "seen" only ever covers rows the server stored.
 */
fun roomSeenThrough(events: List<JsonObject>): String? = events.lastOrNull { it.text("local_send_id") == null && it.text("created_at") != null }?.str("created_at")

/**
 * Who a room message asks. [Share] requests no answer; [AskAll] starts one answer round with every
 * participant; [Members] asks the chosen members.
 */
sealed interface RoomRecipients {
    data object Share : RoomRecipients
    data object AskAll : RoomRecipients
    data class Members(val ids: Set<String>) : RoomRecipients

    /** Checking or unchecking one agent. With the last one gone nobody is chosen, and the field asks to choose somebody. */
    fun toggle(id: String): RoomRecipients {
        val current = (this as? Members)?.ids.orEmpty()
        return Members(if (id in current) current - id else current + id)
    }
}

/** Recipients the operator can still ask: a chosen member who left or cannot answer is dropped. */
fun RoomRecipients.forMembers(members: List<RoomMember>): RoomRecipients {
    if (this !is RoomRecipients.Members) return this
    val askable = members.filter { it.reachable && it.chatCapable }.map { it.id }.toSet()
    val kept = ids.intersect(askable)
    return if (kept.isEmpty()) RoomRecipients.Share else RoomRecipients.Members(kept)
}

/**
 * The `/rooms/send` body (strict server schema): `ask_all` and `recipients` never appear together. [immediate]
 * ("Deliver during the current turn") writes `delivery_timing` only when someone is asked. Null leaves it to the
 * server, so the body stays what older servers accept: during the turn for the fleet owner, after it for everybody else.
 */
fun roomSendBody(roomId: String, requestId: String, content: String, attachments: List<String>, recipients: RoomRecipients, replyTo: String?, immediate: Boolean? = null): JsonObject =
    buildJsonObject {
        put("room_id", roomId); put("client_request_id", requestId); put("content", content)
        put("attachments", JsonArray(attachments.map(::JsonPrimitive)))
        when (recipients) {
            RoomRecipients.Share -> Unit
            RoomRecipients.AskAll -> put("ask_all", true)
            is RoomRecipients.Members -> put("recipients", JsonArray(recipients.ids.sorted().map(::JsonPrimitive)))
        }
        replyTo?.takeIf { it.isNotBlank() }?.let { put("reply_to", it) }
        if (immediate != null && recipients != RoomRecipients.Share) put("delivery_timing", if (immediate) "immediate" else "after_turn")
    }

/** Delivery state of one room answer request. "Answered" is proven by a reply event, never inferred from transport status. */
enum class RoomAnswerState { Answered, Waiting, Unreachable, NoAnswer }

data class RoomDeliverySummary(val asked: Int, val states: List<Pair<String?, RoomAnswerState>>) {
    fun count(state: RoomAnswerState) = states.count { it.second == state }
}

private val ROOM_UNREACHABLE = setOf("unreachable", "wrapper_update_required")
private val ROOM_TERMINAL = setOf("completed", "dead", "expired", "canceled", "ambiguous")

/** The aggregate under an own room message ("2 of 3 answered"); null when it asked nobody. */
fun roomDeliverySummary(message: ChatMessage, events: List<ChatMessage>): RoomDeliverySummary? {
    if (message.deliveries.isEmpty()) return null
    val answered = events.filter { it.replyTo == message.key && it.author.id?.startsWith("agent:") == true }
        .mapNotNull { it.author.id?.removePrefix("agent:") }.toSet()
    return RoomDeliverySummary(message.deliveries.size, message.deliveries.map { delivery ->
        delivery.target to when {
            delivery.target != null && delivery.target in answered -> RoomAnswerState.Answered
            delivery.status in ROOM_UNREACHABLE -> RoomAnswerState.Unreachable
            delivery.status in ROOM_TERMINAL -> RoomAnswerState.NoAnswer
            else -> RoomAnswerState.Waiting
        }
    })
}

/** "3 of 4 online · 1 working": the server counts (S7) where present, else derived from the roster. */
data class RoomCounts(val online: Int, val total: Int, val working: Int)

fun roomCounts(room: Room, liveWorking: Int? = null): RoomCounts {
    val agents = room.members.filter { it.isAgentMember() }
    return RoomCounts(room.onlineCount ?: agents.count { it.reachable }, room.memberCount ?: agents.size, liveWorking ?: room.workingCount ?: 0)
}

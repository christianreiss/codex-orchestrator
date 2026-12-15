package io.uggs.orchestrator.feature.conversation

import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.Room
import io.uggs.orchestrator.core.model.RoomMember
import io.uggs.orchestrator.core.model.TranscriptEvent
import io.uggs.orchestrator.core.model.arr
import io.uggs.orchestrator.core.model.objects
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.model.text
import io.uggs.orchestrator.core.time.parseInstant
import io.uggs.orchestrator.domain.AgentState
import io.uggs.orchestrator.domain.DeliveryKind
import io.uggs.orchestrator.domain.DeliveryStatus
import io.uggs.orchestrator.domain.Liveness
import io.uggs.orchestrator.domain.RoomRecipients
import io.uggs.orchestrator.domain.agentState
import io.uggs.orchestrator.domain.liveness
import io.uggs.orchestrator.domain.timeline.ChatAuthor
import io.uggs.orchestrator.domain.timeline.MessageKey
import io.uggs.orchestrator.domain.timeline.StatusLine
import io.uggs.orchestrator.domain.timeline.TimelineItem
import io.uggs.orchestrator.domain.workingSince
import io.uggs.orchestrator.ui.components.DeliveryGlyph
import io.uggs.orchestrator.ui.components.DeliveryTone
import kotlinx.serialization.json.JsonObject
import java.time.Duration
import java.time.Instant

/*
 * The conversation's presentation rules that are not layout: which delivery glyph, tone and
 * actions an own message shows, how a room ask is doing per member, why the composer cannot send, what the
 * header says. Pure, so every rule is JVM-tested; the screens only turn these values into words.
 */

// ---- Delivery of an own direct message ----

/**
 * What one own message shows: the merged [status] and, for a remote (daemon) conversation before the precise
 * ladder exists, [waking] ("Waking agent…" while the server starts the session).
 */
data class ShownDelivery(val status: DeliveryStatus, val waking: Boolean = false) {
    val kind: DeliveryKind get() = status.kind
}

/** Buttons a delivery line offers. */
enum class DeliveryAction { Withdraw, RetryNow, Edit, Discard }

fun deliveryGlyph(shown: ShownDelivery): DeliveryGlyph = if (shown.waking) DeliveryGlyph.Clock else when (shown.kind) {
    DeliveryKind.Sending -> DeliveryGlyph.Clock
    DeliveryKind.Offline -> DeliveryGlyph.ClockOffline
    DeliveryKind.NotSentRetrying, DeliveryKind.NotSent -> DeliveryGlyph.Alert
    DeliveryKind.Queued -> DeliveryGlyph.Check
    DeliveryKind.Waiting -> DeliveryGlyph.Clock
    DeliveryKind.Delivering, DeliveryKind.Retrying -> DeliveryGlyph.Arrow
    DeliveryKind.Delivered -> DeliveryGlyph.DoubleCheck
    DeliveryKind.Read -> DeliveryGlyph.DoubleCheckFilled
    DeliveryKind.Working -> DeliveryGlyph.Ring
    DeliveryKind.Replied -> DeliveryGlyph.Reply
    DeliveryKind.Withdrawn -> DeliveryGlyph.Undo
    DeliveryKind.Expired, DeliveryKind.Failed -> DeliveryGlyph.Cross
}

fun deliveryTone(shown: ShownDelivery): DeliveryTone = when (shown.kind) {
    DeliveryKind.NotSent, DeliveryKind.NotSentRetrying, DeliveryKind.Failed, DeliveryKind.Expired -> DeliveryTone.Error
    DeliveryKind.Read -> DeliveryTone.Read
    else -> DeliveryTone.Muted
}

/**
 * Glyph and word on the latest own message; on older ones the glyph only, except the states that must never
 * hide their word (failed, expired, withdrawn, not sent) and those that need an action.
 */
fun showsWord(shown: ShownDelivery, latest: Boolean): Boolean = latest || shown.kind.alwaysLabelled || shown.kind.locallyFailed

/**
 * The actions of a delivery line. [local] is the outbox id of an unconfirmed send; [messageId] the server id
 * of a confirmed one; [canWrite] the operator may send here. Withdraw needs the server id (the cancel route
 * takes it); a transient local failure offers Retry now, a definitive one Edit and Discard: resending the
 * same text unchanged would only fail the same way.
 */
fun deliveryActions(shown: ShownDelivery, local: String?, messageId: String?, canWrite: Boolean): List<DeliveryAction> {
    if (!canWrite) return emptyList()
    return when {
        local != null && shown.kind == DeliveryKind.NotSent -> listOf(DeliveryAction.Edit, DeliveryAction.Discard)
        local != null && shown.kind == DeliveryKind.NotSentRetrying -> listOf(DeliveryAction.RetryNow)
        local == null && messageId != null && shown.kind.withdrawable && !shown.waking -> listOf(DeliveryAction.Withdraw)
        else -> emptyList()
    }
}

/**
 * Remote (daemon) conversations until the precise ladder ships: `queued` → Waking, `running` →
 * Working, `idle`/`waiting` after a reply → Replied, otherwise Delivered; `failed` → failed. Applied to the
 * latest own message only, and only where the server sent no S6 delivery for it ([server] null).
 */
fun daemonDelivery(agent: AgentSession, server: DeliveryStatus?, repliedAfter: Boolean): ShownDelivery? {
    if (!agent.daemonSession) return null
    server?.let { return ShownDelivery(it) }
    return when (agent.remoteStatus) {
        "queued" -> ShownDelivery(DeliveryStatus(DeliveryKind.Queued), waking = true)
        "running" -> ShownDelivery(DeliveryStatus(DeliveryKind.Working))
        "idle", "waiting" -> ShownDelivery(DeliveryStatus(if (repliedAfter) DeliveryKind.Replied else DeliveryKind.Delivered))
        "failed" -> ShownDelivery(DeliveryStatus(DeliveryKind.Failed))
        else -> ShownDelivery(DeliveryStatus(DeliveryKind.Delivered))
    }
}

/** Why a message was not sent or not delivered, from a server reason or outbox error code; every value has words. */
enum class SendProblem {
    AgentEnded, AttemptsExhausted, Refused, OperatorInactive, Busy, ReceiverNotReady, AgentOffline, QueueFull,
    NoPermission, Gone, ServerRefused, NotDelivered, Unknown,
}

fun sendProblem(code: String?): SendProblem = when (code?.trim()) {
    null, "" -> SendProblem.Unknown
    "session_ended", "agent_session_finished", "agent_ended" -> SendProblem.AgentEnded
    "attempts_exhausted" -> SendProblem.AttemptsExhausted
    "refused" -> SendProblem.Refused
    "not_delivered" -> SendProblem.NotDelivered
    "operator_inactive" -> SendProblem.OperatorInactive
    "busy" -> SendProblem.Busy
    "receiver_not_ready", "agent_relay_not_ready", "agent_relay_unavailable" -> SendProblem.ReceiverNotReady
    "agent_offline" -> SendProblem.AgentOffline
    "agent_queue_full" -> SendProblem.QueueFull
    "Forbidden", "forbidden" -> SendProblem.NoPermission
    "NotFound", "not_found", "agent_not_found", "room_not_found" -> SendProblem.Gone
    "Rejected", "Conflict", "room_closed" -> SendProblem.ServerRefused
    else -> if (code.endsWith("_forbidden") || code.contains("permission")) SendProblem.NoPermission else SendProblem.Unknown
}

// ---- Rooms, per recipient ----

enum class RecipientState { NotReached, Queued, Delivering, Delivered, Working, Answered, NoAnswer, Expired, Failed }

data class RecipientDelivery(val addressId: String, val name: String?, val state: RecipientState)

/** One room ask: [members] in roster order; the counts drive "2 of 3 answered · 1 working". */
data class RoomAsk(val members: List<RecipientDelivery>) {
    val asked: Int get() = members.size
    fun count(state: RecipientState) = members.count { it.state == state }
    val answered: Int get() = count(RecipientState.Answered)
    val working: Int get() = count(RecipientState.Working)
    val notReached: Int get() = count(RecipientState.NotReached)
    /** Expired, failed or done without an answer. */
    val unanswered: Int get() = count(RecipientState.Expired) + count(RecipientState.Failed) + count(RecipientState.NoAnswer)
}

private val UNREACHED = setOf("unreachable", "wrapper_update_required")

/**
 * One recipient: an answer (a reply event from that member) wins; then the aggregated [status] for "not
 * reached"; then the bus [raw] status. Older servers send no `raw_status`: the aggregated status (the bus
 * status when there is no undelivered reason) stands in for it.
 */
fun recipientState(status: String?, raw: String?, answered: Boolean, working: Boolean): RecipientState {
    if (answered) return RecipientState.Answered
    if (status in UNREACHED) return RecipientState.NotReached
    return when (raw ?: status) {
        "queued", "batched", "reboot_hold" -> RecipientState.Queued
        "leased" -> RecipientState.Delivering
        "accepted" -> if (working) RecipientState.Working else RecipientState.Delivered
        "digested" -> RecipientState.Delivered
        "completed" -> RecipientState.NoAnswer
        "expired" -> RecipientState.Expired
        "dead", "canceled", "ambiguous" -> RecipientState.Failed
        else -> RecipientState.Queued
    }
}

/** The member id a room actor (`agent:<address id>`) speaks for. */
fun roomActorMember(actor: String?): String? = actor?.takeIf { it.startsWith("agent:") }?.removePrefix("agent:")

/**
 * The ask of an own room message [event]: per delivery row its state, with answers from reply events in
 * [events] and [working] member ids from `room_activity`. Null when the message asked nobody (a share).
 */
fun roomAsk(event: JsonObject, events: List<JsonObject>, members: List<RoomMember>, working: Set<String>): RoomAsk? {
    val rows = event.arr("deliveries")?.objects().orEmpty().filter { !it.text("address_id").isNullOrBlank() }
    if (rows.isEmpty()) return null
    val id = event.str("id")
    val answered = events.filter { it.str("reply_to") == id && id != null }.mapNotNull { roomActorMember(it.text("actor")) }.toSet()
    val names = members.associate { it.id to it.name?.trim()?.takeIf { n -> n.isNotEmpty() && n != "null" } }
    return RoomAsk(rows.map { row ->
        val address = row.text("address_id")!!
        RecipientDelivery(address, names[address], recipientState(row.text("status"), row.text("raw_status"), address in answered, address in working))
    })
}

/** True when the composer's [recipients] ask someone, but nobody they ask can be reached now. */
fun nobodyAddressedOnline(recipients: RoomRecipients, members: List<RoomMember>): Boolean {
    val agents = members.filter { it.engine != "server" }
    return when (recipients) {
        RoomRecipients.Share -> false
        RoomRecipients.AskAll -> agents.none { it.reachable && it.chatCapable }
        is RoomRecipients.Members -> agents.filter { it.id in recipients.ids }.none { it.reachable && it.chatCapable }
    }
}

// ---- Composer ----

/** Why the composer cannot send; null when it can. The draft is always kept. */
enum class ComposerBlock { Ended, ReadOnly, Offline, NoPermission, RoomClosed }

fun directComposerBlock(agent: AgentSession?, capabilities: Set<String>): ComposerBlock? = when {
    Capability.PORTAL_MANAGE !in capabilities -> ComposerBlock.NoPermission
    agent == null -> null
    agent.readOnly -> ComposerBlock.ReadOnly
    liveness(agent) == Liveness.Ended -> ComposerBlock.Ended
    liveness(agent) == Liveness.Offline -> ComposerBlock.Offline
    else -> null
}

fun roomComposerBlock(room: Room?, capabilities: Set<String>): ComposerBlock? = when {
    Capability.MESSAGING_MANAGE !in capabilities || Capability.MESSAGING_CONTENT !in capabilities -> ComposerBlock.NoPermission
    room == null -> null
    room.status != "open" -> ComposerBlock.RoomClosed
    else -> null
}

// ---- Header ----

sealed interface HeaderStatus {
    /** "Working 2m 10s"; [since] wall-clock ms when known. */
    data class Working(val since: Long?) : HeaderStatus
    data object Ready : HeaderStatus
    data object Busy : HeaderStatus
    data object Sleeping : HeaderStatus
    /** "Offline · last seen 14:02". */
    data class Offline(val lastSeen: Instant?) : HeaderStatus
    data object Ended : HeaderStatus
}

fun headerStatus(agent: AgentSession, now: Long): HeaderStatus = when (agentState(agent, now)) {
    AgentState.Working -> HeaderStatus.Working(workingSince(agent))
    AgentState.Ready -> HeaderStatus.Ready
    AgentState.Busy -> HeaderStatus.Busy
    AgentState.Sleeping -> HeaderStatus.Sleeping
    AgentState.Offline -> HeaderStatus.Offline(listOfNotNull(parseInstant(agent.heartbeatAt), parseInstant(agent.lastEventAt)).maxOrNull())
    AgentState.Ended -> HeaderStatus.Ended
}

// ---- Timeline helpers ----

/** "Worked 3m · 12 steps": the span from the first to the last line (null without times) and the step count. */
data class RunSummary(val steps: Int, val seconds: Long?)

fun runSummary(lines: List<StatusLine>): RunSummary {
    val times = lines.mapNotNull { it.time }
    val seconds = if (times.size >= 2) Duration.between(times.min(), times.max()).seconds.coerceAtLeast(0) else null
    return RunSummary(lines.size, seconds?.takeIf { it > 0 })
}

/** A compact duration: hours and minutes, minutes and seconds, or seconds. */
data class Span(val hours: Long, val minutes: Long, val seconds: Long)

fun span(totalSeconds: Long): Span {
    val s = totalSeconds.coerceAtLeast(0)
    return Span(s / 3600, (s % 3600) / 60, s % 60)
}

/** Replies longer than this many lines collapse behind "Show more". */
const val COLLAPSE_LINES = 24

/**
 * The first [maxLines] lines of a long reply, or null when it fits. A code fence cut in half is closed, so the
 * collapsed preview never turns the rest of the screen into code.
 */
fun collapsedMarkdown(text: String, maxLines: Int = COLLAPSE_LINES): String? {
    val lines = text.trimEnd().lines()
    if (lines.size <= maxLines) return null
    val head = lines.take(maxLines)
    val fences = head.count { it.trimStart().startsWith("```") }
    return head.joinToString("\n") + if (fences % 2 == 1) "\n```" else ""
}

/** The cursor of the newest reply (an agent message or notice) among [events]; 0 without one. */
fun newestReplyCursor(events: List<TranscriptEvent>): Long =
    events.filter { it.cursor > 0 && it.type != "user_message" && (it.type == "assistant_message" || it.type == "attention" || it.type == "waiting_input") }
        .maxOfOrNull { it.cursor } ?: 0

/**
 * Where the first-unread divider goes: the key of the first bubble from the other side after the read
 * position ([readCursor] for direct chats, [readAt] for rooms). Null when everything was read. Whatever came
 * before the operator's latest own message was seen (they answered after it), so the search starts there.
 */
fun firstUnreadKey(items: List<TimelineItem>, readCursor: Long?, readAt: String?): String? = items
    .drop(items.indexOfLast { it is TimelineItem.Bubble && it.own } + 1)
    .firstOrNull { item ->
    item is TimelineItem.Bubble && !item.own && when (val key = item.message.key) {
        is MessageKey.PortalEvent -> readCursor != null && !key.local && key.cursor > readCursor
        is MessageKey.RoomEvent -> readAt != null && (item.message.createdAtRaw ?: "") > readAt
        is MessageKey.Notice -> false
    } && item.message.author.role != ChatAuthor.Role.Operator
}?.key

/** The latest own bubble's key: only it shows the delivery word and the room aggregate. */
fun latestOwnKey(items: List<TimelineItem>): String? = items.lastOrNull { it is TimelineItem.Bubble && it.own }?.key

/**
 * A quote is a one-glance reminder, not a rendering: markdown markers (emphasis, code ticks and fences,
 * headings, list bullets, block quotes, link targets) go, and line breaks collapse to single spaces.
 */
fun quotePlain(markdown: String): String = markdown.lineSequence()
    .filterNot { it.trimStart().startsWith("```") }
    .map { line ->
        line.trimStart()
            .replace(Regex("^#{1,6}\\s+"), "")
            .replace(Regex("^>\\s?"), "")
            .replace(Regex("^([-*+]|\\d+[.)])\\s+"), "")
    }
    .joinToString(" ")
    .replace(Regex("!?\\[([^\\]]*)]\\([^)]*\\)"), "$1")
    .replace(Regex("(\\*\\*|__|~~|`)"), "")
    .replace(Regex("\\s+"), " ")
    .trim()

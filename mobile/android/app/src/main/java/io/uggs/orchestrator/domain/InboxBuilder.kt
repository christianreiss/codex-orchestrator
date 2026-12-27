package io.uggs.orchestrator.domain

import io.uggs.orchestrator.core.model.AccessRequest
import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.NeedsKind
import io.uggs.orchestrator.core.model.NeedsOperator
import io.uggs.orchestrator.core.model.Room
import io.uggs.orchestrator.core.model.RoomMember
import io.uggs.orchestrator.core.time.epochMillis

/*
 * The Agents list: Needs you, Working, Ready and Recent, agents and rooms in one order.
 * Replaces 0.x MobileOverview.kt list rules. Operator rule: only live agents and sleeping
 * daemon sessions are listed, and only rooms with an online non-operator member; an offline agent with
 * an open question is not listed either (its push still arrives; Recent opens it).
 */

/** Severity order of "Needs you": time-critical decisions first. */
enum class NeedsYouKind { Approval, Blocker, Question, FailedSend, UnknownStart, SignIn, Attention }

/** One answer the inbox row offers inline (≤ 3 choices). */
data class InlineChoice(val label: String, val value: String)

sealed interface NeedsYouItem {
    val kind: NeedsYouKind
    /** Wall-clock ms the item is waiting since; null sorts last within its kind. */
    val since: Long?
    /** Stable key for lists and per-item action state. */
    val key: String

    data class Approval(val request: AccessRequest) : NeedsYouItem {
        override val kind get() = NeedsYouKind.Approval
        override val since get() = epochMillis(request.requestedAt)
        override val key get() = "approval:${request.id}"
    }

    /** A question, blocker or attention request. [plan] selects the plan-approval variant. */
    data class Agent(
        val agent: AgentSession,
        val needs: NeedsOperator,
        val choices: List<InlineChoice>,
        val plan: Boolean,
        override val kind: NeedsYouKind,
        override val since: Long?,
    ) : NeedsYouItem {
        override val key get() = "agent:${agent.id}"
    }

    /** A send the server refused for good ("Not sent to X"). */
    data class FailedSend(val sendId: String, val conversation: String, val errorCode: String?, override val since: Long?) : NeedsYouItem {
        override val kind get() = NeedsYouKind.FailedSend
        override val key get() = "send:$sendId"
    }

    /** A start whose outcome is unknown ("may not have gone through · Check again / Discard"). */
    data class UnknownStart(val start: PendingStartInfo) : NeedsYouItem {
        override val kind get() = NeedsYouKind.UnknownStart
        override val since get() = start.createdAt
        override val key get() = "start:${start.clientMessageId}"
    }

    /** An account whose login needs the operator ("Claude account alpha@… needs a sign-in"). */
    data class SignIn(val account: AccountAttention) : NeedsYouItem {
        override val kind get() = NeedsYouKind.SignIn
        override val since get() = null
        override val key get() = "account:${account.engine}:${account.accountId}"
    }
}

/** The inbox input of a start whose outcome is unknown (supplied by `StartRepository.pendingStarts`). */
data class PendingStartInfo(val clientMessageId: String, val hostId: Long, val hostName: String?, val engine: String, val createdAt: Long?)

/** The inbox input of an account needing a sign-in (from `AccountsRepository`, `login.sign_in`). */
data class AccountAttention(val engine: String, val accountId: Long, val name: String?)

/** A failed send the outbox holds (from `OutboxRepository`). */
data class FailedSendInfo(val sendId: String, val conversation: String, val errorCode: String?, val createdAt: Long?)

/** A listed conversation, with its newest chat activity. */
sealed interface InboxEntry {
    val key: String
    val unread: Int
    /** Wall-clock ms of the last activity, for newest-first ordering. */
    val lastActivity: Long?

    data class AgentRow(
        val agent: AgentSession,
        val state: AgentState,
        override val unread: Int,
        override val lastActivity: Long?,
        val need: NeedsYouItem.Agent? = null,
    ) : InboxEntry {
        override val key get() = "agent:${agent.id}"
    }

    data class RoomRow(val room: Room, val online: Int, val members: Int, val working: Int, override val unread: Int, override val lastActivity: Long?) : InboxEntry {
        override val key get() = "room:${room.id}"
    }
}

/** The sections of the Agents list below "Needs you", in the order they are shown (the console's AGT-1). */
enum class ChatSection { Working, Ready, Recent }

/**
 * The section of a direct chat that does not need the operator: Working; Ready (also a busy agent, whose state word
 * says "messages wait", and a sleeping daemon session, which wakes on the next message: the console files it under
 * Ready too); Recent only for offline or ended conversations, should the listing rule ever admit them. A chat with an open question or blocker is listed under "Needs you" instead.
 */
fun chatSectionOf(row: InboxEntry.AgentRow): ChatSection? = if (row.need != null) null else when (row.state) {
    AgentState.Working -> ChatSection.Working
    AgentState.Ready, AgentState.Busy, AgentState.Sleeping -> ChatSection.Ready
    AgentState.Offline, AgentState.Ended -> ChatSection.Recent
}

/** The section of any row: a room works while one of its members does, else it is ready to be read and written to. */
fun sectionOf(row: InboxEntry): ChatSection? = when (row) {
    is InboxEntry.AgentRow -> chatSectionOf(row)
    is InboxEntry.RoomRow -> if (row.working > 0) ChatSection.Working else ChatSection.Ready
}

/** The order of rows within a section: something new first, then the newest activity (the console's `rowOrder`). */
val RowOrder: Comparator<InboxEntry> = compareByDescending<InboxEntry> { it.unread > 0 }.thenByDescending { it.lastActivity }.thenBy { it.key }

data class InboxModel(
    val needsYou: List<NeedsYouItem> = emptyList(),
    val agents: List<InboxEntry.AgentRow> = emptyList(),
    val rooms: List<InboxEntry.RoomRow> = emptyList(),
) {
    val needsYouCount: Int get() = needsYou.size
    /** The agents and rooms that do not need the operator, per section in [RowOrder] (empty sections are absent). */
    val sections: Map<ChatSection, List<InboxEntry>> get() = (agents + rooms).mapNotNull { row -> sectionOf(row)?.let { it to row } }
        .groupBy({ it.first }, { it.second }).mapValues { (_, rows) -> rows.sortedWith(RowOrder) }.toSortedMap()
    val isEmpty: Boolean get() = needsYou.isEmpty() && agents.isEmpty() && rooms.isEmpty()
}

data class InboxInput(
    val agents: List<AgentSession> = emptyList(),
    val rooms: List<Room> = emptyList(),
    /** True when [rooms] came from `view=live` (`/me.rooms_live_protocol >= 1`): no client-side filter needed. */
    val roomsAreLive: Boolean = false,
    val approvals: List<AccessRequest> = emptyList(),
    val failedSends: List<FailedSendInfo> = emptyList(),
    val unknownStarts: List<PendingStartInfo> = emptyList(),
    val signIns: List<AccountAttention> = emptyList(),
    /** Unread replies per session id (UnreadLedger). */
    val unreadAgents: Map<String, Int> = emptyMap(),
    /** Unread events per room id. */
    val unreadRooms: Map<String, Int> = emptyMap(),
    /** Working members per room id from live `room_activity` frames (they win over the snapshot's `working_count`). */
    val roomActivity: Map<String, Int> = emptyMap(),
    /** Newest pending outgoing message per conversation, before it appears in the server preview. */
    val sentAt: Map<String, Long?> = emptyMap(),
    val now: Long,
)

/** The operator's own pseudo member (`engine: server`) never counts as online. */
private fun RoomMember.isAgent() = engine != "server"

/**
 * A room the operator can talk to now (the server's `view=live` predicate, for servers before
 * `rooms_live_protocol` 1): open or adjourning, deadline not passed, an online non-operator member.
 */
fun isLiveRoom(room: Room, now: Long): Boolean {
    if (room.status != null && room.status !in setOf("open", "adjourning")) return false
    epochMillis(room.deadlineAt)?.let { if (it <= now) return false }
    return room.members.any { it.isAgent() && it.reachable }
}

/**
 * Why a listed agent needs the operator: the server's S5 `needs_operator`, or for older servers the same
 * derivation from `pending_prompt`, notices and attention (first match wins). Any `answer_mode` counts as
 * a question (the 0.x bug skipped prompts with `answer_mode`).
 */
fun needsOperator(agent: AgentSession): NeedsOperator? {
    val reported = agent.needsOperator ?: return null
    // Older servers also promoted informational "important" notices. They belong in the transcript.
    if (reported.kind != NeedsKind.Unknown && reported.kind != NeedsKind.Notice) return reported
    agent.pendingPrompt?.let { p ->
        return NeedsOperator(NeedsKind.Question, p.createdAt, compactSummary(p.question, 200), p.id, p.version, p.answerMode,
            p.choices.map { it.label }.ifEmpty { p.options })
    }
    agent.notices.firstOrNull { it.severity == "blocker" || it.severity == "critical" }?.let { n ->
        return NeedsOperator(NeedsKind.Blocker, n.since, compactSummary(n.summary, 200), severity = n.severity)
    }
    agent.attention?.let { a ->
        if (a.severity == "blocker" || a.severity == "critical")
            return NeedsOperator(NeedsKind.Blocker, a.since, compactSummary(a.summary, 200), severity = a.severity)
        if (a.severity.isNullOrBlank()) return NeedsOperator(NeedsKind.Attention, a.since, compactSummary(a.summary, 200))
    }
    return null
}

/** Inline answers for ≤ 3 choices when the answer mode allows a choice; values come from the prompt. */
fun inlineChoices(agent: AgentSession, needs: NeedsOperator): List<InlineChoice> {
    if (needs.kind != NeedsKind.Question || needs.answerMode == "text") return emptyList()
    val prompt = agent.pendingPrompt
    val choices = when {
        prompt != null && prompt.choices.isNotEmpty() -> prompt.choices.map { InlineChoice(it.label, it.value) }
        prompt != null && prompt.options.isNotEmpty() -> prompt.options.map { InlineChoice(it, it) }
        // Without the prompt body (S5 only) the labels are all there is; the answer carries the label.
        else -> needs.choices.map { InlineChoice(it, it) }
    }.filter { it.label.isNotBlank() }
    return if (choices.size in 1..3) choices else emptyList()
}

/**
 * Whether the operator can answer the agent's open question now (the console's `questionAnswerable`, the
 * server's Chatty port): a sleeping daemon conversation wakes on it, a ready receiver takes it, and a busy
 * agent whose server holds messages takes a typed answer unless the question is buttons-only. A paused
 * agent cannot be answered now.
 */
fun questionAnswerable(agent: AgentSession, needs: NeedsOperator): Boolean = when (sendability(agent)) {
    Sendability.Now, Sendability.Wakes -> true
    Sendability.Waits -> needs.answerMode != "buttons"
    Sendability.No -> false
}

/**
 * What the agent needs from the operator now. A question counts only while it can be answered (operator decision D-13);
 * otherwise the chat sits quietly under Working or Ready until it can.
 */
fun openNeed(agent: AgentSession): NeedsOperator? = needsOperator(agent)?.takeIf { it.kind != NeedsKind.Question || questionAnswerable(agent, it) }

private fun NeedsOperator.toPendingItem(agent: AgentSession): NeedsYouItem.Agent? {
    val itemKind = when (kind) {
        NeedsKind.Question -> NeedsYouKind.Question
        NeedsKind.Blocker -> NeedsYouKind.Blocker
        NeedsKind.Attention -> NeedsYouKind.Attention
        NeedsKind.Unknown, NeedsKind.Notice -> return null
    }
    return NeedsYouItem.Agent(agent, this, inlineChoices(agent, this), isPlanSession(agent), itemKind, epochMillis(since))
}

fun buildInbox(input: InboxInput): InboxModel {
    val needs = mutableListOf<NeedsYouItem>()
    val chats = mutableListOf<InboxEntry.AgentRow>()
    val rooms = mutableListOf<InboxEntry.RoomRow>()

    input.approvals.filter { liveApproval(it, input.now) }.forEach { needs += NeedsYouItem.Approval(it) }

    for (agent in input.agents) {
        if (agent.id.isBlank() || !isListed(agent)) continue
        val need = openNeed(agent)?.toPendingItem(agent)
        if (need != null) needs += need
        val lastActivity = listOfNotNull(need?.since, epochMillis(agent.preview?.createdAt),
            epochMillis(agent.lastOperatorMessage?.createdAt), input.sentAt[agent.id]).maxOrNull()
            ?: epochMillis(agent.lastEventAt) ?: epochMillis(agent.startedAt)
        chats += InboxEntry.AgentRow(agent, agentState(agent, input.now), input.unreadAgents[agent.id] ?: 0, lastActivity, need)
    }

    for (room in input.rooms) {
        if (room.id.isBlank()) continue
        if (!input.roomsAreLive && !isLiveRoom(room, input.now)) continue
        val agents = room.members.filter { it.isAgent() }
        val online = room.onlineCount ?: agents.count { it.reachable }
        val total = room.memberCount ?: agents.size
        // A live view that lost its last online member is hidden too (the server filters on its read).
        if (online <= 0) continue
        val busy = input.roomActivity[room.id] ?: room.workingCount ?: 0
        val lastActivity = listOfNotNull(epochMillis(room.lastEvent?.at) ?: epochMillis(room.lastActivityAt),
            input.sentAt["room:${room.id}"]).maxOrNull()
        rooms += InboxEntry.RoomRow(room, online, total, busy, input.unreadRooms[room.id] ?: room.unread ?: 0, lastActivity)
    }

    input.failedSends.forEach { needs += NeedsYouItem.FailedSend(it.sendId, it.conversation, it.errorCode, it.createdAt) }
    input.unknownStarts.forEach { needs += NeedsYouItem.UnknownStart(it) }
    input.signIns.forEach { needs += NeedsYouItem.SignIn(it) }

    val needsOrder = compareBy<NeedsYouItem>({ it.kind.ordinal }, { it.since ?: Long.MAX_VALUE }, { it.key })
    val newestFirst = compareByDescending<InboxEntry> { it.lastActivity }.thenBy { it.key }
    return InboxModel(needs.sortedWith(needsOrder), chats.sortedWith(newestFirst), rooms.sortedWith(newestFirst))
}

package io.uggs.orchestrator.feature.inbox

import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.AgentsSnapshot
import io.uggs.orchestrator.core.model.ApprovalsSnapshot
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.model.PendingPrompt
import io.uggs.orchestrator.core.model.Room
import io.uggs.orchestrator.core.model.RoomPushMode
import io.uggs.orchestrator.core.model.RoomView
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.Endpoints
import io.uggs.orchestrator.core.time.epochMillis
import io.uggs.orchestrator.data.AccountsData
import io.uggs.orchestrator.data.AccountsRepository
import io.uggs.orchestrator.data.PendingStart
import io.uggs.orchestrator.data.Resource
import io.uggs.orchestrator.data.UnreadSnapshot
import io.uggs.orchestrator.data.outbox.ConversationKeys
import io.uggs.orchestrator.data.outbox.OutboxEntry
import io.uggs.orchestrator.data.outbox.OutboxOps
import io.uggs.orchestrator.data.outbox.OutboxRepository
import io.uggs.orchestrator.data.outbox.OutboxSnapshot
import io.uggs.orchestrator.data.rooms.RoomDirectory
import io.uggs.orchestrator.domain.AgentState
import io.uggs.orchestrator.domain.DeliveryKind
import io.uggs.orchestrator.domain.DeliveryStatus
import io.uggs.orchestrator.domain.FailedSendInfo
import io.uggs.orchestrator.domain.InboxEntry
import io.uggs.orchestrator.domain.InboxInput
import io.uggs.orchestrator.domain.InboxModel
import io.uggs.orchestrator.domain.NeedsYouItem
import io.uggs.orchestrator.domain.PendingStartInfo
import io.uggs.orchestrator.domain.agentState
import io.uggs.orchestrator.domain.buildInbox
import io.uggs.orchestrator.domain.canStopSession
import io.uggs.orchestrator.domain.compactSummary
import io.uggs.orchestrator.domain.serverDelivery
import io.uggs.orchestrator.domain.workingSince
import kotlinx.serialization.json.JsonObject

/*
 * The presentation model of the Agents list, pure so it is unit tested on the JVM: every source the
 * screen reads goes in as one [InboxSources] value and comes out as one [InboxUiState]. Overview reads the same state for
 * what needs the operator, and the badge is computed from it, so the three never disagree.
 */

/** Everything the Inbox reads, at one instant. */
data class InboxSources(
    val me: Me? = null,
    val agents: Resource<AgentsSnapshot> = Resource(),
    val portalDisabled: Boolean = false,
    val rooms: Resource<RoomDirectory> = Resource(),
    /** The rooms of Recent, read once Recent opens ([io.uggs.orchestrator.data.SearchRepository.recentRooms]). */
    val recentRooms: Resource<List<Room>> = Resource(),
    /** Working members per room from live `room_activity` frames (unexpired only). */
    val roomWorking: Map<String, Int> = emptyMap(),
    val approvals: Resource<ApprovalsSnapshot> = Resource(),
    val outbox: OutboxSnapshot = OutboxSnapshot(),
    /** Outbox entry ids with a request in flight. */
    val inFlight: Set<String> = emptySet(),
    val starts: List<PendingStart> = emptyList(),
    val accounts: Resource<AccountsData> = Resource(),
    val unread: UnreadSnapshot = UnreadSnapshot(),
    val linkLive: Boolean = true,
    val now: Long = 0,
    /** Failed sends the operator discarded while their "Undo" is still offered: hidden, not yet dropped. */
    val discarding: Set<String> = emptySet(),
)

/** A scope whose last read failed; older data may still be on screen ([asOf]). */
enum class InboxScope { Agents, Rooms, Approvals }

data class ScopeError(val scope: InboxScope, val error: AppError, val asOf: Long?)

/** The operator's own newest message of a conversation, as the row's "You: …" line shows it. */
data class OwnLine(val text: String?, val delivery: DeliveryStatus, val at: Long?)

/** The second line of a Working or Ready row, by priority (row anatomy). */
sealed interface RowLine {
    /** "Working 2m 10s · <preview>"; [since] null: the turn start is unknown ("Working · <preview>"). */
    data class Working(val since: Long?, val preview: String?) : RowLine
    /** "You: <text>" with the delivery glyph. */
    data class Own(val own: OwnLine) : RowLine
    /** The state word and, when there is one, the latest preview ("Busy · messages wait · <preview>"). */
    data class Status(val state: AgentState, val preview: String?) : RowLine
}

data class InboxUiState(
    val model: InboxModel = InboxModel(),
    /** The first read of the agents (or of what waits) is still out: nothing can be said yet. */
    val loading: Boolean = true,
    /** What is over or offline, newest first: agents of the snapshot and rooms nobody is in. */
    val recent: List<InboxEntry> = emptyList(),
    /** The rooms of [recent] are being read for the first time. */
    val recentLoading: Boolean = false,
    /** The rooms of [recent] could not be read. */
    val recentFailed: Boolean = false,
    /** Messages can be searched on this server and device. */
    val canSearch: Boolean = false,
    val errors: List<ScopeError> = emptyList(),
    /** The agent portal is switched off on the server (503 `agent_portal_disabled`). */
    val portalDisabled: Boolean = false,
    /** May answer questions and send (`agent_portal.manage`). */
    val canAnswer: Boolean = false,
    /** Room push modes can be changed here (`room_notifications_protocol` 1). */
    val roomModes: Boolean = false,
    /** Agents whose open question has an answer waiting in the outbox (chips locked). */
    val answering: Set<String> = emptySet(),
    /** Per conversation key: the operator's own latest unconfirmed send. */
    val ownLines: Map<String, OwnLine> = emptyMap(),
    /** Session ids this device follows (push for every reply). */
    val follows: Set<String> = emptySet(),
    /** Starts with a request in flight ("Starting on build-02…"). */
    val starting: List<PendingStartInfo> = emptyList(),
    val remoteStop: Boolean = false,
    val capabilities: Set<String> = emptySet(),
    val linkLive: Boolean = true,
    /** Who a failed send was for, per conversation key ("Not sent to X"). */
    val sendTargets: Map<String, SendTarget> = emptyMap(),
    /** Unread replies per agent session id (the device ledger; empty without `agent_portal.transcript`). */
    val unreadAgents: Map<String, Int> = emptyMap(),
    /** The text of each definitively failed send by send id ("Not sent to X" shows it, so Discard is an informed choice). */
    val failedTexts: Map<String, String> = emptyMap(),
    val now: Long = 0,
) {
    val needsYouCount: Int get() = model.needsYouCount
    /** Any pending start (in flight or with an unknown outcome): "Start agent" shows its row instead. */
    val startPending: Boolean get() = starting.isNotEmpty() || model.needsYou.any { it is NeedsYouItem.UnknownStart }

    fun canStop(agent: AgentSession): Boolean = canStopSession(agent, remoteStop, capabilities, fresh = true)

    /** [scope] could not be read even once: the page says that, and nothing about what it would hold. */
    fun neverRead(scope: InboxScope): Boolean = errors.any { it.scope == scope && it.asOf == null }
}

/** The conversation a failed send was for: a known agent, a known room, or neither (gone since). */
data class SendTarget(val agent: AgentSession? = null, val room: Room? = null)

/** The conversation key of a row or item: the agent session id or `room:<id>` (what the routes carry). */
fun conversationKey(entry: InboxEntry): String = when (entry) {
    is InboxEntry.AgentRow -> entry.agent.id
    is InboxEntry.RoomRow -> ConversationKeys.room(entry.room.id)
}

fun conversationKey(item: NeedsYouItem): String? = when (item) {
    is NeedsYouItem.Agent -> item.agent.id
    is NeedsYouItem.FailedSend -> item.conversation
    else -> null
}

fun buildInboxUi(sources: InboxSources): InboxUiState {
    val me = sources.me
    val caps = me?.capabilities?.toSet().orEmpty()
    val agents = if (sources.portalDisabled || Capability.PORTAL_READ !in caps) emptyList() else sources.agents.data?.agents.orEmpty()
    val directory = sources.rooms.data
    // A History directory (another screen switched it) says nothing about who is online.
    val rooms = directory?.takeIf { it.view != RoomView.History && Capability.MESSAGING_READ in caps }?.rooms.orEmpty()
    val starts = sources.starts
    val own = ownLines(sources.outbox, sources.inFlight, sources.linkLive)
    val input = InboxInput(
        agents = agents,
        rooms = rooms,
        roomsAreLive = directory?.serverFiltered == true,
        approvals = if (Capability.HOSTS_ACCESS in caps) sources.approvals.data?.requests.orEmpty() else emptyList(),
        failedSends = sources.outbox.entries.filter { it.failed && it.op in OutboxRepository.CONVERSATION_OPS && it.id !in sources.discarding }
            .map { FailedSendInfo(it.id, it.conversation, it.error, epochMillis(it.createdAt)) },
        unknownStarts = starts.filterNot { it.sending }.map { it.info() },
        signIns = sources.accounts.data?.takeIf { it.supported }?.let { AccountsRepository.signIns(it.snapshot) }.orEmpty(),
        unreadAgents = if (Capability.PORTAL_TRANSCRIPT in caps) sources.unread.counts else emptyMap(),
        unreadRooms = rooms.associate { it.id to (it.unread ?: 0) },
        roomActivity = sources.roomWorking,
        sentAt = own.mapValues { it.value.at },
        now = sources.now,
    )
    val model = buildInbox(input)
    val errors = buildList {
        if (Capability.PORTAL_READ in caps) scopeError(InboxScope.Agents, sources.agents)?.let(::add)
        if (Capability.MESSAGING_READ in caps) scopeError(InboxScope.Rooms, sources.rooms)?.let(::add)
        if (Capability.HOSTS_ACCESS in caps) scopeError(InboxScope.Approvals, sources.approvals)?.let(::add)
    }
    val agentsPending = !sources.portalDisabled && Capability.PORTAL_READ in caps && sources.agents.data == null && sources.agents.error == null
    val approvalsPending = Capability.HOSTS_ACCESS in caps && sources.approvals.data == null && sources.approvals.error == null
    val roomsOnlyPending = Capability.PORTAL_READ !in caps && Capability.MESSAGING_READ in caps && sources.rooms.data == null && sources.rooms.error == null
    return InboxUiState(
        model = model,
        loading = me == null || agentsPending || approvalsPending || roomsOnlyPending,
        recent = recentRows(sources, model, agents, input.unreadAgents),
        recentLoading = Capability.MESSAGING_READ in caps && sources.recentRooms.data == null && sources.recentRooms.isLoading,
        recentFailed = Capability.MESSAGING_READ in caps && sources.recentRooms.error.let { it != null && it !is AppError.Local },
        canSearch = (me?.searchProtocol ?: 0) >= 1 && Capability.MESSAGING_CONTENT in caps,
        errors = errors,
        portalDisabled = sources.portalDisabled,
        canAnswer = Capability.PORTAL_MANAGE in caps,
        roomModes = (me?.roomNotificationsProtocol ?: 0) >= 1,
        answering = pendingAnswers(agents, sources.outbox),
        ownLines = own,
        follows = me?.follows?.toSet().orEmpty(),
        starting = starts.filter { it.sending }.map { it.info() },
        remoteStop = (me?.remoteStopProtocol ?: 0) >= 1,
        capabilities = caps,
        linkLive = sources.linkLive,
        sendTargets = model.needsYou.filterIsInstance<NeedsYouItem.FailedSend>().associate { failed ->
            val key = failed.conversation
            key to if (ConversationKeys.isRoom(key)) SendTarget(room = directory?.rooms?.firstOrNull { ConversationKeys.room(it.id) == key })
            else SendTarget(agent = agents.firstOrNull { it.id == key })
        },
        unreadAgents = input.unreadAgents.filterValues { it > 0 },
        failedTexts = sources.outbox.entries.filter { it.failed }.mapNotNull { e -> sentText(e, "content", "answer")?.let { e.id to it } }.toMap(),
        now = sources.now,
    )
}

/** Recent: every known agent and room that is not listed above, newest first. */
private fun recentRows(sources: InboxSources, model: InboxModel, agents: List<AgentSession>, unread: Map<String, Int>): List<InboxEntry> {
    val above = (model.agents + model.rooms).mapTo(mutableSetOf()) { it.key }
    val gone = agents.filter { it.id.isNotBlank() && "agent:${it.id}" !in above }.map { agent ->
        val last = listOf(agent.lastEventAt, agent.preview?.createdAt, agent.endedAt, agent.startedAt).firstNotNullOfOrNull { epochMillis(it) }
        InboxEntry.AgentRow(agent, agentState(agent, sources.now), unread[agent.id] ?: 0, last)
    }
    val rooms = if (sources.me?.can(Capability.MESSAGING_READ) == true) sources.recentRooms.data.orEmpty() else emptyList()
    val quiet = rooms.filter { it.id.isNotBlank() && "room:${it.id}" !in above }.map { room ->
        val last = listOf(room.lastActivityAt, room.lastEvent?.at, room.createdAt).firstNotNullOfOrNull { epochMillis(it) }
        InboxEntry.RoomRow(room, room.onlineCount ?: room.agentMembers.count { it.reachable }, room.memberCount ?: room.agentMembers.size, 0, room.unread ?: 0, last)
    }
    return (gone + quiet).sortedWith(compareByDescending<InboxEntry> { it.lastActivity ?: 0L }.thenBy { it.key })
}

/** Internal (local) errors mean "not ready yet" (no `/me`, rights unknown), not a failed read. */
private fun scopeError(scope: InboxScope, resource: Resource<*>): ScopeError? =
    resource.error?.takeIf { it !is AppError.Local }?.let { ScopeError(scope, it, resource.loadedAt) }

/** The prompt an inline answer goes to: the full prompt, or the S5 `needs_operator` reference to it. */
fun answerPrompt(agent: AgentSession): PendingPrompt? {
    agent.pendingPrompt?.takeIf { it.id.isNotBlank() }?.let { return it }
    val needs = agent.needsOperator ?: return null
    val id = needs.promptId?.takeIf { it.isNotBlank() } ?: return null
    return PendingPrompt(id = id, question = needs.summary, answerMode = needs.answerMode, version = needs.promptVersion)
}

/** Agents with an answer to their current prompt still in the outbox (not refused for good). */
fun pendingAnswers(agents: List<AgentSession>, outbox: OutboxSnapshot): Set<String> = agents.mapNotNullTo(mutableSetOf()) { agent ->
    val prompt = answerPrompt(agent) ?: return@mapNotNullTo null
    val path = Endpoints.answer(agent.id, prompt.id)
    agent.id.takeIf { outbox.entries.any { it.op == OutboxOps.ANSWER && it.conversation == agent.id && it.path == path && !it.failed } }
}

/**
 * The newest unconfirmed send per conversation (direct and room). Failed ones are not here: they are
 * "Not sent to X" items in Needs you.
 */
fun ownLines(outbox: OutboxSnapshot, inFlight: Set<String>, linkLive: Boolean): Map<String, OwnLine> =
    outbox.entries.filter { !it.failed && (it.op == OutboxOps.SEND || it.op == OutboxOps.ROOM_SEND) }
        .groupBy { it.conversation }
        .mapValues { (_, entries) -> entries.last().let { OwnLine(sentText(it), localDelivery(it, inFlight, linkLive), epochMillis(it.createdAt)) } }

/** The text an outbox entry carries: a message's `content`, or an answer's `answer` when [fields] asks for it. */
private fun sentText(entry: OutboxEntry, vararg fields: String = arrayOf("content")): String? =
    runCatching { (AppJson.parseToJsonElement(entry.body) as? JsonObject)?.let { body -> fields.firstNotNullOfOrNull { body.str(it)?.takeIf(String::isNotBlank) } } }
        .getOrNull()?.let { compactSummary(it, 120) }

private fun localDelivery(entry: OutboxEntry, inFlight: Set<String>, linkLive: Boolean): DeliveryStatus = when {
    !linkLive -> DeliveryStatus(DeliveryKind.Offline)
    entry.id in inFlight || entry.attempts == 0 -> DeliveryStatus(DeliveryKind.Sending)
    else -> DeliveryStatus(DeliveryKind.NotSentRetrying, attempts = entry.attempts)
}

/**
 * The second line of a listed agent row. Working wins; then the operator's own message when it is newer
 * than the agent's last preview (a local unconfirmed send, or the server's S5 `last_operator_message`);
 * then the state word with the preview.
 */
fun agentLine(row: InboxEntry.AgentRow, own: OwnLine?): RowLine {
    val agent = row.agent
    // Until it says something, its task is what there is to know.
    val preview = compactSummary(agent.preview?.summary, 160) ?: compactSummary(agent.taskTitle, 160)
    if (row.state == AgentState.Working) return RowLine.Working(workingSince(agent), preview)
    val previewAt = epochMillis(agent.preview?.createdAt) ?: 0
    if (own != null && (own.at ?: Long.MAX_VALUE) >= previewAt) return RowLine.Own(own)
    agent.lastOperatorMessage?.let { last ->
        val status = last.delivery?.let(::serverDelivery)
        val at = epochMillis(last.createdAt)
        if (status != null && at != null && at >= previewAt) return RowLine.Own(OwnLine(null, status, at))
    }
    return RowLine.Status(row.state, preview)
}

/** The room's second line: "3 of 4 online · 1 working" and the last event ("Claudia: snippet"). */
data class RoomLine(val online: Int, val members: Int, val working: Int, val author: String?, val snippet: String?)

fun roomLine(row: InboxEntry.RoomRow): RoomLine = RoomLine(
    row.online, row.members, row.working,
    compactSummary(row.room.lastEvent?.authorName, 40),
    compactSummary(row.room.lastEvent?.snippet, 120),
)

/** The room's push mode as the server last reported it (`my_mode`, S7). */
fun roomMode(room: Room): RoomPushMode? = RoomPushMode.fromWire(room.myMode)

/** The `through` mark of "Mark read" for a room: its newest event's exact timestamp. */
fun roomReadThrough(room: Room): String? = room.lastEvent?.at?.takeIf { it.isNotBlank() } ?: room.lastActivityAt?.takeIf { it.isNotBlank() }

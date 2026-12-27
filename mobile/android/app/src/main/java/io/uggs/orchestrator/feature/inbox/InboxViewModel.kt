package io.uggs.orchestrator.feature.inbox

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.core.live.LinkState
import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.Room
import io.uggs.orchestrator.core.model.RoomPushMode
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.Idempotency
import io.uggs.orchestrator.core.time.Clock
import io.uggs.orchestrator.core.time.tick
import io.uggs.orchestrator.data.RefreshReason
import io.uggs.orchestrator.data.StartResult
import io.uggs.orchestrator.data.UnreadLedger
import io.uggs.orchestrator.data.UnreadSnapshot
import io.uggs.orchestrator.data.outbox.OutboxResult
import io.uggs.orchestrator.domain.NeedsYouItem
import io.uggs.orchestrator.domain.InlineChoice
import io.uggs.orchestrator.navigation.NavBadge
import io.uggs.orchestrator.ui.components.StatusTone
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** What an item's own action is doing (per-item action state, no global busy flag). */
sealed interface ActionState {
    data object Running : ActionState
    data class Failed(val problem: InboxProblem) : ActionState
}

/** Why an action failed, worded by the screen. */
enum class InboxProblem { Offline, Stop, Follow, RoomMode, MarkRead, Start, Approval }

/** One-off effects the screen consumes once (snackbar, navigation). */
sealed interface InboxEffect {
    data class Problem(val problem: InboxProblem) : InboxEffect
    data class Open(val key: String) : InboxEffect
    /** A stop was accepted: the confirmation for [agentId] closes. */
    data class Stopped(val agentId: String) : InboxEffect
    /** A failed send was discarded: the screen offers "Undo" until it calls [InboxViewModel.commitDiscard]. */
    data class Discarded(val sendId: String) : InboxEffect
    /** An access request was answered from its row: the screen confirms in a snackbar (the row is gone). */
    data class AccessDecided(val allowed: Boolean, val host: String, val until: Long?) : InboxEffect
}

/** How long a discarded send stays recoverable when the screen never answers (it left before the snackbar ended). */
private const val DISCARD_UNDO_MS = 10_000L

/** How often the model is re-derived without a data change (approval expiry, room activity TTL). */
private const val MODEL_TICK_MS = 15_000L

/**
 * Every source of the Inbox as one flow ([buildInboxUi] input). [unread] is the process-wide ledger's
 * snapshot (it lives in the app graph, not the session).
 */
fun inboxSources(session: SessionGraph, unread: Flow<UnreadSnapshot>, clock: Clock = Clock.System): Flow<InboxSources> {
    val reads = combine(session.me.me, session.agents.snapshot, session.agents.portalDisabled, session.rooms.directory, session.approvals.snapshot) { me, agents, disabled, rooms, approvals ->
        InboxSources(me = me.data, agents = agents, portalDisabled = disabled, rooms = rooms, approvals = approvals)
    }
    val local = combine(session.outbox.snapshot, session.outbox.inFlight, session.starts.pendingStarts, session.accounts.accounts, unread) { outbox, inFlight, starts, accounts, ledger ->
        InboxSources(outbox = outbox, inFlight = inFlight, starts = starts, accounts = accounts, unread = ledger)
    }
    val live = combine(session.live.state, session.rooms.activity, tick(clock, MODEL_TICK_MS), session.search.recentRooms) { link, _, now, recent ->
        InboxSources(linkLive = link is LinkState.Live, roomWorking = session.rooms.workingByRoom(), now = now, recentRooms = recent)
    }
    return combine(reads, local, live) { r, l, v ->
        r.copy(outbox = l.outbox, inFlight = l.inFlight, starts = l.starts, accounts = l.accounts, unread = l.unread,
            linkLive = v.linkLive, roomWorking = v.roomWorking, now = v.now, recentRooms = v.recentRooms)
    }
}

/**
 * Sends hidden behind the "Undo" snackbar, per pairing. The navigation badge reads them too, so it drops a
 * discarded send at once instead of when the undo window ends (it lagged up to [DISCARD_UNDO_MS]).
 */
internal object InboxDiscards {
    private val sets = java.util.WeakHashMap<SessionGraph, MutableStateFlow<Set<String>>>()
    fun of(session: SessionGraph): MutableStateFlow<Set<String>> = synchronized(sets) { sets.getOrPut(session) { MutableStateFlow(emptySet()) } }
}

/**
 * The Agents badge: what in this list's Needs you this operator can act on (operator decision D-8). An agent waiting for
 * an answer counts only with `agent_portal.manage`; without it the row stays in Needs you, but the tab carries no count.
 * Access requests count at Hosts and sign-ins at Accounts, where they stand.
 */
fun inboxBadgeOf(state: InboxUiState): NavBadge {
    val count = chatNeeds(state).count { it !is NeedsYouItem.Agent || state.canAnswer }
    return if (count > 0) NavBadge.Count(count, StatusTone.Attention) else NavBadge.None
}

/**
 * The Inbox screen state and its actions. One instance per pairing in the activity's ViewModelStore: the
 * Inbox is composed both as the phone route and as the list pane of a two-pane window (see `InboxScope`).
 */
class InboxViewModel(private val session: SessionGraph, private val ledger: UnreadLedger?) : ViewModel() {
    /** Failed sends hidden behind an "Undo" snackbar, with the job that drops them for good. */
    private val discardState = MutableStateFlow<Map<String, Job>>(emptyMap())

    /** The same set, shared per pairing with the navigation badge ([inboxBadge]). */
    private val sharedDiscards = InboxDiscards.of(session)

    val state: StateFlow<InboxUiState> = combine(inboxSources(session, ledger?.snapshot ?: flowOf(UnreadSnapshot())), sharedDiscards) { sources, discarding ->
        sources.copy(discarding = discarding)
    }
        .map(::buildInboxUi)
        .distinctUntilChanged()
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), buildInboxUi(InboxSources(me = session.me.current, now = Clock.System.now())))

    private val actionState = MutableStateFlow<Map<String, ActionState>>(emptyMap())
    val actions: StateFlow<Map<String, ActionState>> = actionState.asStateFlow()

    /** Room push modes chosen here, until the next directory read reports them (`my_mode`). */
    private val modeState = MutableStateFlow<Map<String, RoomPushMode>>(emptyMap())
    val roomModes: StateFlow<Map<String, RoomPushMode>> = modeState.asStateFlow()

    /** Follow choices made here, shown at once until `/me.follows` reports them (or rolled back on failure). */
    private val followState = MutableStateFlow<Map<String, Boolean>>(emptyMap())
    val followOverrides: StateFlow<Map<String, Boolean>> = followState.asStateFlow()

    private val refreshingState = MutableStateFlow(false)
    val refreshing: StateFlow<Boolean> = refreshingState.asStateFlow()

    private val effectChannel = Channel<InboxEffect>(Channel.BUFFERED)
    val effects: Flow<InboxEffect> = effectChannel.receiveAsFlow()

    /** Idempotency keys of stop taps, kept for a retry after a lost answer. */
    private val stopKeys = mutableMapOf<String, String>()
    /** Idempotency keys of access decisions per request and decision, so a retry after a lost answer is a replay. */
    private val approvalKeys = mutableMapOf<String, String>()

    private fun setAction(key: String, value: ActionState?) = actionState.update { if (value == null) it - key else it + (key to value) }
    private fun running(key: String) = actionState.value[key] == ActionState.Running

    /**
     * Pull-to-refresh: re-reads every Inbox scope in parallel and returns when all answered (a
     * real refresh, not a timer). Without `/me` yet, `/me` is read first.
     */
    fun refresh() {
        if (refreshingState.value) return
        refreshingState.value = true
        viewModelScope.launch {
            try {
                if (session.me.current == null) session.me.refresh(RefreshReason.Pull)
                val me = session.me.current
                coroutineScope {
                    launch { session.agents.refresh(RefreshReason.Pull) }
                    if (me?.can(Capability.MESSAGING_READ) == true) launch { session.rooms.refresh(RefreshReason.Pull) }
                    if (me?.can(Capability.HOSTS_ACCESS) == true) launch { session.approvals.refresh(RefreshReason.Pull) }
                    if (me?.canAll(Capability.ADMIN_READ, Capability.AUTH_READ_METADATA) == true) launch { session.accounts.refresh(RefreshReason.Pull) }
                    if (me?.can(Capability.MESSAGING_READ) == true && session.search.recentRooms.value.data != null) launch { session.search.refreshRecent(RefreshReason.Pull) }
                }
            } finally { refreshingState.value = false }
        }
    }

    /** Recent opened (or a search reads it): its rooms are not part of the live list and are read when somebody asks for them. */
    fun openRecent() {
        viewModelScope.launch {
            session.me.me.first { it.data != null }
            session.search.refreshRecent(RefreshReason.Open)
        }
    }

    /** An inline choice (≤ 3) answers the agent's open question through the outbox (AN1). */
    fun answer(agent: AgentSession, choice: InlineChoice) {
        val key = "agent:${agent.id}"
        val prompt = answerPrompt(agent) ?: return
        if (running(key) || agent.id in state.value.answering) return
        setAction(key, ActionState.Running)
        viewModelScope.launch {
            when (val result = session.transcripts.answer(agent.id, prompt, choice.label, choice.value)) {
                is OutboxResult.Accepted -> { setAction(key, null); session.agents.refresh(RefreshReason.Action) }
                is OutboxResult.Rejected -> {
                    setAction(key, null)
                    // A definitive refusal becomes the "Not sent to X" row in Needs you (text, Edit, Discard); a snackbar
                    // would repeat it and cover the row's buttons. A transient failure stays queued and retried: say so.
                    if (result.kind != io.uggs.orchestrator.core.network.FailureKind.Definitive) effectChannel.trySend(InboxEffect.Problem(InboxProblem.Offline))
                }
                null -> setAction(key, null)
            }
        }
    }

    /**
     * "Allow for 8 hours" or "Deny" on an access request's row: the same call the approval sheet makes with its
     * default duration, the same key on a retry. A definitive answer (done, gone, already decided) removes the row
     * through the repository; a failure keeps it and says why.
     */
    fun decideAccess(request: io.uggs.orchestrator.core.model.AccessRequest, host: String, allow: Boolean, minutes: Int) {
        val key = "approval:${request.id}"
        if (running(key)) return
        setAction(key, ActionState.Running)
        val idempotency = approvalKeys.getOrPut("${request.id}:$allow") { Idempotency.newKey() }
        viewModelScope.launch {
            val answer = if (allow) session.approvals.approve(request.id, minutes, idempotency) else session.approvals.deny(request.id, idempotency)
            when {
                answer is ApiResult.Ok -> {
                    setAction(key, null)
                    effectChannel.trySend(InboxEffect.AccessDecided(allow, host, if (allow) io.uggs.orchestrator.core.time.epochMillis(answer.value.enabledUntil) ?: (Clock.System.now() + minutes * 60_000L) else null))
                }
                answer is ApiResult.Err && (answer.error is io.uggs.orchestrator.core.network.AppError.NotFound || answer.error is io.uggs.orchestrator.core.network.AppError.Conflict) -> setAction(key, null)
                else -> setAction(key, ActionState.Failed(InboxProblem.Approval))
            }
        }
    }

    /** "Mark read" without opening: the agent's replies through its reply cursor, or the room through its newest event. */
    fun markAgentRead(agent: AgentSession) {
        val cursor = agent.replyCursor ?: ledger?.latestCursor(agent.id) ?: return
        ledger?.markRead(agent.id, cursor)
        viewModelScope.launch { session.agents.refresh(RefreshReason.Action) }
    }

    fun markRoomRead(room: Room) {
        val through = roomReadThrough(room) ?: return
        viewModelScope.launch {
            if (!session.rooms.seen(room.id, through)) effectChannel.trySend(InboxEffect.Problem(InboxProblem.MarkRead))
        }
    }

    /**
     * Push for every reply of a direct chat (`follow`). Optimistic like the room mode: the switch moves at once,
     * `/me.follows` confirms it, and a refusal rolls it back with a snackbar.
     */
    fun setFollow(agentId: String, followed: Boolean) {
        val key = "follow:$agentId"
        if (running(key)) return
        setAction(key, ActionState.Running)
        followState.update { it + (agentId to followed) }
        viewModelScope.launch {
            val answer = session.agents.follow(agentId, followed)
            if (answer is ApiResult.Ok) session.me.refresh(RefreshReason.Action)
            else effectChannel.trySend(InboxEffect.Problem(InboxProblem.Follow))
            followState.update { it - agentId }
            setAction(key, null)
        }
    }

    fun setRoomMode(roomId: String, mode: RoomPushMode) {
        val previous = modeState.value[roomId]
        modeState.update { it + (roomId to mode) }
        viewModelScope.launch {
            when (val answer = session.rooms.setPushMode(roomId, mode)) {
                is ApiResult.Ok -> modeState.update { it + (roomId to answer.value) }
                is ApiResult.Err -> {
                    modeState.update { if (previous == null) it - roomId else it + (roomId to previous) }
                    effectChannel.trySend(InboxEffect.Problem(InboxProblem.RoomMode))
                }
            }
        }
    }

    /** Loads a room's push mode when the server did not report it with the directory. */
    fun loadRoomMode(roomId: String) {
        if (roomId in modeState.value) return
        viewModelScope.launch { session.rooms.loadPushMode(roomId)?.let { mode -> modeState.update { if (roomId in it) it else it + (roomId to mode) } } }
    }

    /** Stops an own daemon session (confirmed by the screen first). */
    fun stop(agent: AgentSession) {
        val key = "stop:${agent.id}"
        if (running(key)) return
        setAction(key, ActionState.Running)
        val idempotency = stopKeys.getOrPut(agent.id) { Idempotency.newKey() }
        viewModelScope.launch {
            when (val answer = session.starts.stop(agent.id, idempotency)) {
                is ApiResult.Ok -> {
                    stopKeys.remove(agent.id); setAction(key, null)
                    effectChannel.trySend(InboxEffect.Stopped(agent.id))
                    session.agents.refresh(RefreshReason.Action)
                }
                is ApiResult.Err -> {
                    if ((answer.error.httpStatus ?: 500) in 400..499) stopKeys.remove(agent.id)
                    // The confirmation stays open and shows the reason (no snackbar): Stop can be tried again there.
                    setAction(key, ActionState.Failed(InboxProblem.Stop))
                }
            }
        }
    }

    /** "Check again" on a start with an unknown outcome: resends the same `client_message_id`. */
    fun checkStart(clientMessageId: String) {
        val key = "start:$clientMessageId"
        if (running(key)) return
        setAction(key, ActionState.Running)
        viewModelScope.launch {
            when (val result = session.starts.checkAgain(clientMessageId)) {
                is StartResult.Started -> {
                    setAction(key, null)
                    session.agents.refresh(RefreshReason.Action)
                    result.response.sessionId?.takeIf { it.isNotBlank() }?.let { effectChannel.trySend(InboxEffect.Open(it)) }
                }
                is StartResult.Rejected -> { setAction(key, null); effectChannel.trySend(InboxEffect.Problem(InboxProblem.Start)) }
                is StartResult.Unknown -> setAction(key, ActionState.Failed(InboxProblem.Start))
                null -> setAction(key, null)
            }
        }
    }

    fun discardStart(clientMessageId: String) {
        setAction("start:$clientMessageId", null)
        viewModelScope.launch { session.starts.discard(clientMessageId) }
    }

    /** Forgets a failed stop when its confirmation is cancelled, so the next one starts clean. */
    fun clearStop(agentId: String) {
        val key = "stop:$agentId"
        if (actionState.value[key] is ActionState.Failed) setAction(key, null)
    }

    /**
     * "Discard" on a send the server refused for good: the row hides at once and the screen offers "Undo"
     * ([undoDiscard]); the entry is dropped from the outbox only by [commitDiscard] or after [DISCARD_UNDO_MS].
     */
    fun discardSend(sendId: String) {
        if (sendId in discardState.value) return
        val job = viewModelScope.launch { delay(DISCARD_UNDO_MS); commitDiscard(sendId) }
        discardState.update { it + (sendId to job) }
        sharedDiscards.update { it + sendId }
        effectChannel.trySend(InboxEffect.Discarded(sendId))
    }

    /** "Undo": the failed send is back in Needs you, unchanged. */
    fun undoDiscard(sendId: String) {
        val job = discardState.value[sendId] ?: return
        discardState.update { it - sendId }
        sharedDiscards.update { it - sendId }
        job.cancel()
    }

    /** The undo offer ended: the send is dropped from the outbox. */
    fun commitDiscard(sendId: String) {
        val job = discardState.value[sendId] ?: return
        viewModelScope.launch {
            session.outbox.discard(sendId)
            discardState.update { it - sendId }
            sharedDiscards.update { it - sendId }
            job.cancel()
        }
    }

    override fun onCleared() {
        // The undo timers die with this view model: their sends come back (rows and badge), never stay hidden.
        val pending = discardState.value.keys
        if (pending.isNotEmpty()) sharedDiscards.update { it - pending }
        effectChannel.close()
    }
}

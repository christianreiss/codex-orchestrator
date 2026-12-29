package io.uggs.orchestrator.feature.conversation

import android.content.Context
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.core.live.LinkState
import io.uggs.orchestrator.core.model.AgentsSnapshot
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.model.PromptChoice
import io.uggs.orchestrator.core.model.RoomPushMode
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.model.text
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.Endpoints
import io.uggs.orchestrator.core.network.FailureKind
import io.uggs.orchestrator.core.network.Idempotency
import io.uggs.orchestrator.core.time.Clock
import io.uggs.orchestrator.core.time.epochMillis
import io.uggs.orchestrator.data.LoadStatus
import io.uggs.orchestrator.data.RefreshReason
import io.uggs.orchestrator.data.Resource
import io.uggs.orchestrator.data.UnreadLedger
import io.uggs.orchestrator.data.attachments.Upload
import io.uggs.orchestrator.data.dictation.AudioRecorder
import io.uggs.orchestrator.data.dictation.DictationAvailability
import io.uggs.orchestrator.data.dictation.DictationClip
import io.uggs.orchestrator.data.dictation.DictationRepository
import io.uggs.orchestrator.data.dictation.DictationResult
import io.uggs.orchestrator.data.dictation.appendDictation
import io.uggs.orchestrator.data.outbox.OutboxOps
import io.uggs.orchestrator.data.outbox.OutboxResult
import io.uggs.orchestrator.data.outbox.OutboxSnapshot
import io.uggs.orchestrator.data.rooms.RoomTimeline
import io.uggs.orchestrator.data.transcript.Transcript
import io.uggs.orchestrator.domain.AgentTitle
import io.uggs.orchestrator.domain.MemberPresence
import io.uggs.orchestrator.domain.PlanApprovals
import io.uggs.orchestrator.domain.PlanBanner
import io.uggs.orchestrator.domain.RoomRecipients
import io.uggs.orchestrator.domain.TITLE_SEPARATOR
import io.uggs.orchestrator.domain.agentHost
import io.uggs.orchestrator.domain.agentState
import io.uggs.orchestrator.domain.agentTitle
import io.uggs.orchestrator.domain.canStopSession
import io.uggs.orchestrator.domain.forMembers
import io.uggs.orchestrator.domain.hostShortName
import io.uggs.orchestrator.domain.mergeDelivery
import io.uggs.orchestrator.domain.needsOperator
import io.uggs.orchestrator.domain.planBanner
import io.uggs.orchestrator.domain.planPromptId
import io.uggs.orchestrator.domain.receiptIndex
import io.uggs.orchestrator.domain.roomCounts
import io.uggs.orchestrator.domain.roomMemberPresence
import io.uggs.orchestrator.domain.roomPersonName
import io.uggs.orchestrator.domain.roomSeenThrough
import io.uggs.orchestrator.domain.serverDelivery
import io.uggs.orchestrator.domain.takesAnswer
import io.uggs.orchestrator.domain.timeline.MessageKey
import io.uggs.orchestrator.domain.timeline.ReplyAuthor
import io.uggs.orchestrator.domain.timeline.ReplyContent
import io.uggs.orchestrator.domain.timeline.ReplyPreview
import io.uggs.orchestrator.domain.timeline.TimelineItem
import io.uggs.orchestrator.domain.timeline.buildTimeline
import io.uggs.orchestrator.domain.timeline.portalTimelineEntries
import io.uggs.orchestrator.domain.timeline.replyPreview
import io.uggs.orchestrator.domain.timeline.roomTimelineEntries
import io.uggs.orchestrator.feature.inbox.presenceOf
import java.io.File
import java.util.UUID
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject

/** What the operator changed locally and the server has not reflected yet, plus running actions. */
private data class LocalState(
    val text: String = "",
    val replyTo: MessageKey? = null,
    val recipients: RoomRecipients = RoomRecipients.Share,
    /** Rooms: "Deliver during the current turn" as chosen here, kept for this room until changed; null: the fleet owner's is on, everybody else's off. */
    val immediate: Boolean? = null,
    /** Prompts answered here; the bar hides them until the snapshot drops them. */
    val answered: Set<String> = emptySet(),
    val answerBusy: Boolean = false,
    val resolvingNotices: Set<String> = emptySet(),
    val noticeErrors: Map<String, ConversationProblem> = emptyMap(),
    /** Important messages (event cursors) whose "Got it" is on its way, and those that failed. */
    val acknowledging: Set<Long> = emptySet(),
    val acknowledgeErrors: Map<Long, ConversationProblem> = emptyMap(),
    val planBusy: Boolean = false,
    val followOverride: Boolean? = null,
    val withdrawing: Set<String> = emptySet(),
    val loadingEarlier: Boolean = false,
    val dictation: DictationPhase = DictationPhase.Idle,
    val recordingSince: Long = 0,
    val clips: List<DictationClip> = emptyList(),
)

/** The state of a confirm dialog's action (Stop, End conference). */
sealed interface ConfirmState {
    data object Closed : ConfirmState
    data class Open(val busy: Boolean = false, val failed: Boolean = false) : ConfirmState
}

/** Everything the conversation reads, as one value. */
private data class Sources(
    val me: Me? = null,
    val agents: Resource<AgentsSnapshot> = Resource(),
    val transcript: Resource<Transcript> = Resource(),
    val room: RoomTimeline? = null,
    val outbox: OutboxSnapshot = OutboxSnapshot(),
    val inFlight: Set<String> = emptySet(),
    val linkLive: Boolean = false,
    val uploads: List<Upload> = emptyList(),
    val working: Set<String> = emptySet(),
    val availability: DictationAvailability = DictationAvailability.Unknown,
)

/** Of [prompts], those whose latest answer was refused for good. */
internal fun refusedAnswers(session: String, prompts: Set<String>, outbox: OutboxSnapshot): Set<String> = prompts.filterTo(mutableSetOf()) { id ->
    val path = Endpoints.answer(session, id)
    outbox.entries(session).lastOrNull { it.op == OutboxOps.ANSWER && it.path == path }?.failed == true
}

/**
 * One conversation, direct or room (one component, two adapters). The model opens the transcript
 * or room on creation and closes it when cleared; the screen reports what is visible ([visible], [markRead]).
 */
class ConversationViewModel(
    private val session: SessionGraph,
    val target: ConversationTarget,
    private val appContext: Context,
    private val ledger: UnreadLedger,
    private val dictation: DictationRepository,
    private val clock: Clock,
    private val newRecorder: () -> AudioRecorder,
) : ViewModel() {
    private val local = MutableStateFlow(LocalState())
    private val effects = Channel<ConversationEffect>(Channel.BUFFERED)
    val effect: Flow<ConversationEffect> = effects.receiveAsFlow()

    private val stopState = MutableStateFlow<ConfirmState>(ConfirmState.Closed)
    val stop: StateFlow<ConfirmState> = stopState
    private val endState = MutableStateFlow<ConfirmState>(ConfirmState.Closed)
    val endConference: StateFlow<ConfirmState> = endState
    private var stopKey: String? = null
    private var endKey: String? = null
    private val planApprovals = PlanApprovals()

    /** The read position when the conversation opened: the first-unread divider stays put while reading. */
    private var openedReadCursor: Long? = null
    private var openedReadAt: String? = null
    private var dividerKey: String? = null
    private var dividerFixed = false
    private var lastMarked: Long = 0
    private var lastSeen: String? = null

    private var recorder: AudioRecorder? = null
    private var recordingFile: File? = null
    private var dictationJob: Job? = null
    private var visibleJob: Job? = null

    private val sources: Flow<Sources> = run {
        val content: Flow<Pair<Resource<Transcript>, RoomTimeline?>> = when (target) {
            is ConversationTarget.Direct -> session.transcripts.transcript(target.sessionId).map { it to null }
            is ConversationTarget.Room -> session.rooms.timeline.map { tl -> Resource<Transcript>() to tl?.takeIf { it.roomId == target.roomId } }
        }
        val reads = combine(session.me.me, session.agents.snapshot, content) { me, agents, (transcript, room) ->
            Sources(me = me.data, agents = agents, transcript = transcript, room = room)
        }
        val workingFlow = if (target is ConversationTarget.Room) session.rooms.activity.map { session.rooms.activeActors(target.roomId).filter { it.state == "working" }.map { it.addressId }.toSet() } else flowOf(emptySet())
        val writes = combine(session.outbox.snapshot, session.outbox.inFlight, session.live.state, session.attachments.uploads, workingFlow) { outbox, inFlight, link, uploads, working ->
            Sources(outbox = outbox, inFlight = inFlight, linkLive = link is LinkState.Live, uploads = uploads[target.key].orEmpty(), working = working)
        }
        combine(reads, writes, dictation.availability) { r, w, availability ->
            r.copy(outbox = w.outbox, inFlight = w.inFlight, linkLive = w.linkLive, uploads = w.uploads, working = w.working, availability = availability)
        }
    }

    val ui: StateFlow<ConversationUi> = combine(sources, local) { s, l -> build(s, l) }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), ConversationUi(target))

    init {
        local.update { it.copy(clips = dictation.pendingClips()) }
        takeDraft()
        when (target) {
            is ConversationTarget.Direct -> {
                openedReadCursor = maxOf(ledger.readCursor(target.sessionId), session.agents.agent(target.sessionId)?.readCursor ?: 0)
                session.transcripts.open(target.sessionId)
                // The transcript reads only once `/me` granted it; apply the same `/me` the graph will apply.
                viewModelScope.launch {
                    session.me.me.mapNotNull { it.data }.distinctUntilChanged { a, b -> a.capabilities == b.capabilities }.collect { me ->
                        session.transcripts.applyMe(me)
                        if (Capability.PORTAL_TRANSCRIPT in me.capabilities) runCatching { session.transcripts.refresh(target.sessionId, RefreshReason.Open) }
                    }
                }
            }
            is ConversationTarget.Room -> {
                val known = session.rooms.directory.value.data?.rooms?.firstOrNull { it.id == target.roomId }
                openedReadAt = known?.readAt
                session.rooms.open(target.roomId, known)
                viewModelScope.launch {
                    session.me.me.mapNotNull { it.data }.distinctUntilChanged { a, b -> a.capabilities == b.capabilities }.collect { me ->
                        session.rooms.applyMe(me)
                        runCatching { session.rooms.sync(target.roomId) }
                        runCatching { session.rooms.loadPushMode(target.roomId) }
                    }
                }
            }
        }
        // An answer refused for good leaves the question open: its card comes back, beside the words that were not sent.
        if (target is ConversationTarget.Direct) viewModelScope.launch {
            session.outbox.snapshot.collect { outbox -> local.update { it.copy(answered = it.answered - refusedAnswers(target.sessionId, it.answered, outbox)) } }
        }
        // Drafts persist as the operator types (debounced by the outbox writer).
        viewModelScope.launch {
            local.map { it.text to it.replyTo }.distinctUntilChanged().collect { (text, reply) ->
                val replyId = when (reply) { is MessageKey.PortalEvent -> reply.cursor.toString(); is MessageKey.RoomEvent -> reply.id; else -> null }
                if (session.outbox.draft(target.key)?.let { it.text == text && it.replyTo == replyId } != true && (text.isNotEmpty() || session.outbox.draft(target.key) != null))
                    session.outbox.setDraft(target.key, text, replyId)
            }
        }
    }

    /** The stored draft into the field, with the message it answers. */
    private fun takeDraft() {
        val draft = session.outbox.draft(target.key) ?: return
        val reply = draft.replyTo?.let { id -> if (target is ConversationTarget.Room) MessageKey.RoomEvent(id) else id.toLongOrNull()?.let { MessageKey.PortalEvent(it) } }
        local.update { it.copy(text = draft.text, replyTo = reply) }
    }

    // ---- Building the screen ----

    private fun build(s: Sources, l: LocalState): ConversationUi = when (target) {
        is ConversationTarget.Direct -> buildDirect(target.sessionId, s, l)
        is ConversationTarget.Room -> buildRoom(target.roomId, s, l)
    }

    private fun capabilities(s: Sources): Set<String> = s.me?.capabilities?.toSet().orEmpty()

    private fun buildDirect(id: String, s: Sources, l: LocalState): ConversationUi {
        val caps = capabilities(s)
        val liveAgent = s.agents.data?.agents?.firstOrNull { it.id == id }
        val agent = liveAgent ?: session.transcripts.cachedAgents().firstOrNull { it.id == id }
        val fresh = s.agents.data != null && s.agents.status !is LoadStatus.Failed
        val now = clock.now()
        val transcript = s.transcript.data
        val events = transcript?.events.orEmpty()
        val localEvents = session.transcripts.localEvents(id, events, s.outbox)
        // The chat, its quotes and its field name the speaker, not the task: the launch name alone when there is one.
        val title = agent?.let { agentTitle(it) as? AgentTitle.Named }
        val speaker = title?.lead ?: title?.text
        val task = title?.lead?.let { title.text.removePrefix(it).removePrefix(TITLE_SEPARATOR).takeIf(String::isNotBlank) }
        val canWrite = Capability.PORTAL_MANAGE in caps
        val prompt = agent?.pendingPrompt?.takeIf { it.id.isNotBlank() && it.id !in l.answered }
        val items = buildTimeline(portalTimelineEntries(events + localEvents, agent?.notices.orEmpty(), prompt), pauses = true)

        val receipts = receiptIndex(events)
        val byCursor = events.associateBy { it.cursor }
        val latestOwn = latestOwnKey(items)
        val entriesById = s.outbox.entries(id).associateBy { it.id }
        val rows = mutableListOf<ConversationRow>()
        val newestReply = events.filter { it.type == "assistant_message" }.maxOfOrNull { it.cursor }
        for (item in items) rows += when (item) {
            is TimelineItem.Day -> ConversationRow.Day(item.date, item.key)
            is TimelineItem.Pause -> ConversationRow.Pause(item.time, item.key)
            is TimelineItem.StatusRun -> ConversationRow.Run(item.lines, runSummary(item.lines), item.key)
            is TimelineItem.Lifecycle -> ConversationRow.Lifecycle(item.line, item.key)
            is TimelineItem.Decision -> ConversationRow.Question(item.question, item.key)
            is TimelineItem.Bubble -> {
                val message = item.message
                val quote = (message.replyTo as? MessageKey.PortalEvent)?.let { replyPreview(events, it.cursor, speaker ?: "") }
                val delivery = if (!item.own || message.severity != null) null else {
                    val localEntry = message.localId?.let { entriesById[it] }
                    val event = (message.key as? MessageKey.PortalEvent)?.let { byCursor[it.cursor] }
                    val merged = mergeDelivery(message.messageId, event?.clientMessageId, transcript?.deliveries.orEmpty(),
                        localEntry?.let(session.outbox::localSend), receipts, agent, fresh, s.linkLive)
                    val isLatest = item.key == latestOwn
                    val shown = if (agent != null && agent.daemonSession && localEntry == null && isLatest) {
                        val server = listOfNotNull(message.messageId, event?.clientMessageId).firstNotNullOfOrNull { transcript?.deliveries?.get(it) }?.let(::serverDelivery)
                        val cursor = (message.key as? MessageKey.PortalEvent)?.cursor ?: 0
                        daemonDelivery(agent, server, newestReply != null && newestReply > cursor)
                    } else merged?.let { ShownDelivery(it) }
                    shown?.let {
                        DeliveryUi.Direct(it, showsWord(it, isLatest), deliveryActions(it, localEntry?.id, message.messageId, canWrite),
                            localEntry?.id, message.messageId, speaker, busy = message.messageId in l.withdrawing)
                    }
                }
                ConversationRow.Bubble(message, item.own, item.startsGroup, item.endsGroup, null, agent?.engine, quote, delivery, item.key)
            }
        }
        // The divider is fixed at the first build with content, so it does not move while reading.
        if (!dividerFixed && events.isNotEmpty() && transcript?.fromCache == false) {
            dividerFixed = true
            dividerKey = firstUnreadKey(items, openedReadCursor, null)
        }
        val withDivider = insertDivider(rows, dividerKey)

        val hidden = s.me != null && Capability.PORTAL_TRANSCRIPT !in caps
        val error = s.transcript.error
        val gone = (error?.httpStatus in setOf(403, 404, 410) && events.isEmpty()) ||
            (fresh && s.agents.data?.agents?.none { it.id == id } == true && events.isEmpty() && transcript != null && !s.transcript.isLoading)
        val body = when {
            hidden -> BodyState.Hidden
            gone -> BodyState.Unavailable
            transcript != null -> BodyState.Ready
            error != null -> BodyState.Failed(error)
            else -> BodyState.Loading
        }
        val banner = planBanner(agent, caps, fresh, busy = l.planBusy)
        val block = directComposerBlock(agent, caps)
        val decision = prompt?.let { p ->
            val choices = p.choices.ifEmpty { p.options.map { PromptChoice(it, it) } }
            DecisionUi(p.id, p.question?.takeIf { it.isNotBlank() } ?: "", choices,
                typed = block == null && (choices.isEmpty() || p.answerMode == null || p.answerMode == "text" || p.answerMode == "both"),
                ready = canWrite && takesAnswer(agent),
                askedAt = epochMillis(p.createdAt),
                busy = l.answerBusy,
                plan = planState(banner, l))
        } ?: if (banner != PlanBanner.HIDDEN) DecisionUi("", "", emptyList(), typed = false, plan = planState(banner, l)) else null

        val header = ConversationHeader(
            title = speaker,
            task = task,
            shortId = (agent?.let(::agentTitle) as? AgentTitle.Session)?.shortId,
            engine = agent?.engine,
            presence = agent?.let { presenceOf(agentState(it, now)) },
            status = agent?.let { headerStatus(it, now) },
            // Answered here: the head drops the question at once, as the card does, although the snapshot still lists it.
            needs = agent?.takeUnless { it.pendingPrompt?.id in l.answered }?.let(::needsOperator)?.kind,
            host = hostShortName(agentHost(agent)),
            agent = agent,
            followed = l.followOverride ?: s.me?.follows?.contains(id),
            canFollow = Capability.PORTAL_READ in caps && s.me != null,
            canStop = canStopSession(agent, (s.me?.remoteStopProtocol ?: 0) >= 1, caps, fresh),
        )
        val replyPreview = (l.replyTo as? MessageKey.PortalEvent)?.let { replyPreview(events, it.cursor, speaker ?: "") }
        val composer = ComposerUi(
            text = l.text, replyTo = l.replyTo, replyPreview = replyPreview,
            answering = decision?.typed == true && decision.promptId.isNotBlank(), name = speaker,
            block = block, uploads = s.uploads,
            dictation = DictationUi(s.availability, l.dictation, l.recordingSince, l.clips),
        )
        val newestKey = withDivider.lastOrNull { it is ConversationRow.Bubble && !it.own }?.key
        return ConversationUi(target, header, withDivider, body, transcript?.fromCache == true, error.takeIf { transcript != null },
            decision, composer, firstUnreadKey = dividerKey, newestReplyKey = newestKey,
            openNoticeIds = if (fresh && canWrite && !hidden) liveAgent?.notices.orEmpty().mapNotNull { it.id }.toSet() else emptySet(),
            resolvingNotices = l.resolvingNotices, noticeErrors = l.noticeErrors,
            canAcknowledge = fresh && canWrite && !hidden, acknowledging = l.acknowledging, acknowledgeErrors = l.acknowledgeErrors)
    }

    private fun planState(banner: PlanBanner, l: LocalState) = when {
        banner == PlanBanner.HIDDEN -> PlanState.Hidden
        l.planBusy -> PlanState.Busy
        banner == PlanBanner.READY -> PlanState.Ready
        else -> PlanState.Waiting
    }

    private fun buildRoom(roomId: String, s: Sources, l: LocalState): ConversationUi {
        val caps = capabilities(s)
        val tl = s.room
        val room = tl?.room ?: session.rooms.directory.value.data?.rooms?.firstOrNull { it.id == roomId }
        val events = tl?.events.orEmpty()
        val all = events + session.rooms.localEvents(roomId, s.outbox)
        val items = buildTimeline(roomTimelineEntries(all, session.rooms.protocols.actor))
        val latestOwn = latestOwnKey(items)
        val byId = all.associateBy { it.str("id") }
        val members = room?.members.orEmpty()
        val agents = s.agents.data?.agents
        val names = members.associate { it.id to roomPersonName(it) }
        val canWrite = Capability.MESSAGING_MANAGE in caps && Capability.MESSAGING_CONTENT in caps
        val entriesById = s.outbox.entries(ConversationTarget.ROOM_PREFIX + roomId).associateBy { it.id }
        val rows = mutableListOf<ConversationRow>()
        for (item in items) rows += when (item) {
            is TimelineItem.Day -> ConversationRow.Day(item.date, item.key)
            is TimelineItem.Pause -> ConversationRow.Pause(item.time, item.key)
            is TimelineItem.StatusRun -> ConversationRow.Run(item.lines, runSummary(item.lines), item.key)
            is TimelineItem.Lifecycle -> ConversationRow.Lifecycle(item.line, item.key)
            is TimelineItem.Decision -> ConversationRow.Question(item.question, item.key)
            is TimelineItem.Bubble -> {
                val message = item.message
                val quote = (message.replyTo as? MessageKey.RoomEvent)?.let { roomQuote(byId[it.id], it.id) }
                val author = if (item.own || !item.startsGroup) null else
                    roomActorMember(message.author.id)?.let { names[it] } ?: message.author.name?.takeIf { it.isNotBlank() && it != "null" }
                val engine = roomActorMember(message.author.id)?.let { id -> members.firstOrNull { it.id == id }?.engine }
                val latest = item.key == latestOwn
                val delivery = if (!item.own) null else {
                    val localEntry = message.localId?.let { entriesById[it] }
                    if (localEntry != null) {
                        val localSend = session.outbox.localSend(localEntry)
                        mergeDelivery(localEntry.id, null, emptyMap(), localSend, emptyMap(), null, false, s.linkLive)?.let { status ->
                            val shown = ShownDelivery(status)
                            DeliveryUi.Direct(shown, showsWord(shown, latest), deliveryActions(shown, localEntry.id, null, canWrite), localEntry.id, null, null)
                        }
                    } else {
                        val event = byId[(message.key as? MessageKey.RoomEvent)?.id]
                        event?.let { roomAsk(it, all, members, s.working) }?.let { DeliveryUi.RoomAskUi(it, latest) }
                    }
                }
                ConversationRow.Bubble(message, item.own, item.startsGroup, item.endsGroup, author, engine, quote, delivery, item.key)
            }
        }
        val workingNames = members.filter { it.id in s.working }.map { roomPersonName(it) ?: "" }
        if (workingNames.isNotEmpty()) rows += ConversationRow.Working(workingNames)

        if (!dividerFixed && events.isNotEmpty() && tl?.fromCache == false) {
            dividerFixed = true
            dividerKey = if (openedReadAt != null) firstUnreadKey(items, null, openedReadAt) else null
        }
        val withDivider = insertDivider(rows, dividerKey)

        val error = tl?.error
        val hidden = s.me != null && Capability.MESSAGING_CONTENT !in caps
        val body = when {
            hidden -> BodyState.Hidden
            error?.httpStatus in setOf(403, 404, 410) -> BodyState.Unavailable
            tl != null && (tl.syncs > 0 || tl.events.isNotEmpty()) -> BodyState.Ready
            error != null -> BodyState.Failed(error)
            else -> BodyState.Loading
        }
        val memberUi = members.filter { it.engine != "server" }.map { member ->
            val sessionId = member.sessionId?.takeIf { it.isNotBlank() }
            // "Open chat" opens the member's own conversation card, which may be keyed by its Portal session.
            val openId = sessionId?.let { sid -> agents?.firstOrNull { it.id == sid || it.portalSessionId == sid }?.id }
            // The header counts what the server calls reachable; a reachable member the overview does not list
            // (another operator's view, a lagging card) is available, not offline, so the two never contradict.
            val presence = when {
                member.id in s.working -> MemberPresence.Working
                else -> roomMemberPresence(member, agents).let { if (it == MemberPresence.Offline && member.reachable && openId == null) MemberPresence.Available else it }
            }
            MemberUi(member.id, roomPersonName(member), member.engine, presence, openId,
                openable = openId != null && Capability.PORTAL_READ in caps)
        }
        val counts = room?.let { roomCounts(it, s.working.size.takeIf { n -> n > 0 }) }
        val header = ConversationHeader(
            title = room?.title?.takeIf { it.isNotBlank() },
            host = null,
            room = room,
            roomCounts = counts,
            members = memberUi,
            pushMode = tl?.pushMode,
            pushModes = session.rooms.protocols.notifications,
            canEndConference = room?.status == "open" && Capability.MESSAGING_MANAGE in caps,
        )
        val recipients = l.recipients.forMembers(members).let { if (l.recipients is RoomRecipients.Members && it == RoomRecipients.Share) l.recipients else it }
        val composer = ComposerUi(
            text = l.text, replyTo = l.replyTo, replyPreview = (l.replyTo as? MessageKey.RoomEvent)?.let { roomQuote(byId[it.id], it.id) },
            block = roomComposerBlock(room, caps), uploads = s.uploads,
            recipients = recipients, recipientsWarning = nobodyAddressedOnline(l.recipients, members),
            immediate = now(l), timingAvailable = session.rooms.protocols.sendTiming,
            dictation = DictationUi(s.availability, l.dictation, l.recordingSince, l.clips),
        )
        val newestKey = withDivider.lastOrNull { it is ConversationRow.Bubble && !it.own }?.key
        return ConversationUi(target, header, withDivider, body, tl?.fromCache == true, error.takeIf { body == BodyState.Ready },
            null, composer, earlier = tl?.nextBefore != null, loadingEarlier = l.loadingEarlier || (tl?.loading == true && l.loadingEarlier),
            firstUnreadKey = dividerKey, newestReplyKey = newestKey)
    }

    private fun roomQuote(event: JsonObject?, id: String): ReplyPreview {
        event ?: return ReplyPreview(ReplyAuthor.Earlier, ReplyContent.Unavailable)
        val actor = event.text("actor")
        val author = when {
            io.uggs.orchestrator.domain.isOwnRoomActor(actor, session.rooms.protocols.actor) -> ReplyAuthor.You
            else -> ReplyAuthor.Agent(event.text("name") ?: "")
        }
        val text = event.str("content").orEmpty().trim()
        val count = (event["attachments"] as? kotlinx.serialization.json.JsonArray)?.size ?: 0
        return ReplyPreview(author, when {
            text.isNotEmpty() -> ReplyContent.Text(text)
            count > 0 -> ReplyContent.Attachments(count)
            else -> ReplyContent.Message
        })
    }

    private fun insertDivider(rows: List<ConversationRow>, key: String?): List<ConversationRow> {
        if (key == null) return rows
        val index = rows.indexOfFirst { it.key == key }
        if (index < 0) return rows
        // Above a day separator directly before it, the divider reads better after the date.
        return rows.toMutableList().apply { add(index, ConversationRow.UnreadDivider()) }
    }

    // ---- Reading ----

    /** The screen is on screen ([shown]) or left: the server suppresses pushes for it while shown (renewed, it expires after 45 s). */
    fun visible(shown: Boolean) {
        visibleJob?.cancel()
        if (!shown) {
            visibleJob = session.scope.launch { session.me.setVisibleConversation(null) }
            return
        }
        val id = when (target) { is ConversationTarget.Direct -> target.sessionId; is ConversationTarget.Room -> target.roomId }
        visibleJob = viewModelScope.launch {
            while (isActive) {
                session.me.setVisibleConversation(id)
                delay(VISIBLE_RENEW_MS)
            }
        }
    }

    /** The newest reply is on screen: mark it read (never without content permission). */
    fun markRead() {
        val state = ui.value
        if (state.body != BodyState.Ready) return
        when (target) {
            is ConversationTarget.Direct -> {
                val events = session.transcripts.transcript(target.sessionId).value.data?.events ?: return
                val newest = newestReplyCursor(events)
                if (newest > lastMarked) { lastMarked = newest; ledger.markRead(target.sessionId, newest) }
            }
            is ConversationTarget.Room -> {
                val events = session.rooms.timeline.value?.takeIf { it.roomId == target.roomId }?.events ?: return
                val through = roomSeenThrough(events) ?: return
                if (through == lastSeen) return
                lastSeen = through
                viewModelScope.launch { if (!session.rooms.seen(target.roomId, through)) lastSeen = null }
            }
        }
    }

    fun refresh() {
        viewModelScope.launch {
            when (target) {
                is ConversationTarget.Direct -> runCatching { session.transcripts.refresh(target.sessionId, RefreshReason.Pull) }
                is ConversationTarget.Room -> runCatching { session.rooms.sync(target.roomId) }
            }
        }
    }

    fun loadEarlier() {
        if (target !is ConversationTarget.Room || local.value.loadingEarlier) return
        local.update { it.copy(loadingEarlier = true) }
        viewModelScope.launch {
            try { session.rooms.older() } catch (_: Exception) { effects.trySend(ConversationEffect.Problem(ConversationProblem.Generic)) }
            finally { local.update { it.copy(loadingEarlier = false) } }
        }
    }

    // ---- Composer ----

    fun setText(text: String) = local.update { it.copy(text = text) }
    fun replyTo(key: MessageKey?) = local.update { it.copy(replyTo = key) }
    fun setRecipients(recipients: RoomRecipients) = local.update { it.copy(recipients = recipients) }
    fun setImmediate(on: Boolean) = local.update { it.copy(immediate = on) }
    private fun now(state: LocalState): Boolean = state.immediate ?: session.rooms.protocols.owner

    /** Sends the composer; while a question takes typed answers, the text answers it. True when something went out. */
    fun send(): Boolean {
        val state = ui.value
        val composer = state.composer
        if (!composer.canSend) return false
        val text = composer.text.trim()
        val ids = session.attachments.readyIds(target.key) ?: return false
        val reply = local.value.replyTo
        val answering = composer.answering
        val decision = state.decision
        local.update { it.copy(text = "", replyTo = null) }
        // The ids are frozen into the message body now; the local copies are no longer needed.
        val files = composer.uploads.map { it.file }
        session.attachments.drop(target.key, ids)
        files.forEach { it.delete() }
        viewModelScope.launch {
            when (target) {
                is ConversationTarget.Direct -> {
                    val agent = session.agents.agent(target.sessionId)
                    val prompt = agent?.pendingPrompt
                    val quoted = (reply as? MessageKey.PortalEvent)?.cursor
                    // Words to a busy agent go as a message (see [takesAnswer]); files alone answer nothing.
                    if (answering && text.isNotEmpty() && decision != null && prompt != null && prompt.id == decision.promptId && takesAnswer(agent)) {
                        local.update { it.copy(answered = it.answered + prompt.id) }
                        session.transcripts.answer(target.sessionId, prompt, text, null, ids, quoted)
                    } else session.transcripts.send(target.sessionId, text, ids, quoted)
                    session.outbox.setDraft(target.key, local.value.text, null)
                }
                is ConversationTarget.Room -> session.rooms.send(target.roomId, text, ids, local.value.recipients, (reply as? MessageKey.RoomEvent)?.id, now(local.value))
            }
        }
        return true
    }

    /** A choice button of the decision bar. */
    fun choose(choice: PromptChoice) {
        val id = (target as? ConversationTarget.Direct)?.sessionId ?: return
        val prompt = session.agents.agent(id)?.pendingPrompt ?: return
        if (local.value.answerBusy) return
        local.update { it.copy(answerBusy = true) }
        viewModelScope.launch {
            val result = session.transcripts.answer(id, prompt, choice.label, if (prompt.choices.isNotEmpty()) choice.value else null)
            val refused = result == null || (result is OutboxResult.Rejected && result.kind == FailureKind.Definitive)
            local.update { it.copy(answerBusy = false, answered = if (refused) it.answered else it.answered + prompt.id) }
            if (result == null) effects.trySend(ConversationEffect.Problem(ConversationProblem.Answer))
        }
    }

    fun resolveNotice(noticeId: String) {
        val id = (target as? ConversationTarget.Direct)?.sessionId ?: return
        if (noticeId !in ui.value.openNoticeIds || noticeId in local.value.resolvingNotices) return
        // A notice can be resolved once. Reopening the chat after a lost response must retry the same event.
        val key = UUID.nameUUIDFromBytes("resolve-notice:$noticeId".toByteArray(Charsets.UTF_8)).toString()
        local.update { it.copy(resolvingNotices = it.resolvingNotices + noticeId, noticeErrors = it.noticeErrors - noticeId) }
        viewModelScope.launch {
            try {
                when (val result = session.agents.resolveNotice(id, noticeId, key)) {
                    is ApiResult.Ok -> {
                        session.agents.refresh(RefreshReason.Action)
                        session.transcripts.refresh(id, RefreshReason.Action)
                    }
                    is ApiResult.Err -> {
                        val problem = problemOf(result.error, ConversationProblem.ResolveNotice)
                        local.update { it.copy(noticeErrors = it.noticeErrors + (noticeId to problem)) }
                    }
                }
            } finally {
                local.update { it.copy(resolvingNotices = it.resolvingNotices - noticeId) }
            }
        }
    }

    /** "Got it" on an important message: it then reads like any other, on every device. */
    fun acknowledgeImportant(cursor: Long) {
        val id = (target as? ConversationTarget.Direct)?.sessionId ?: return
        if (cursor <= 0 || !ui.value.canAcknowledge || cursor in local.value.acknowledging) return
        // One receipt per message: a retry after a lost response repeats the same key.
        val key = UUID.nameUUIDFromBytes("important-ack:$cursor".toByteArray(Charsets.UTF_8)).toString()
        local.update { it.copy(acknowledging = it.acknowledging + cursor, acknowledgeErrors = it.acknowledgeErrors - cursor) }
        viewModelScope.launch {
            try {
                when (val result = session.agents.acknowledgeImportant(id, cursor, key)) {
                    is ApiResult.Ok -> session.transcripts.refresh(id, RefreshReason.Action)
                    is ApiResult.Err -> {
                        val problem = problemOf(result.error, ConversationProblem.Acknowledge)
                        local.update { it.copy(acknowledgeErrors = it.acknowledgeErrors + (cursor to problem)) }
                    }
                }
            } finally {
                local.update { it.copy(acknowledging = it.acknowledging - cursor) }
            }
        }
    }

    fun approvePlan() {
        val id = (target as? ConversationTarget.Direct)?.sessionId ?: return
        if (local.value.planBusy) return
        local.update { it.copy(planBusy = true) }
        viewModelScope.launch {
            val agent = session.agents.agent(id)
            val result = session.starts.approvePlan(id, planApprovals.idFor(id), planPromptId(agent))
            when (result) {
                is ApiResult.Ok -> { planApprovals.done(id); runCatching { session.agents.refresh(RefreshReason.Action) } }
                is ApiResult.Err -> { planApprovals.settle(id, result.error.httpStatus); effects.trySend(ConversationEffect.Problem(problemOf(result.error, ConversationProblem.Plan))) }
            }
            local.update { it.copy(planBusy = false) }
        }
    }

    // ---- Delivery actions ----

    fun withdraw(messageId: String) {
        val id = (target as? ConversationTarget.Direct)?.sessionId ?: return
        if (messageId in local.value.withdrawing) return
        local.update { it.copy(withdrawing = it.withdrawing + messageId) }
        viewModelScope.launch {
            val result = session.transcripts.withdraw(id, messageId)
            local.update { it.copy(withdrawing = it.withdrawing - messageId) }
            if (result !is OutboxResult.Accepted) effects.trySend(ConversationEffect.Problem(ConversationProblem.Withdraw))
        }
    }

    fun retry(localId: String) {
        viewModelScope.launch {
            when (target) {
                is ConversationTarget.Direct -> session.transcripts.retry(localId)
                is ConversationTarget.Room -> session.rooms.retry(localId)
            }
        }
    }

    /** "Edit" puts the text back into the composer; "Discard" drops it. */
    fun discard(localId: String, edit: Boolean) {
        viewModelScope.launch {
            when (target) {
                is ConversationTarget.Direct -> session.transcripts.discard(localId, restoreDraft = edit)
                is ConversationTarget.Room -> session.rooms.discard(localId, restoreDraft = edit)
            }
            if (edit && local.value.text.isBlank()) takeDraft()
        }
    }

    // ---- Header actions ----

    fun setFollow(followed: Boolean) {
        val id = (target as? ConversationTarget.Direct)?.sessionId ?: return
        val before = local.value.followOverride
        local.update { it.copy(followOverride = followed) }
        viewModelScope.launch {
            when (val result = session.transcripts.follow(id, followed)) {
                is ApiResult.Ok -> { local.update { it.copy(followOverride = result.value) }; runCatching { session.me.refresh(RefreshReason.Action) } }
                is ApiResult.Err -> { local.update { it.copy(followOverride = before) }; effects.trySend(ConversationEffect.Problem(problemOf(result.error, ConversationProblem.Follow))) }
            }
        }
    }

    fun setPushMode(mode: RoomPushMode) {
        val roomId = (target as? ConversationTarget.Room)?.roomId ?: return
        viewModelScope.launch {
            val result = session.rooms.setPushMode(roomId, mode)
            if (result is ApiResult.Err) effects.trySend(ConversationEffect.Problem(problemOf(result.error, ConversationProblem.PushMode)))
        }
    }

    fun askStop() { stopState.value = ConfirmState.Open() }
    fun dismissStop() { if ((stopState.value as? ConfirmState.Open)?.busy != true) stopState.value = ConfirmState.Closed }

    /** Stops the remote session; the key is kept for a retry after a lost answer. */
    fun confirmStop(onDone: () -> Unit = {}) {
        val id = (target as? ConversationTarget.Direct)?.sessionId ?: return
        val key = stopKey ?: Idempotency.newKey().also { stopKey = it }
        stopState.value = ConfirmState.Open(busy = true)
        viewModelScope.launch {
            when (val result = session.starts.stop(id, key)) {
                is ApiResult.Ok -> { stopKey = null; stopState.value = ConfirmState.Closed; runCatching { session.agents.refresh(RefreshReason.Action) }; onDone() }
                is ApiResult.Err -> {
                    if ((result.error.httpStatus ?: 500) < 500) stopKey = null
                    stopState.value = ConfirmState.Open(failed = true)
                }
            }
        }
    }

    fun askEndConference() { endState.value = ConfirmState.Open() }
    fun dismissEndConference() { if ((endState.value as? ConfirmState.Open)?.busy != true) endState.value = ConfirmState.Closed }

    fun confirmEndConference() {
        val roomId = (target as? ConversationTarget.Room)?.roomId ?: return
        val key = endKey ?: Idempotency.newKey().also { endKey = it }
        endState.value = ConfirmState.Open(busy = true)
        viewModelScope.launch {
            when (val result = session.rooms.closeRoom(roomId, key)) {
                is ApiResult.Ok -> {
                    endKey = null; endState.value = ConfirmState.Closed
                    runCatching { session.rooms.refresh(RefreshReason.Action, setOf(roomId)) }
                    runCatching { session.rooms.sync(roomId) }
                }
                is ApiResult.Err -> {
                    if ((result.error.httpStatus ?: 500) < 500) endKey = null
                    endState.value = ConfirmState.Open(failed = true)
                }
            }
        }
    }

    // ---- Attachments ----

    fun attach(file: File, name: String, mime: String) {
        viewModelScope.launch {
            session.attachments.add(target.key, file, name, mime)?.let { effects.trySend(ConversationEffect.AttachRefused(it)) }
        }
    }

    /** A picked file could not be read, or a permission was refused: explain in a snackbar. */
    fun notify(effect: ConversationEffect) { effects.trySend(effect) }

    fun retryUpload(id: String) = session.attachments.retry(target.key, id)
    fun removeUpload(id: String) = session.attachments.remove(target.key, id)

    // ---- Dictation ----

    /** The mic was tapped (permission granted). Probes when unknown, then records or explains. */
    fun startDictation() {
        if (local.value.dictation != DictationPhase.Idle) return
        dictationJob = viewModelScope.launch {
            local.update { it.copy(dictation = DictationPhase.Checking) }
            val availability = if (dictation.availability.value == DictationAvailability.Available) DictationAvailability.Available else dictation.check()
            when (availability) {
                DictationAvailability.HomeNetworkOnly, DictationAvailability.Unknown, DictationAvailability.NotConfigured -> {
                    local.update { it.copy(dictation = DictationPhase.Idle) }
                    effects.trySend(ConversationEffect.DictationOffNetwork)
                }
                DictationAvailability.Busy -> {
                    local.update { it.copy(dictation = DictationPhase.Idle) }
                    effects.trySend(ConversationEffect.DictationBusy)
                }
                DictationAvailability.Available -> beginRecording()
            }
        }
    }

    /** The mic was tapped while the service is known to be out of reach: explain, never record. */
    fun explainDictation() {
        effects.trySend(if (dictation.availability.value == DictationAvailability.Busy) ConversationEffect.DictationBusy else ConversationEffect.DictationOffNetwork)
        // A later tap probes again (the network may have changed without a callback, e.g. a VPN).
        viewModelScope.launch { dictation.check(force = true) }
    }

    private fun beginRecording() {
        val file = File(appContext.cacheDir, "${io.uggs.orchestrator.app.AppGraph.DICTATION_RECORDING_PREFIX}${java.util.UUID.randomUUID()}.m4a")
        val r = newRecorder()
        try {
            r.start(file)
        } catch (e: Exception) {
            r.cancel()
            local.update { it.copy(dictation = DictationPhase.Idle) }
            effects.trySend(ConversationEffect.Problem(ConversationProblem.Dictation))
            return
        }
        recorder = r; recordingFile = file
        local.update { it.copy(dictation = DictationPhase.Recording, recordingSince = clock.elapsed()) }
        // The service takes at most this long; the recording stops and goes on by itself.
        dictationJob = viewModelScope.launch {
            delay(io.uggs.orchestrator.data.dictation.DictationConfig.MAX_MS.toLong())
            if (local.value.dictation == DictationPhase.Recording) finishDictation()
        }
    }

    fun level(): Float = recorder?.level() ?: 0f

    fun cancelDictation() {
        dictationJob?.cancel()
        recorder?.cancel(); recorder = null
        recordingFile?.delete(); recordingFile = null
        local.update { it.copy(dictation = DictationPhase.Idle) }
    }

    /** "Stop & insert": the recording goes to the service; the text joins the draft. */
    fun finishDictation() {
        val r = recorder ?: return
        recorder = null
        val file = r.stop()
        recordingFile = null
        if (file == null) { local.update { it.copy(dictation = DictationPhase.Idle) }; effects.trySend(ConversationEffect.DictationNoSpeech); return }
        local.update { it.copy(dictation = DictationPhase.Transcribing) }
        dictationJob = viewModelScope.launch { handle(dictation.transcribe(file)) }
    }

    fun retryClip(clip: DictationClip) {
        if (local.value.dictation != DictationPhase.Idle) return
        local.update { it.copy(dictation = DictationPhase.Transcribing, clips = it.clips.filterNot { c -> c.key == clip.key }) }
        dictationJob = viewModelScope.launch { handle(dictation.retry(clip)) }
    }

    fun discardClip(clip: DictationClip) {
        dictation.discard(clip)
        local.update { it.copy(clips = it.clips.filterNot { c -> c.key == clip.key }) }
    }

    private fun handle(result: DictationResult) {
        when (result) {
            is DictationResult.Text -> local.update { it.copy(dictation = DictationPhase.Idle, text = appendDictation(it.text, result.text)) }
            DictationResult.NoSpeech -> { local.update { it.copy(dictation = DictationPhase.Idle) }; effects.trySend(ConversationEffect.DictationNoSpeech) }
            is DictationResult.Kept -> local.update { s -> s.copy(dictation = DictationPhase.Idle, clips = (s.clips.filterNot { it.key == result.clip.key } + result.clip)) }
        }
    }

    // ---- Lifecycle ----

    private fun problemOf(error: AppError, fallback: ConversationProblem) = if (error == AppError.Offline || error == AppError.Timeout) ConversationProblem.Offline else fallback

    override fun onCleared() {
        recorder?.cancel(); recorder = null; recordingFile?.delete()
        visibleJob?.cancel()
        when (target) {
            is ConversationTarget.Direct -> session.transcripts.close(target.sessionId)
            is ConversationTarget.Room -> session.rooms.close(target.roomId)
        }
    }

    companion object {
        /** The server forgets the visible conversation after 45 s; renew well before. */
        const val VISIBLE_RENEW_MS = 30_000L
    }
}

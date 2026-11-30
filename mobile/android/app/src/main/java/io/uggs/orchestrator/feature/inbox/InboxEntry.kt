package io.uggs.orchestrator.feature.inbox

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.ExtendedFloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.OrchestratorApp
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.data.UnreadSnapshot
import io.uggs.orchestrator.data.outbox.ConversationKeys
import io.uggs.orchestrator.domain.DeliveryKind
import io.uggs.orchestrator.domain.InboxEntry as InboxRowEntry
import io.uggs.orchestrator.domain.NeedsYouItem
import io.uggs.orchestrator.domain.PendingStartInfo
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.navigation.NavBadge
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppScaffold
import io.uggs.orchestrator.ui.components.ConfirmDialog
import io.uggs.orchestrator.ui.components.EmptyState
import io.uggs.orchestrator.ui.components.InlineError
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.SectionHeader
import io.uggs.orchestrator.ui.components.SkeletonList
import io.uggs.orchestrator.ui.components.StateAction
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.components.contentWidth
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.rememberHaptics
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.Date

/**
 * The Inbox list (PLAN §1.4 Inbox): Needs you, Working, Ready. [selectedKey] is the conversation open in
 * the detail pane of a two-pane window (null on phones and when none is open); the list highlights it.
 * [canStart] shows "Start agent": the FAB, or an app bar action at large text.
 */
@Composable
fun InboxEntry(session: SessionGraph, nav: AppNavigator, selectedKey: String?, canStart: Boolean, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val ledger = remember(context) { (context.applicationContext as? OrchestratorApp)?.graph?.unread }
    // The activity's ViewModelStore (InboxScope) holds one Inbox per pairing for both places it is composed.
    val vm: InboxViewModel = viewModel(key = "inbox:" + session.connection.owner) { InboxViewModel(session, ledger) }
    val state by vm.state.collectAsStateWithLifecycle()
    val actions by vm.actions.collectAsStateWithLifecycle()
    val modes by vm.roomModes.collectAsStateWithLifecycle()
    val followOverrides by vm.followOverrides.collectAsStateWithLifecycle()
    val haptics = rememberHaptics()
    val refreshing by vm.refreshing.collectAsStateWithLifecycle()
    val snackbar = remember { SnackbarHostState() }
    val listState = rememberLazyListState()
    val scope = rememberCoroutineScope()
    val currentNav by rememberUpdatedState(nav)
    val problems = problemTexts()
    val discarded = stringResource(R.string.inbox_discarded)
    val undo = stringResource(R.string.inbox_undo)

    // The long-press sheet and the stop confirmation name a conversation; what they show is read from the
    // current state on every composition (never a value captured earlier).
    var quickKey by rememberSaveable { mutableStateOf<String?>(null) }
    var stopKey by rememberSaveable { mutableStateOf<String?>(null) }

    LaunchedEffect(vm) {
        vm.effects.collect { effect ->
            when (effect) {
                is InboxEffect.Open -> currentNav.openConversation(effect.key)
                is InboxEffect.Problem -> snackbar.showSnackbar(problems.getValue(effect.problem))
                is InboxEffect.Stopped -> if (stopKey == effect.agentId) stopKey = null
                // Not awaited here: the undo offer must not hold back the next effect.
                is InboxEffect.Discarded -> scope.launch {
                    val result = snackbar.showSnackbar(discarded, actionLabel = undo, duration = SnackbarDuration.Short)
                    if (result == SnackbarResult.ActionPerformed) vm.undoDiscard(effect.sendId) else vm.commitDiscard(effect.sendId)
                }
            }
        }
    }

    // The empty state carries its own "Start agent" button; a second one would repeat it.
    val showStart = canStart && (state.loading || items(state).isNotEmpty())
    val startPending = state.startPending
    val startLabel = stringResource(if (startPending) R.string.inbox_start_pending else R.string.inbox_start_agent)
    // While a start is pending, Start leads to its card instead of a second start.
    val onStart: () -> Unit = { if (startPending) scope.launch { listState.animateScrollToItem(startCardIndex(state)) } else nav.startAgent() }
    // At large text a floating button covers row text and row actions wherever the list stands: Start moves into the
    // app bar there, and the list needs no room for it.
    val startInBar = Layout.largeText
    AppScaffold(
        stringResource(R.string.nav_inbox), modifier.testTag("screen-inbox"),
        actions = {
            if (showStart && startInBar) {
                IconButton(onStart, Modifier.testTag("start-agent")) { Icon(if (startPending) AppIcons.Clock else AppIcons.Add, startLabel) }
            }
            IconButton({ nav.openSearch() }, Modifier.testTag("inbox-search")) { Icon(AppIcons.Search, stringResource(R.string.nav_search)) }
        },
        floatingActionButton = {
            if (showStart && !startInBar) {
                ExtendedFloatingActionButton(
                    text = { Text(startLabel) },
                    icon = { Icon(if (startPending) AppIcons.Clock else AppIcons.Add, null) },
                    onClick = onStart,
                    modifier = Modifier.testTag("start-agent"),
                )
            }
        },
        snackbarHost = { SnackbarHost(snackbar) },
    ) { padding ->
        PullToRefreshBox(refreshing, vm::refresh, Modifier.fillMaxSize().testTag("inbox-refresh")) {
            InboxContent(
                state = state, actions = actions, modes = modes, selectedKey = selectedKey, listState = listState,
                bottom = padding, fabClearance = showStart && !startInBar, canStart = canStart, nav = nav, vm = vm,
                onLongPress = { quickKey = it },
                onAnswer = { agent, choice -> haptics.confirm(); vm.answer(agent, choice) },
            )
        }
    }

    quickKey?.let { key -> quickTarget(state, modes, followOverrides, key) }?.let { target ->
        val title = when (target) {
            is QuickTarget.Agent -> agentTitleText(target.agent)
            is QuickTarget.RoomTarget -> target.room.title?.takeIf { it.isNotBlank() } ?: stringResource(R.string.inbox_unnamed_room)
        }
        LaunchedEffect(target) { if (target is QuickTarget.RoomTarget && target.mode == null && target.modesSupported) vm.loadRoomMode(target.room.id) }
        InboxQuickSheet(
            target, title,
            canOpenHost = Capability.ADMIN_READ in state.capabilities,
            onDismiss = { quickKey = null },
            onOpen = { quickKey = null; nav.openConversation(quickKey(target)) },
            onMarkRead = {
                quickKey = null
                when (target) { is QuickTarget.Agent -> vm.markAgentRead(target.agent); is QuickTarget.RoomTarget -> vm.markRoomRead(target.room) }
            },
            onFollow = { on -> if (target is QuickTarget.Agent) vm.setFollow(target.agent.id, on) },
            onRoomMode = { mode -> if (target is QuickTarget.RoomTarget) vm.setRoomMode(target.room.id, mode) },
            onOpenHost = { quickKey = null; (target as? QuickTarget.Agent)?.agent?.hostId?.let { nav.openHost(it.toString()) } },
            onStop = { stopKey = (target as? QuickTarget.Agent)?.agent?.id; quickKey = null },
        )
    } ?: run { if (quickKey != null) LaunchedEffect(quickKey) { quickKey = null } }

    // The confirmation reads the agent from the current state: an agent that went away closes it.
    stopKey?.let { id -> allAgents(state).firstOrNull { it.id == id && state.canStop(it) } }?.let { agent ->
        val host = io.uggs.orchestrator.domain.hostShortName(io.uggs.orchestrator.domain.agentHost(agent)) ?: stringResource(R.string.inbox_a_host)
        ConfirmDialog(
            title = stringResource(R.string.inbox_stop_title),
            // The agent by the title its row shows: several agents can share one host.
            body = stringResource(R.string.inbox_stop_body, agentTitleText(agent), host),
            confirmLabel = stringResource(R.string.inbox_stop_confirm),
            // The dialog stays open until the stop answers: busy while it runs, the reason when it failed.
            onConfirm = { haptics.reject(); vm.stop(agent) },
            onDismiss = { stopKey = null; vm.clearStop(agent.id) },
            destructive = true,
            busy = actions["stop:${agent.id}"] == ActionState.Running,
            busyLabel = stringResource(R.string.action_stopping),
            error = (actions["stop:${agent.id}"] as? ActionState.Failed)?.let { problems.getValue(it.problem) },
        )
    } ?: run { if (stopKey != null) LaunchedEffect(stopKey) { stopKey = null } }
}

private fun quickKey(target: QuickTarget): String = when (target) {
    is QuickTarget.Agent -> target.agent.id
    is QuickTarget.RoomTarget -> ConversationKeys.room(target.room.id)
}

private fun allAgents(state: InboxUiState) =
    state.model.needsYou.filterIsInstance<NeedsYouItem.Agent>().map { it.agent } +
        (state.model.working + state.model.ready).filterIsInstance<InboxRowEntry.AgentRow>().map { it.agent }

/** The long-press target for [key] in the current state; null when the conversation is no longer listed. */
private fun quickTarget(state: InboxUiState, modes: Map<String, io.uggs.orchestrator.core.model.RoomPushMode>, follows: Map<String, Boolean>, key: String): QuickTarget? {
    if (ConversationKeys.isRoom(key)) {
        val row = (state.model.working + state.model.ready).filterIsInstance<InboxRowEntry.RoomRow>().firstOrNull { ConversationKeys.room(it.room.id) == key } ?: return null
        return QuickTarget.RoomTarget(row.room, row.unread, modes[row.room.id] ?: roomMode(row.room), state.roomModes)
    }
    val agent = allAgents(state).firstOrNull { it.id == key } ?: return null
    val unread = state.unreadAgents[key] ?: 0
    return QuickTarget.Agent(agent, unread, follows[key] ?: (key in state.follows), state.canStop(agent))
}

/** The flat list the LazyColumn shows (headers are sticky). */
private sealed interface Item {
    val key: String
    data class Header(val name: String, val title: Int, val count: Int, val tone: StatusTone) : Item { override val key get() = "section-$name" }
    data class Error(val error: ScopeError) : Item { override val key get() = "error:${error.scope}" }
    data object PortalOff : Item { override val key get() = "portal-off" }
    data object NothingNeedsYou : Item { override val key get() = "nothing-needs-you" }
    data object NoAgents : Item { override val key get() = "no-agents" }
    data class Needs(val item: NeedsYouItem) : Item { override val key get() = item.key }
    data class Starting(val start: PendingStartInfo) : Item { override val key get() = "starting:${start.clientMessageId}" }
    data class Row(val entry: InboxRowEntry) : Item { override val key get() = entry.key }
}

private fun items(state: InboxUiState): List<Item> = buildList {
    state.errors.forEach { add(Item.Error(it)) }
    if (state.portalDisabled) add(Item.PortalOff)
    val model = state.model
    if (model.needsYou.isNotEmpty()) {
        add(Item.Header("needs-you", R.string.inbox_section_needs_you, model.needsYou.size, StatusTone.Attention))
        model.needsYou.forEach { add(Item.Needs(it)) }
    } else if (state.hasRows && state.errors.isEmpty() && state.linkLive && state.ownLines.values.none { it.delivery.kind in UNSENT }) {
        // An all-clear only from a current read: after a failed read or without the live link it would vouch for stale
        // data, and while an own message has not gone out it would contradict that row.
        add(Item.NothingNeedsYou)
    }
    if (model.working.isNotEmpty() || state.starting.isNotEmpty()) {
        add(Item.Header("working", R.string.inbox_section_working, model.working.size + state.starting.size, StatusTone.Neutral))
        state.starting.forEach { add(Item.Starting(it)) }
        model.working.forEach { add(Item.Row(it)) }
    }
    if (model.ready.isNotEmpty()) {
        add(Item.Header("ready", R.string.inbox_section_ready, model.ready.size, StatusTone.Neutral))
        model.ready.forEach { add(Item.Row(it)) }
    }
    if (!state.hasListedAgents && state.starting.isEmpty() && model.needsYou.isNotEmpty()) add(Item.NoAgents)
}

private val UNSENT = setOf(DeliveryKind.NotSentRetrying, DeliveryKind.NotSent, DeliveryKind.Offline)

/** Where the FAB scrolls while a start is pending: its card in Needs you, or the "Starting…" row. */
private fun startCardIndex(state: InboxUiState): Int =
    items(state).indexOfFirst { it is Item.Starting || (it is Item.Needs && it.item is NeedsYouItem.UnknownStart) }.coerceAtLeast(0)

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun InboxContent(
    state: InboxUiState,
    actions: Map<String, ActionState>,
    modes: Map<String, io.uggs.orchestrator.core.model.RoomPushMode>,
    selectedKey: String?,
    listState: LazyListState,
    bottom: PaddingValues,
    fabClearance: Boolean,
    canStart: Boolean,
    nav: AppNavigator,
    vm: InboxViewModel,
    onLongPress: (String) -> Unit,
    onAnswer: (io.uggs.orchestrator.core.model.AgentSession, io.uggs.orchestrator.domain.InlineChoice) -> Unit,
) {
    if (state.loading) {
        SkeletonList(Modifier.contentWidth(MaxWidth.List).padding(top = Space.s2).testTag("inbox-loading"))
        return
    }
    val list = items(state)
    if (list.isEmpty()) {
        EmptyState(
            stringResource(R.string.inbox_no_agents_title), Modifier.testTag("inbox-empty"), icon = AppIcons.Inbox,
            body = stringResource(R.string.inbox_no_agents_body),
            primary = if (canStart) StateAction(stringResource(R.string.inbox_start_agent)) { nav.startAgent() } else null,
            secondary = StateAction(stringResource(if (Capability.ADMIN_READ in state.capabilities) R.string.inbox_open_hosts else R.string.inbox_open_recent)) {
                if (Capability.ADMIN_READ in state.capabilities) nav.openHosts() else nav.openSearch()
            },
        )
        return
    }
    val inset = (Layout.gutter - Space.s3).coerceAtLeast(0.dp)
    val headerInset = (Layout.gutter - Space.s4).coerceAtLeast(0.dp)
    LazyColumn(
        Modifier.contentWidth(MaxWidth.List).fillMaxSize().testTag("inbox-list"),
        state = listState,
        // Room for the FAB under the last row.
        contentPadding = PaddingValues(bottom = bottom.calculateBottomPadding() + if (fabClearance) Size.FabClearance else Space.s4),
    ) {
        list.forEach { item ->
            when (item) {
                is Item.Header -> stickyHeader(item.key) {
                    // Opaque space under the pinned header, so rows scrolling beneath it never touch its text.
                    Box(Modifier.background(MaterialTheme.colorScheme.surface).padding(bottom = Space.s1)) {
                        SectionHeader(stringResource(item.title), Modifier.padding(horizontal = headerInset).testTag(item.key), count = item.count, tone = item.tone)
                    }
                }
                else -> item(item.key) {
                    // Rows carry their own inner padding; filled cards (error, all-clear) sit on the page gutter.
                    val card = item is Item.Error || item is Item.PortalOff || item is Item.NothingNeedsYou || item is Item.NoAgents
                    Box(Modifier.padding(horizontal = if (card) Layout.gutter else inset, vertical = Space.half).animateItem()) {
                        ItemContent(item, state, actions, selectedKey, nav, vm, onLongPress, onAnswer)
                    }
                }
            }
        }
    }
}

@Composable
private fun ItemContent(
    item: Item,
    state: InboxUiState,
    actions: Map<String, ActionState>,
    selectedKey: String?,
    nav: AppNavigator,
    vm: InboxViewModel,
    onLongPress: (String) -> Unit,
    onAnswer: (io.uggs.orchestrator.core.model.AgentSession, io.uggs.orchestrator.domain.InlineChoice) -> Unit,
) {
    val now = state.now
    when (item) {
        is Item.Error -> {
            val message = stringResource(when (item.error.scope) {
                InboxScope.Agents -> R.string.inbox_error_agents
                InboxScope.Rooms -> R.string.inbox_error_rooms
                InboxScope.Approvals -> R.string.inbox_error_approvals
            })
            val asOf = item.error.asOf?.let { stringResource(R.string.inbox_as_of, DateFormat.getTimeInstance(DateFormat.SHORT).format(Date(it))) }
            InlineError(message, Modifier.padding(vertical = Space.s1).testTag("inbox-error:${item.error.scope.name.lowercase()}"), asOf = asOf, onRetry = vm::refresh)
        }
        Item.PortalOff -> InfoLine(stringResource(R.string.inbox_portal_disabled), "inbox-portal-off")
        Item.NothingNeedsYou -> InfoLine(stringResource(R.string.inbox_nothing_needs_you), "inbox-nothing-needs-you", tone = StatusTone.Ok)
        Item.NoAgents -> InfoLine(stringResource(R.string.inbox_no_agents_inline), "inbox-no-agents") {
            if (Capability.ADMIN_READ in state.capabilities) TextButton(nav::openHosts, Modifier.heightIn(min = Size.TouchMin)) { Text(stringResource(R.string.inbox_open_hosts)) }
        }
        is Item.Starting -> StartingRow(item.start.hostName, item.start.engine, Modifier.testTag(item.key))
        is Item.Row -> when (val entry = item.entry) {
            is InboxRowEntry.AgentRow -> AgentInboxRow(
                entry, state.ownLines[entry.agent.id], selectedKey == entry.agent.id, now,
                onClick = { nav.openConversation(entry.agent.id) }, onLongClick = { onLongPress(entry.agent.id) },
            )
            is InboxRowEntry.RoomRow -> {
                val key = ConversationKeys.room(entry.room.id)
                RoomInboxRow(entry, state.ownLines[key], selectedKey == key, now, onClick = { nav.openConversation(key) }, onLongClick = { onLongPress(key) })
            }
        }
        is Item.Needs -> when (val needs = item.item) {
            is NeedsYouItem.Approval -> ApprovalRow(needs, now, onReview = { nav.openApproval(needs.request.id) })
            is NeedsYouItem.Agent -> NeedsAgentRow(
                needs, unread = state.unreadAgents[needs.agent.id] ?: 0,
                selected = selectedKey == needs.agent.id, now = now, canAnswer = state.canAnswer,
                answering = needs.agent.id in state.answering || actions[needs.key] == ActionState.Running,
                onClick = { nav.openConversation(needs.agent.id) }, onLongClick = { onLongPress(needs.agent.id) },
                onChoice = { onAnswer(needs.agent, it) },
            )
            is NeedsYouItem.FailedSend -> {
                val target = state.sendTargets[needs.conversation]
                val name = target?.agent?.let { agentTitleText(it) } ?: target?.room?.title?.takeIf { it.isNotBlank() }
                    ?: stringResource(if (ConversationKeys.isRoom(needs.conversation)) R.string.inbox_failed_room else R.string.inbox_failed_chat)
                FailedSendRow(needs, name, state.failedTexts[needs.sendId], now, onOpen = { nav.openConversation(needs.conversation) }, onDiscard = { vm.discardSend(needs.sendId) })
            }
            is NeedsYouItem.UnknownStart -> UnknownStartRow(
                needs, checking = actions["start:${needs.start.clientMessageId}"] == ActionState.Running,
                stillUnknown = actions["start:${needs.start.clientMessageId}"] is ActionState.Failed, now = now,
                onCheck = { vm.checkStart(needs.start.clientMessageId) }, onDiscard = { vm.discardStart(needs.start.clientMessageId) },
            )
            is NeedsYouItem.SignIn -> SignInRow(needs, onOpen = { nav.openQuotas(needs.account.engine, needs.account.accountId.toString()) })
        }
        is Item.Header -> Unit
    }
}

/** A quiet one-line state inside the list ("Nothing needs you"). */
@Composable
private fun InfoLine(text: String, tag: String, tone: StatusTone = StatusTone.Neutral, action: (@Composable () -> Unit)? = null) {
    val colors = tone.colors()
    Surface(Modifier.fillMaxWidth().padding(vertical = Space.s1).testTag(tag), shape = AppShape.Card, color = MaterialTheme.colorScheme.surfaceContainerLow) {
        Row(Modifier.heightIn(min = Size.TouchMin).padding(horizontal = Space.s3), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
            val icon = if (tone == StatusTone.Ok) AppIcons.Ok else AppIcons.Attention
            Icon(icon, null, Modifier.size(Size.IconSmall), tint = if (tone == StatusTone.Neutral) MaterialTheme.colorScheme.onSurfaceVariant else colors.foreground)
            Text(text, Modifier.weight(1f).padding(vertical = Space.s2), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            action?.invoke()
        }
    }
}

@Composable
private fun problemTexts(): Map<InboxProblem, String> = mapOf(
    InboxProblem.Offline to stringResource(R.string.inbox_problem_offline),
    InboxProblem.Stop to stringResource(R.string.inbox_problem_stop),
    InboxProblem.Follow to stringResource(R.string.inbox_problem_follow),
    InboxProblem.RoomMode to stringResource(R.string.inbox_problem_follow),
    InboxProblem.MarkRead to stringResource(R.string.inbox_problem_mark_read),
    InboxProblem.Start to stringResource(R.string.inbox_problem_start),
)

/** The Inbox badge: the number of "Needs you" items (PLAN §1.2), from the same derivation as the list. */
fun inboxBadge(session: SessionGraph): Flow<NavBadge> =
    combine(inboxSources(session, flowOf(UnreadSnapshot())), InboxDiscards.of(session)) { sources, discarding -> inboxBadgeOf(buildInboxUi(sources.copy(discarding = discarding))) }
        .distinctUntilChanged()

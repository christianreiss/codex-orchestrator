package io.uggs.orchestrator.feature.inbox

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.ExtendedFloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.PrimaryTabRow
import androidx.compose.material3.Tab
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.ui.text.style.TextOverflow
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
import io.uggs.orchestrator.domain.ChatSection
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
import io.uggs.orchestrator.ui.components.StatusWord
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.cappedSp
import io.uggs.orchestrator.ui.components.contentWidth
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.rememberHaptics
import io.uggs.orchestrator.feature.approvals.APPROVAL_DEFAULT_MINUTES
import io.uggs.orchestrator.feature.approvals.approvalDurationLong
import io.uggs.orchestrator.feature.hosts.clockTime
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.Date

/**
 * Agent chats, rooms and open items. [selectedKey] is the conversation open in
 * the detail pane of a two-pane window (null on phones and when none is open); the list highlights it.
 * [canStart] shows "Start agent": the FAB, or an app bar action at large text. [autoOpenFirst] (the list pane of a
 * two-pane window): while no chat is open, the first Needs-you chat opens in the detail pane, once per visit (console
 * AGT-10), instead of "Select a chat" beside a waiting item. Leaving the Inbox ends the visit.
 */
@Composable
fun InboxEntry(session: SessionGraph, nav: AppNavigator, selectedKey: String?, canStart: Boolean, modifier: Modifier = Modifier, autoOpenFirst: Boolean = false) {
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
    val tabs = state.tabs
    var requestedTab by rememberSaveable(session.connection.owner) { mutableStateOf(InboxTab.Agents) }
    val tab = requestedTab.takeIf { it in tabs } ?: tabs.first()
    val agentsList = rememberLazyListState()
    val roomsList = rememberLazyListState()
    val listState = when (tab) {
        InboxTab.Agents -> agentsList
        InboxTab.Rooms -> roomsList
    }
    // A room or agent opened from a notification or search also selects its list on a tablet.
    LaunchedEffect(selectedKey) {
        if (selectedKey != null) requestedTab = if (ConversationKeys.isRoom(selectedKey)) InboxTab.Rooms else InboxTab.Agents
    }
    val scope = rememberCoroutineScope()
    val currentNav by rememberUpdatedState(nav)
    var autoOpened by rememberSaveable { mutableStateOf(false) }
    val firstNeedsKey = state.model.needsYou.firstNotNullOfOrNull { item ->
        when (item) {
            is NeedsYouItem.Agent -> item.agent.id
            is NeedsYouItem.FailedSend -> item.conversation
            else -> null
        }
    }
    LaunchedEffect(autoOpenFirst, selectedKey, firstNeedsKey) {
        if (autoOpenFirst && !autoOpened && selectedKey == null && firstNeedsKey != null) {
            autoOpened = true
            currentNav.openConversation(firstNeedsKey)
        }
    }
    val problems = problemTexts()
    val resources = androidx.compose.ui.platform.LocalResources.current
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
                is InboxEffect.AccessDecided -> snackbar.showSnackbar(
                    if (effect.allowed) resources.getString(R.string.approval_allowed, effect.host, effect.until?.let(::clockTime) ?: "—")
                    else resources.getString(R.string.approval_denied, effect.host))
                // Not awaited here: the undo offer must not hold back the next effect.
                is InboxEffect.Discarded -> scope.launch {
                    val result = snackbar.showSnackbar(discarded, actionLabel = undo, duration = SnackbarDuration.Short)
                    if (result == SnackbarResult.ActionPerformed) vm.undoDiscard(effect.sendId) else vm.commitDiscard(effect.sendId)
                }
            }
        }
    }

    val list = items(state, tab, inlineAllClear = !Layout.largeText)
    // Ready as the only section drops its header (a whole row of the list); the all-clear moves into the bar.
    val clearInBar = tab == InboxTab.Agents && !Layout.largeText && readyOnly(state) && allClear(state)
    val loading = tab in state.loadingTabs && list.isEmpty()
    val showStart = canStart && tab == InboxTab.Agents && (loading || list.isNotEmpty())
    val startPending = state.startPending
    val startLabel = stringResource(if (startPending) R.string.inbox_start_pending else R.string.inbox_start_agent)
    val onStart: () -> Unit = {
        if (startPending) {
            requestedTab = InboxTab.Agents
            val index = items(state, InboxTab.Agents).indexOfFirst { it is Item.Starting || (it is Item.Needs && it.item is NeedsYouItem.UnknownStart) }
            if (index >= 0) scope.launch { agentsList.scrollToItem(index) }
        } else nav.startAgent()
    }
    // At large text a floating button covers row text and row actions wherever the list stands: Start moves into the
    // app bar there, and the list needs no room for it.
    val startInBar = Layout.largeText
    AppScaffold(
        stringResource(R.string.nav_inbox), modifier.testTag("screen-inbox"),
        titleContent = if (clearInBar) ({
            Column {
                Text(stringResource(R.string.nav_inbox), maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.titleLarge)
                Text(stringResource(R.string.inbox_nothing_needs_you), Modifier.testTag("inbox-nothing-needs-you"), maxLines = 1, overflow = TextOverflow.Ellipsis,
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }) else null,
        actions = {
            if (showStart && startInBar) {
                IconButton(onStart, Modifier.testTag("start-agent")) { Icon(if (startPending) AppIcons.Clock else AppIcons.Add, startLabel) }
            }
            if (InboxTab.Agents in tabs || InboxTab.Rooms in tabs) {
                IconButton({ nav.openSearch() }, Modifier.testTag("inbox-search")) { Icon(AppIcons.Search, stringResource(R.string.nav_search)) }
            }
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
        if (tabs.size > 1) PrimaryTabRow(selectedTabIndex = tabs.indexOf(tab), modifier = Modifier.contentWidth(MaxWidth.List)) {
            tabs.forEach { page ->
                val label = stringResource(page.label)
                Tab(selected = page == tab, onClick = { requestedTab = page }, modifier = Modifier.testTag("inbox-tab-${page.name.lowercase()}"),
                    selectedContentColor = MaterialTheme.colorScheme.primary, unselectedContentColor = MaterialTheme.colorScheme.onSurfaceVariant,
                    text = { Text(label, fontSize = cappedSp(14f), maxLines = 1) })
            }
        }
        PullToRefreshBox(refreshing, vm::refresh, Modifier.fillMaxSize().testTag("inbox-refresh")) {
            InboxContent(
                state = state, tab = tab, list = list, loading = loading, actions = actions, selectedKey = selectedKey, listState = listState,
                bottom = padding, fabClearance = showStart && !startInBar, canStart = canStart, startLabel = startLabel, onStart = onStart, nav = nav, vm = vm,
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
    stopKey?.let { id -> state.model.agents.firstOrNull { it.agent.id == id && state.canStop(it.agent) }?.agent }?.let { agent ->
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

/** The long-press target for [key] in the current state; null when the conversation is no longer listed. */
private fun quickTarget(state: InboxUiState, modes: Map<String, io.uggs.orchestrator.core.model.RoomPushMode>, follows: Map<String, Boolean>, key: String): QuickTarget? {
    if (ConversationKeys.isRoom(key)) {
        val row = state.model.rooms.firstOrNull { ConversationKeys.room(it.room.id) == key } ?: return null
        return QuickTarget.RoomTarget(row.room, row.unread, modes[row.room.id] ?: roomMode(row.room), state.roomModes)
    }
    val agent = state.model.agents.firstOrNull { it.agent.id == key }?.agent ?: return null
    val unread = state.unreadAgents[key] ?: 0
    return QuickTarget.Agent(agent, unread, follows[key] ?: (key in state.follows), state.canStop(agent))
}

private val InboxTab.label: Int get() = when (this) {
    InboxTab.Agents -> R.string.inbox_tab_agents
    InboxTab.Rooms -> R.string.inbox_tab_rooms
}

private sealed interface Item {
    val key: String
    data class Error(val error: ScopeError) : Item { override val key get() = "error:${error.scope}" }
    data object PortalOff : Item { override val key get() = "portal-off" }
    data class Needs(val item: NeedsYouItem) : Item { override val key get() = item.key }
    data class Starting(val start: PendingStartInfo) : Item { override val key get() = "starting:${start.clientMessageId}" }
    data class Row(val entry: InboxRowEntry) : Item { override val key get() = entry.key }
    /**
     * A section title of the Chats list ("Needs you 2"). [allClear]: "Nothing needs you" closes this first header, on
     * the header's baseline, where Needs you would otherwise be; the list opens with what needs the user either way.
     */
    data class Header(val section: ChatSectionKind, val count: Int, val allClear: Boolean = false) : Item { override val key get() = "section:${section.name}" }
    /** "Nothing needs you" on its own row, where a header has no room for it (large text). */
    data object AllClear : Item { override val key get() = "all-clear" }
}

/** The sections of the Chats list in the order shown: Needs you, then the console's Working, Ready and Recent. */
enum class ChatSectionKind(@androidx.annotation.StringRes val title: Int, val tone: StatusTone) {
    NeedsYou(R.string.inbox_section_needs_you, StatusTone.Attention),
    Working(R.string.inbox_section_working, StatusTone.Neutral),
    Ready(R.string.inbox_section_ready, StatusTone.Neutral),
    Recent(R.string.inbox_section_recent, StatusTone.Neutral),
}

/**
 * "Nothing needs you" is said only from a current read over a live link: not while the link is down, not beside a
 * failed read, not while a message, start or request waits.
 */
private fun allClear(state: InboxUiState): Boolean = state.linkLive && !state.portalDisabled && Capability.PORTAL_READ in state.capabilities &&
    state.model.needsYou.isEmpty() && state.starting.isEmpty() && state.ownLines.isEmpty() && state.errors.none { it.scope != InboxScope.Rooms }

/** Nothing needs the user, nothing starts, and Ready is the only section: its header says nothing the rows do not. */
private fun readyOnly(state: InboxUiState): Boolean =
    state.starting.isEmpty() && state.model.needsYou.isEmpty() &&
        state.model.sections.filterValues { it.isNotEmpty() }.keys.singleOrNull() == ChatSection.Ready

private fun items(state: InboxUiState, tab: InboxTab, inlineAllClear: Boolean = true): List<Item> = buildList {
    state.errors.filter { when (tab) {
        InboxTab.Agents -> it.scope != InboxScope.Rooms
        InboxTab.Rooms -> it.scope == InboxScope.Rooms
    } }.forEach { add(Item.Error(it)) }
    when (tab) {
        InboxTab.Agents -> {
            if (state.portalDisabled) add(Item.PortalOff)
            val needs = state.starting.size + state.model.needsYou.size
            if (needs > 0) add(Item.Header(ChatSectionKind.NeedsYou, needs))
            state.starting.forEach { add(Item.Starting(it)) }
            state.model.needsYou.forEach { add(Item.Needs(it)) }
            val sections = state.model.sections
            val clear = allClear(state) && sections.isNotEmpty()
            // Ready alone: no header. "Nothing needs you" is the bar's subtitle, or its own row at large text.
            val headless = readyOnly(state)
            if (clear && !inlineAllClear) add(Item.AllClear)
            var first = needs == 0
            ChatSection.entries.forEach { section ->
                val rows = sections[section].orEmpty()
                if (rows.isEmpty()) return@forEach
                if (headless) { rows.forEach { add(Item.Row(it)) }; return@forEach }
                add(Item.Header(ChatSectionKind.valueOf(section.name), rows.size, allClear = clear && inlineAllClear && first))
                first = false
                rows.forEach { add(Item.Row(it)) }
            }
        }
        InboxTab.Rooms -> state.model.rooms.forEach { add(Item.Row(it)) }
    }
}

@Composable
private fun InboxContent(
    state: InboxUiState,
    actions: Map<String, ActionState>,
    tab: InboxTab,
    list: List<Item>,
    loading: Boolean,
    selectedKey: String?,
    listState: LazyListState,
    bottom: PaddingValues,
    fabClearance: Boolean,
    canStart: Boolean,
    startLabel: String,
    onStart: () -> Unit,
    nav: AppNavigator,
    vm: InboxViewModel,
    onLongPress: (String) -> Unit,
    onAnswer: (io.uggs.orchestrator.core.model.AgentSession, io.uggs.orchestrator.domain.InlineChoice) -> Unit,
) {
    if (loading) {
        SkeletonList(Modifier.contentWidth(MaxWidth.List).padding(top = Space.s2).testTag("inbox-loading"))
        return
    }
    if (list.isEmpty()) {
        when (tab) {
            // Without the right to read agents there is nothing to start or find: the one thing to say is the all-clear.
            InboxTab.Agents -> if (Capability.PORTAL_READ !in state.capabilities) {
                if (state.linkLive) EmptyState(stringResource(R.string.inbox_nothing_needs_you), Modifier.testTag("inbox-nothing-needs-you"), icon = AppIcons.Ok, tone = StatusTone.Neutral)
            } else EmptyState(
                stringResource(R.string.inbox_no_agents_title), Modifier.testTag("inbox-empty"), icon = AppIcons.Inbox,
                body = stringResource(R.string.inbox_no_agents_body),
                primary = if (canStart) StateAction(startLabel, onStart) else null,
                secondary = StateAction(stringResource(R.string.inbox_open_recent)) { nav.openSearch() },
            )
            InboxTab.Rooms -> EmptyState(stringResource(R.string.inbox_no_rooms), Modifier.testTag("inbox-empty-rooms"), icon = AppIcons.Room)
        }
        return
    }
    val inset = (Layout.gutter - Space.s3).coerceAtLeast(0.dp)
    LazyColumn(
        Modifier.contentWidth(MaxWidth.List).fillMaxSize().testTag("inbox-list"),
        state = listState,
        // Room for the FAB under the last row.
        contentPadding = PaddingValues(bottom = bottom.calculateBottomPadding() + if (fabClearance) Size.FabClearance else Space.s4),
    ) {
        items(list, key = { it.key }) { item ->
            val card = item is Item.Error || item is Item.PortalOff
            if (item is Item.Header) {
                SectionHeader(
                    stringResource(item.section.title), Modifier.animateItem().testTag("section:${item.section.name.lowercase()}"),
                    count = item.count, tone = item.section.tone,
                    action = if (item.allClear) ({ NothingNeedsYou() }) else null,
                )
                return@items
            }
            if (item is Item.AllClear) {
                Row(Modifier.fillMaxWidth().padding(horizontal = Layout.gutter, vertical = Space.s2)) { NothingNeedsYou() }
                return@items
            }
            Box(Modifier.padding(horizontal = if (card) Layout.gutter else inset, vertical = Space.half).animateItem()) {
                ItemContent(item, state, actions, selectedKey, nav, vm, onLongPress, onAnswer)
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
        is Item.Header, Item.AllClear -> Unit
        Item.PortalOff -> PortalDisabled()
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
            is NeedsYouItem.Approval -> {
                val request = needs.request
                val actionKey = "approval:${request.id}"
                val host = io.uggs.orchestrator.domain.hostShortName(request.fqdn) ?: request.fqdn.orEmpty()
                val haptics = rememberHaptics()
                ApprovalRow(
                    needs, now,
                    allowFor = approvalDurationLong(APPROVAL_DEFAULT_MINUTES),
                    online = state.linkLive,
                    deciding = actions[actionKey] == ActionState.Running,
                    failed = actions[actionKey] is ActionState.Failed,
                    onAllow = { haptics.confirm(); vm.decideAccess(request, host, allow = true, minutes = APPROVAL_DEFAULT_MINUTES) },
                    onDeny = { haptics.reject(); vm.decideAccess(request, host, allow = false, minutes = APPROVAL_DEFAULT_MINUTES) },
                    onOther = { nav.openApproval(request.id) },
                )
            }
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
    }
}

/** The all-clear: plain words, no tick (operator rule C1: the normal state is not highlighted), tagged for tests. */
@Composable
private fun NothingNeedsYou(modifier: Modifier = Modifier) {
    StatusWord(stringResource(R.string.inbox_nothing_needs_you), StatusTone.Neutral, modifier.testTag("inbox-nothing-needs-you"), icon = null)
}

/** The portal is disabled on the server. */
@Composable
private fun PortalDisabled() {
    Surface(Modifier.fillMaxWidth().padding(vertical = Space.s1).testTag("inbox-portal-off"), shape = AppShape.Card, color = MaterialTheme.colorScheme.surfaceContainerLow) {
        Row(Modifier.heightIn(min = Size.TouchMin).padding(horizontal = Space.s3), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
            Icon(AppIcons.Info, null, Modifier.size(Size.IconSmall), tint = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(stringResource(R.string.inbox_portal_disabled), Modifier.weight(1f).padding(vertical = Space.s2),
                style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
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
    InboxProblem.Approval to stringResource(R.string.inbox_approval_failed),
)

/** The Inbox badge: the number of "Needs you" items, from the same derivation as the list. */
fun inboxBadge(session: SessionGraph): Flow<NavBadge> =
    combine(inboxSources(session, flowOf(UnreadSnapshot())), InboxDiscards.of(session)) { sources, discarding -> inboxBadgeOf(buildInboxUi(sources.copy(discarding = discarding))) }
        .distinctUntilChanged()

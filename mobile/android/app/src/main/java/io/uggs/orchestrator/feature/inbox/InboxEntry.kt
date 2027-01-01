package io.uggs.orchestrator.feature.inbox

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.OrchestratorApp
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.RoomPushMode
import io.uggs.orchestrator.data.UnreadSnapshot
import io.uggs.orchestrator.data.outbox.ConversationKeys
import io.uggs.orchestrator.domain.InboxEntry
import io.uggs.orchestrator.domain.InlineChoice
import io.uggs.orchestrator.domain.NeedsYouItem
import io.uggs.orchestrator.domain.agentHost
import io.uggs.orchestrator.domain.hostShortName
import io.uggs.orchestrator.feature.hosts.clockTime
import io.uggs.orchestrator.feature.quotas.engineName
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.navigation.NavBadge
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppScaffold
import io.uggs.orchestrator.ui.components.ConfirmDialog
import io.uggs.orchestrator.ui.components.HeadButton
import io.uggs.orchestrator.ui.components.InlineError
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.ListEmpty
import io.uggs.orchestrator.ui.components.ListTools
import io.uggs.orchestrator.ui.components.MenuChoice
import io.uggs.orchestrator.ui.components.MenuHeading
import io.uggs.orchestrator.ui.components.Narrowed
import io.uggs.orchestrator.ui.components.QuietButton
import io.uggs.orchestrator.ui.components.SecondaryButton
import io.uggs.orchestrator.ui.components.SectionHeader
import io.uggs.orchestrator.ui.components.SkeletonList
import io.uggs.orchestrator.ui.components.SkeletonRow
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.components.contentWidth
import io.uggs.orchestrator.ui.components.glyphSize
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Motion
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.rememberAnimationsEnabled
import io.uggs.orchestrator.ui.theme.rememberHaptics
import io.uggs.orchestrator.ui.theme.sectionHeader
import io.uggs.orchestrator.ui.theme.tabular
import java.text.DateFormat
import java.util.Date
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.launch

/**
 * The Agents page: the agents, and through the filter also the rooms, with search and filter above the list. Who needs an answer
 * stands first, then who works, who is ready, and Recent folded at the end.
 *
 * [selectedKey] is the conversation open in the detail pane of a two-pane window (null on phones and when none is open); the
 * list highlights it. [canStart] shows "Start agent" at the title. [narrowing] is held by the shell: the list stands in a
 * pane or on a page of its own, and keeps its search when the window is turned. [autoOpenFirst] (the list pane of a two-pane window):
 * while no chat is open, the first one that needs an answer opens in the detail pane, once per visit (console AGT-10),
 * instead of "Select a chat" beside a waiting item. Leaving the page ends the visit.
 */
@Composable
fun InboxEntry(session: SessionGraph, nav: AppNavigator, selectedKey: String?, canStart: Boolean, narrowing: MutableState<ListFilter>, modifier: Modifier = Modifier, autoOpenFirst: Boolean = false) {
    val context = LocalContext.current
    val ledger = remember(context) { (context.applicationContext as? OrchestratorApp)?.graph?.unread }
    // The activity's ViewModelStore (InboxScope) holds one of these per pairing for every place it is composed.
    val owner = session.connection.owner
    val vm: InboxViewModel = viewModel(key = "inbox:$owner") { InboxViewModel(session, ledger) }
    val state by vm.state.collectAsStateWithLifecycle()
    val actions by vm.actions.collectAsStateWithLifecycle()
    val modes by vm.roomModes.collectAsStateWithLifecycle()
    val followOverrides by vm.followOverrides.collectAsStateWithLifecycle()
    val refreshing by vm.refreshing.collectAsStateWithLifecycle()
    val haptics = rememberHaptics()
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()

    var filter by narrowing
    val readsRecent = filter.showsRecent || filter.narrowed
    LaunchedEffect(vm, readsRecent) { if (readsRecent) vm.openRecent() }

    val currentNav by rememberUpdatedState(nav)
    var autoOpened by rememberSaveable { mutableStateOf(false) }
    val firstNeedsKey = chatNeeds(state).firstNotNullOfOrNull(::conversationKey)
    LaunchedEffect(autoOpenFirst, selectedKey, firstNeedsKey) {
        if (autoOpenFirst && !autoOpened && selectedKey == null && firstNeedsKey != null) {
            autoOpened = true
            currentNav.openConversation(firstNeedsKey)
        }
    }

    // The long-press sheet and the stop confirmation name a conversation; what they show is read from the
    // current state on every composition (never a value captured earlier).
    var quickKey by rememberSaveable { mutableStateOf<String?>(null) }
    var stopKey by rememberSaveable { mutableStateOf<String?>(null) }
    InboxEffects(vm, snackbar, onOpen = nav::openConversation, onStopped = { if (stopKey == it) stopKey = null })

    val list = remember(state, filter) { listItems(state, filter, state.canSearch) }
    val listState = rememberLazyListState()
    ShowNewFirstRow(listState, list.firstOrNull()?.key)
    // New words start at the top; coming back from a chat keeps the place.
    var searched by rememberSaveable(owner) { mutableStateOf(filter.words) }
    LaunchedEffect(filter.words) {
        if (filter.words == searched) return@LaunchedEffect
        searched = filter.words
        if (searched.isNotEmpty()) listState.scrollToItem(0)
    }

    val startPending = state.startPending
    val startLabel = stringResource(if (startPending) R.string.inbox_start_pending else R.string.inbox_start_agent)
    val clear = { filter = ListFilter(recentOpen = filter.recentOpen) }
    val onStart: () -> Unit = {
        if (startPending) {
            clear()
            val index = listItems(state, ListFilter()).indexOfFirst { it is ListItem.Starting || (it is ListItem.Needs && it.item is NeedsYouItem.UnknownStart) }
            if (index >= 0) scope.launch { listState.scrollToItem(index) }
        } else nav.startAgent()
    }
    AppScaffold(
        stringResource(R.string.nav_inbox), modifier.testTag("screen-inbox"),
        actions = { if (canStart) HeadButton(startLabel, if (startPending) AppIcons.Clock else AppIcons.Add, onStart, Modifier.testTag("start-agent")) },
        snackbarHost = { SnackbarHost(snackbar) },
        pinned = {
            val engines = listEngines(state)
            ListTools(
                filter.query, { filter = filter.copy(query = it) }, stringResource(R.string.search_hint_short), "inbox-search",
                Modifier.contentWidth(MaxWidth.List).padding(horizontal = Layout.gutter).padding(top = Space.half, bottom = Space.s2),
                filterLabel = stringResource(R.string.inbox_filter),
                narrowed = buildList {
                    if (filter.kind == ChatKind.Rooms) add(narrowedTo(stringResource(filter.kind.label), "narrowed-kind") { filter = filter.copy(kind = ChatKind.Agents) })
                    filter.engine?.let { chosen -> add(narrowedTo(engineName(chosen), "narrowed-engine") { filter = filter.copy(engine = null) }) }
                },
            ) { close ->
                MenuHeading(stringResource(R.string.inbox_filter_show))
                ChatKind.entries.forEach { choice -> MenuChoice(stringResource(choice.label), filter.kind == choice, { filter = filter.copy(kind = choice); close() }, Modifier.testTag("filter-kind:${choice.name.lowercase()}")) }
                if (engines.size > 1) {
                    HorizontalDivider(Modifier.padding(vertical = Space.s1), color = MaterialTheme.colorScheme.outlineVariant)
                    MenuHeading(stringResource(R.string.inbox_filter_engine))
                    MenuChoice(stringResource(R.string.inbox_filter_all_engines), filter.engine == null, { filter = filter.copy(engine = null); close() }, Modifier.testTag("filter-engine:all"))
                    engines.forEach { choice -> MenuChoice(engineName(choice), filter.engine == choice, { filter = filter.copy(engine = choice); close() }, Modifier.testTag("filter-engine:$choice")) }
                }
            }
        },
    ) { padding ->
        PullToRefreshBox(refreshing, vm::refresh, Modifier.fillMaxSize().testTag("inbox-refresh")) {
            if (state.loading && state.model.isEmpty) SkeletonList(Modifier.contentWidth(MaxWidth.List).testTag("inbox-loading"))
            else LazyColumn(
                Modifier.contentWidth(MaxWidth.List).fillMaxSize().testTag("inbox-list"), state = listState,
                contentPadding = PaddingValues(bottom = padding.calculateBottomPadding() + Space.s4),
            ) {
                items(list, key = { it.key }, contentType = { it::class }) { item ->
                    ListItemContent(
                        item, state, actions, selectedKey, nav, vm, Modifier.animateItem(), startLabel = startLabel, onStart = onStart.takeIf { canStart }, onClear = clear,
                        onRecent = { filter = filter.copy(recentOpen = !filter.showsRecent) }, onLongPress = { quickKey = it }, onAnswer = { agent, choice -> haptics.confirm(); vm.answer(agent, choice) },
                    )
                }
            }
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
        val problems = problemTexts()
        ConfirmDialog(
            title = stringResource(R.string.inbox_stop_title),
            // The agent by its name and task: several agents can share one host.
            body = stringResource(R.string.inbox_stop_body, agentTitleText(agent), hostShortName(agentHost(agent)) ?: stringResource(R.string.inbox_a_host)),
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

private val ChatKind.label: Int get() = when (this) {
    ChatKind.All -> R.string.inbox_filter_all
    ChatKind.Agents -> R.string.inbox_filter_agents
    ChatKind.Rooms -> R.string.inbox_filter_rooms
}

@Composable
private fun narrowedTo(label: String, tag: String, onClear: () -> Unit) = Narrowed(label, stringResource(R.string.inbox_filter_remove, label), tag, onClear)

/** A list keeps its first visible row when one is added above it. Standing at its top, it shows the new row instead. */
@Composable
private fun ShowNewFirstRow(list: LazyListState, first: String?) {
    val seen = remember { arrayOf(first) }
    SideEffect {
        if (seen[0] != first && list.firstVisibleItemIndex == 0 && list.firstVisibleItemScrollOffset == 0) list.requestScrollToItem(0)
        seen[0] = first
    }
}

/**
 * What an action of the agents' view model leaves behind: a snackbar, the chat it opens, or the end of a stop. The page on
 * screen collects it; Overview answers through the same view model.
 */
@Composable
internal fun InboxEffects(vm: InboxViewModel, snackbar: SnackbarHostState, onOpen: (String) -> Unit, onStopped: (String) -> Unit = {}) {
    val problems = problemTexts()
    val resources = LocalResources.current
    val discarded = stringResource(R.string.inbox_discarded)
    val undo = stringResource(R.string.inbox_undo)
    val open by rememberUpdatedState(onOpen)
    val stopped by rememberUpdatedState(onStopped)
    val scope = rememberCoroutineScope()
    LaunchedEffect(vm) {
        vm.effects.collect { effect ->
            when (effect) {
                is InboxEffect.Open -> open(effect.key)
                is InboxEffect.Problem -> snackbar.showSnackbar(problems.getValue(effect.problem))
                is InboxEffect.Stopped -> stopped(effect.agentId)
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
}

private fun quickKey(target: QuickTarget): String = when (target) {
    is QuickTarget.Agent -> target.agent.id
    is QuickTarget.RoomTarget -> ConversationKeys.room(target.room.id)
}

/** The long-press target for [key] in the current state; null when the conversation is no longer listed. */
private fun quickTarget(state: InboxUiState, modes: Map<String, RoomPushMode>, follows: Map<String, Boolean>, key: String): QuickTarget? {
    if (ConversationKeys.isRoom(key)) {
        val row = state.model.rooms.firstOrNull { ConversationKeys.room(it.room.id) == key } ?: return null
        return QuickTarget.RoomTarget(row.room, row.unread, modes[row.room.id] ?: roomMode(row.room), state.roomModes)
    }
    val agent = state.model.agents.firstOrNull { it.agent.id == key }?.agent ?: return null
    val unread = state.unreadAgents[key] ?: 0
    return QuickTarget.Agent(agent, unread, follows[key] ?: (key in state.follows), state.canStop(agent))
}

@Composable
private fun ListItemContent(
    item: ListItem,
    state: InboxUiState,
    actions: Map<String, ActionState>,
    selectedKey: String?,
    nav: AppNavigator,
    vm: InboxViewModel,
    modifier: Modifier,
    startLabel: String,
    onStart: (() -> Unit)?,
    onClear: () -> Unit,
    onRecent: () -> Unit,
    onLongPress: (String) -> Unit,
    onAnswer: (AgentSession, InlineChoice) -> Unit,
) {
    val now = state.now
    // A row's own padding brings its avatar onto the gutter; its press reaches past it.
    val row = modifier.padding(horizontal = (Layout.gutter - Space.s3).coerceAtLeast(0.dp))
    val text = modifier.padding(horizontal = Layout.gutter)
    when (item) {
        is ListItem.Error -> ScopeProblem(item.error, text.padding(vertical = Space.s1), vm::refresh)
        ListItem.PortalOff -> Quiet(stringResource(R.string.inbox_portal_disabled), text.testTag("inbox-portal-off"))
        is ListItem.SearchMessages -> Row(
            row.fillMaxWidth().clip(AppShape.Control).clickable(role = Role.Button) { nav.openSearch(item.words) }.testTag("search-messages").heightIn(min = Size.TouchMin).padding(horizontal = Space.s3),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3),
        ) {
            Box(Modifier.width(Size.AvatarRow), contentAlignment = Alignment.Center) { Icon(AppIcons.Search, null, Modifier.size(Size.IconSmall), tint = MaterialTheme.colorScheme.onSurfaceVariant) }
            Text(stringResource(R.string.inbox_search_messages, item.words), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        is ListItem.Header ->
            if (item.open == null) SectionHeader(stringResource(item.section.title), modifier.testTag("section:${item.section.name.lowercase()}"), count = item.count, tone = item.section.tone)
            else FoldHeader(stringResource(item.section.title), item.count, item.open, onRecent, modifier.testTag("section:${item.section.name.lowercase()}"))
        is ListItem.HiddenNeeds -> Row(text.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s1)) {
            Text(pluralStringResource(R.plurals.inbox_hidden_needs, item.count, item.count), Modifier.weight(1f, fill = false), style = MaterialTheme.typography.bodySmall, color = StatusTone.Attention.colors().foreground)
            QuietButton(onClear, Modifier.testTag("show-hidden-needs")) { Text(stringResource(R.string.inbox_filter_clear)) }
        }
        ListItem.NoAgent -> ListEmpty(stringResource(if (Capability.PORTAL_READ in state.capabilities) R.string.inbox_no_agents_title else R.string.inbox_no_rooms), modifier.testTag("inbox-empty")) {
            if (onStart != null) SecondaryButton(onStart) { Text(startLabel) }
        }
        ListItem.NoMatch -> ListEmpty(stringResource(R.string.inbox_no_match), modifier.testTag("inbox-no-match")) { SecondaryButton(onClear) { Text(stringResource(R.string.inbox_filter_clear)) } }
        ListItem.RecentLoading -> SkeletonRow(text)
        ListItem.RecentEmpty -> Quiet(stringResource(R.string.inbox_recent_empty), text.testTag("recent-empty"))
        ListItem.RecentFailed -> InlineError(stringResource(R.string.search_recent_error), text.padding(vertical = Space.s1).testTag("recent-failed"), onRetry = vm::openRecent)
        is ListItem.Starting -> StartingRow(item.start.hostName, item.start.engine, row.testTag(item.key))
        is ListItem.Row -> when (val entry = item.entry) {
            is InboxEntry.AgentRow -> AgentInboxRow(
                entry, state.ownLines[entry.agent.id], selectedKey == entry.agent.id, now,
                onClick = { nav.openConversation(entry.agent.id) }, onLongClick = if (item.recent) null else ({ onLongPress(entry.agent.id) }), modifier = row,
            )
            is InboxEntry.RoomRow -> {
                val key = ConversationKeys.room(entry.room.id)
                RoomInboxRow(entry, state.ownLines[key], selectedKey == key, now, onClick = { nav.openConversation(key) }, onLongClick = if (item.recent) null else ({ onLongPress(key) }), modifier = row)
            }
        }
        is ListItem.Needs -> when (val needs = item.item) {
            is NeedsYouItem.Agent -> NeedsAgentRow(
                needs, unread = state.unreadAgents[needs.agent.id] ?: 0,
                selected = selectedKey == needs.agent.id, now = now, canAnswer = state.canAnswer,
                answering = needs.agent.id in state.answering || actions[needs.key] == ActionState.Running,
                onClick = { nav.openConversation(needs.agent.id) }, onLongClick = { onLongPress(needs.agent.id) },
                onChoice = { onAnswer(needs.agent, it) }, modifier = row,
            )
            is NeedsYouItem.FailedSend -> FailedSendRow(
                needs, sendTargetName(state, needs), state.failedTexts[needs.sendId], now,
                onOpen = { nav.openConversation(needs.conversation) }, onDiscard = { vm.discardSend(needs.sendId) }, modifier = row,
            )
            is NeedsYouItem.UnknownStart -> UnknownStartRow(
                needs, checking = actions[needs.key] == ActionState.Running, stillUnknown = actions[needs.key] is ActionState.Failed, now = now,
                onCheck = { vm.checkStart(needs.start.clientMessageId) }, onDiscard = { vm.discardStart(needs.start.clientMessageId) }, modifier = row,
            )
            // These stand with their owners: Overview, Hosts and Accounts.
            is NeedsYouItem.Approval, is NeedsYouItem.SignIn -> Unit
        }
    }
}

/** Who a failed send was for: the agent, the room, or neither (gone since). */
@Composable
internal fun sendTargetName(state: InboxUiState, item: NeedsYouItem.FailedSend): String {
    val target = state.sendTargets[item.conversation]
    return target?.agent?.let { agentNameText(it) } ?: target?.room?.title?.takeIf { it.isNotBlank() }
        ?: stringResource(if (ConversationKeys.isRoom(item.conversation)) R.string.inbox_failed_room else R.string.inbox_failed_chat)
}

/** A part of the list that did not load; what was read before stays. */
@Composable
internal fun ScopeProblem(error: ScopeError, modifier: Modifier, onRetry: () -> Unit) {
    val message = stringResource(when (error.scope) {
        InboxScope.Agents -> R.string.inbox_error_agents
        InboxScope.Rooms -> R.string.inbox_error_rooms
        InboxScope.Approvals -> R.string.inbox_error_approvals
    })
    val asOf = error.asOf?.let { stringResource(R.string.inbox_as_of, DateFormat.getTimeInstance(DateFormat.SHORT).format(Date(it))) }
    InlineError(message, modifier.testTag("inbox-error:${error.scope.name.lowercase()}"), asOf = asOf, onRetry = onRetry)
}

/** A heading that folds what is below it. */
@Composable
private fun FoldHeader(title: String, count: Int?, open: Boolean, onToggle: () -> Unit, modifier: Modifier = Modifier) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    val turn by animateFloatAsState(if (open) 90f else 0f, if (rememberAnimationsEnabled()) tween(Motion.CROSSFADE_MS) else snap(), label = "fold")
    val said = stringResource(if (open) R.string.inbox_recent_open else R.string.inbox_recent_closed)
    Row(
        modifier.padding(top = Space.s2).fillMaxWidth().clickable(role = Role.Button, onClick = onToggle).semantics(mergeDescendants = true) { heading(); stateDescription = said }
            .heightIn(min = Size.TouchMin).padding(horizontal = Layout.gutter),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s1),
    ) {
        Icon(AppIcons.Chevron, null, Modifier.size(glyphSize(Size.IconInline)).rotate(turn), tint = muted)
        Text(title, style = MaterialTheme.typography.sectionHeader, color = muted)
        if (count != null) Text(count.toString(), Modifier.padding(start = Space.s1), style = MaterialTheme.typography.sectionHeader.tabular, color = muted)
    }
}

/** One muted sentence where rows would be. */
@Composable
private fun Quiet(text: String, modifier: Modifier = Modifier) {
    Text(text, modifier.padding(vertical = Space.s2), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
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

/** The Agents badge: how many chats need the operator, from the same derivation as the list. */
fun inboxBadge(session: SessionGraph): Flow<NavBadge> =
    combine(inboxSources(session, flowOf(UnreadSnapshot())), InboxDiscards.of(session)) { sources, discarding -> inboxBadgeOf(buildInboxUi(sources.copy(discarding = discarding))) }
        .distinctUntilChanged()

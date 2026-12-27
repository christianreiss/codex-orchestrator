package io.uggs.orchestrator.feature.conversation

import androidx.compose.animation.core.animateFloat
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.OrchestratorApp
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.core.model.NeedsKind
import io.uggs.orchestrator.core.model.RoomPushMode
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppMenu
import io.uggs.orchestrator.ui.components.AppScaffold
import io.uggs.orchestrator.ui.components.ConfirmDialog
import io.uggs.orchestrator.ui.components.EmptyState
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.ErrorState
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.MenuHeading
import io.uggs.orchestrator.ui.components.PresenceAvatar
import io.uggs.orchestrator.ui.components.RoomAvatar
import io.uggs.orchestrator.ui.components.RowDivider
import io.uggs.orchestrator.ui.components.StateAction
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.components.contentWidth
import io.uggs.orchestrator.ui.components.roomIcon
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.rememberHaptics
import io.uggs.orchestrator.ui.theme.tabular
import kotlinx.coroutines.delay

/**
 * The conversation: a direct chat or a room, by [key] (`<session id>` or `room:<id>`). [inPane]: the
 * right pane of the two-pane Inbox (no back arrow, the list pane owns the banner).
 */
@Composable
fun ConversationEntry(session: SessionGraph, key: String, nav: AppNavigator, inPane: Boolean, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val graph = OrchestratorApp.from(context).graph
    val target = remember(key) { ConversationTarget.of(key) }
    val vm: ConversationViewModel = viewModel(key = "conversation:" + session.connection.owner + ":" + key) {
        ConversationViewModel(session, target, context.applicationContext, graph.unread, graph.dictation, graph.clock, graph::recorder)
    }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    DisposableEffect(vm, lifecycle) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_RESUME -> vm.visible(true)
                Lifecycle.Event.ON_PAUSE -> vm.visible(false)
                else -> Unit
            }
        }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer); vm.visible(false) }
    }
    ConversationScreen(vm, nav, inPane, modifier)
}

/** Wall-clock now, ticking every second only while [active] (working timers, retry countdowns). */
@Composable
internal fun rememberNow(active: Boolean): Long {
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(active) {
        now = System.currentTimeMillis()
        while (active) { delay(1_000); now = System.currentTimeMillis() }
    }
    return now
}

private enum class Sheet { None, Info, Members, Attach }

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ConversationScreen(vm: ConversationViewModel, nav: AppNavigator, inPane: Boolean, modifier: Modifier) {
    val ui by vm.ui.collectAsStateWithLifecycle()
    val stop by vm.stop.collectAsStateWithLifecycle()
    val endConference by vm.endConference.collectAsStateWithLifecycle()
    val snackbar = remember { SnackbarHostState() }
    val resources = androidx.compose.ui.platform.LocalResources.current
    val haptics = rememberHaptics()
    var sheet by rememberSaveable { mutableStateOf(Sheet.None) }
    var menu by remember { mutableStateOf(false) }

    LaunchedEffect(vm) {
        vm.effect.collect { effect ->
            val text = when (effect) {
                is ConversationEffect.Problem -> resources.getString(problemRes(effect.problem))
                ConversationEffect.DictationOffNetwork -> resources.getString(R.string.chat_dictation_off_network)
                ConversationEffect.DictationBusy -> resources.getString(R.string.chat_dictation_busy)
                ConversationEffect.DictationNoSpeech -> resources.getString(R.string.chat_dictation_no_speech)
                is ConversationEffect.AttachRefused -> resources.getString(attachRefusalRes(effect.reason))
                ConversationEffect.Copied -> resources.getString(R.string.chat_copied)
                ConversationEffect.MicPermission -> resources.getString(R.string.chat_mic_permission)
                ConversationEffect.CameraPermission -> resources.getString(R.string.chat_camera_permission)
            }
            snackbar.showSnackbar(text)
        }
    }

    val header = ui.header
    val room = ui.target is ConversationTarget.Room
    val title = headerTitle(ui)
    // Launchers and the camera's target live here, above everything a prompt change recomposes.
    val media = rememberComposerMedia(vm)
    val focus = remember { androidx.compose.ui.focus.FocusRequester() }

    // The keyboard leaves little room at large text: while it is up, the strip under the bar gives its place to the chat, the question and the field.
    val typing = WindowInsets.isImeVisible
    val openInfo = { sheet = if (room) Sheet.Members else Sheet.Info }
    AppScaffold(
        title = title,
        modifier = modifier.testTag("screen-conversation"),
        onBack = if (inPane) null else nav::back,
        showBanner = !inPane,
        titleContent = { HeaderTitle(ui, title, wide = inPane, onClick = openInfo) },
        barHeight = if (Layout.largeText) null else 60.dp,
        actions = {
            IconButton(openInfo, Modifier.testTag("conversation-info")) {
                Icon(if (room) AppIcons.People else AppIcons.About, stringResource(if (room) R.string.chat_show_members else R.string.chat_agent_info), tint = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            if (hasMenu(ui)) Box {
                IconButton({ menu = true }, Modifier.testTag("conversation-menu")) { Icon(AppIcons.More, stringResource(R.string.chat_more), tint = MaterialTheme.colorScheme.onSurfaceVariant) }
                OverflowMenu(ui, menu, onDismiss = { menu = false }, vm = vm, nav = nav)
            }
        },
    ) { padding ->
        // At large text the bar has one line of room: the state and the host stand under it.
        if (Layout.largeText && !typing) HeaderStrip(ui, title)
        Box(Modifier.weight(1f).fillMaxWidth()) {
            when (val body = ui.body) {
                BodyState.Loading -> ConversationSkeleton()
                is BodyState.Failed -> ErrorState(stringResource(R.string.chat_error_title), body = stringResource(errorBodyRes(body.error)), onRetry = vm::refresh)
                BodyState.Unavailable -> EmptyState(stringResource(R.string.chat_unavailable_title), Modifier.testTag("conversation-unavailable"),
                    icon = AppIcons.Room, body = stringResource(R.string.chat_unavailable_body), tone = StatusTone.Neutral,
                    primary = StateAction(stringResource(R.string.chat_back_to_inbox), nav::openInbox))
                BodyState.Hidden -> EmptyState(stringResource(R.string.chat_hidden_title), Modifier.testTag("conversation-hidden"),
                    icon = AppIcons.Lock, body = stringResource(R.string.chat_hidden_body), tone = StatusTone.Neutral)
                BodyState.Ready -> Timeline(ui, vm, onReply = vm::replyTo)
            }
            // Snackbars sit at the bottom of the timeline, above the decision bar and the composer: never over the field (DESIGN ACC-3).
            SnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter).testTag("conversation-snackbar"))
        }
        // The composer stays while the first load fails: sends queue in the outbox as they do offline.
        if (ui.body == BodyState.Ready || ui.body == BodyState.Loading || ui.body is BodyState.Failed) {
            StaleStrip(ui, onRetry = vm::refresh)
            ComposerFirst(
                decision = ui.decision?.let { decision -> { DecisionBar(decision, vm) } },
                composer = { Composer(ui, vm, media, focus, onAttach = { sheet = Sheet.Attach }, Modifier.padding(bottom = padding.calculateBottomPadding())) },
            )
        } else Box(Modifier.padding(bottom = padding.calculateBottomPadding()))
    }

    when (sheet) {
        Sheet.Info -> AgentInfoSheet(ui, title, nav, onDismiss = { sheet = Sheet.None })
        Sheet.Members -> MembersSheet(header, title, nav, onDismiss = { sheet = Sheet.None }, onEnd = { sheet = Sheet.None; vm.askEndConference() })
        Sheet.Attach -> AttachSheet(onDismiss = { sheet = Sheet.None }, media)
        Sheet.None -> Unit
    }

    (stop as? ConfirmState.Open)?.let { state ->
        ConfirmDialog(
            title = stringResource(R.string.chat_stop_title), body = stringResource(R.string.chat_stop_body),
            confirmLabel = stringResource(R.string.chat_stop_confirm),
            onConfirm = { haptics.reject(); vm.confirmStop() }, onDismiss = vm::dismissStop,
            destructive = true, busy = state.busy, error = if (state.failed) stringResource(R.string.chat_stop_failed) else null,
            busyLabel = stringResource(R.string.action_stopping),
        )
    }
    (endConference as? ConfirmState.Open)?.let { state ->
        ConfirmDialog(
            title = stringResource(R.string.chat_end_title), body = stringResource(R.string.chat_end_body),
            confirmLabel = stringResource(R.string.chat_end_conference),
            onConfirm = { haptics.reject(); vm.confirmEndConference() }, onDismiss = vm::dismissEndConference,
            destructive = true, busy = state.busy, error = if (state.failed) stringResource(R.string.chat_end_failed) else null,
            busyLabel = stringResource(R.string.action_ending),
        )
    }
}

/** Connection advice only for transport failures; a server-side failure is not the operator's connection. */
private fun errorBodyRes(error: io.uggs.orchestrator.core.network.AppError): Int = when (error) {
    io.uggs.orchestrator.core.network.AppError.Offline, io.uggs.orchestrator.core.network.AppError.Timeout,
    io.uggs.orchestrator.core.network.AppError.Tls -> R.string.chat_error_body
    is io.uggs.orchestrator.core.network.AppError.Local -> if (error.cause is java.io.IOException) R.string.chat_error_body else R.string.chat_error_body_server
    else -> R.string.chat_error_body_server
}

internal fun problemRes(problem: ConversationProblem): Int = when (problem) {
    ConversationProblem.Offline -> R.string.chat_problem_offline
    ConversationProblem.Follow, ConversationProblem.PushMode -> R.string.chat_problem_follow
    ConversationProblem.Withdraw -> R.string.chat_problem_withdraw
    ConversationProblem.Answer -> R.string.chat_problem_answer
    ConversationProblem.ResolveNotice -> R.string.chat_problem_resolve
    ConversationProblem.Acknowledge -> R.string.chat_problem_acknowledge
    ConversationProblem.Plan -> R.string.chat_problem_plan
    ConversationProblem.Attach -> R.string.chat_attach_unreadable
    ConversationProblem.Dictation -> R.string.chat_dictation_failed
    ConversationProblem.Generic -> R.string.chat_problem_generic
}

internal fun attachRefusalRes(reason: io.uggs.orchestrator.data.attachments.AttachRefusal): Int = when (reason) {
    io.uggs.orchestrator.data.attachments.AttachRefusal.Empty -> R.string.chat_attach_empty
    io.uggs.orchestrator.data.attachments.AttachRefusal.TooLarge -> R.string.chat_attach_too_large
    io.uggs.orchestrator.data.attachments.AttachRefusal.TooMany -> R.string.chat_attach_too_many
    io.uggs.orchestrator.data.attachments.AttachRefusal.TotalTooLarge -> R.string.chat_attach_total
}

@Composable
private fun headerTitle(ui: ConversationUi): String {
    val header = ui.header
    return when (ui.target) {
        is ConversationTarget.Room -> header.title ?: stringResource(R.string.chat_room_untitled)
        is ConversationTarget.Direct -> header.title ?: header.shortId?.let { stringResource(R.string.chat_session_short, it) } ?: stringResource(R.string.chat_unnamed)
    }
}

/** A part of the head's second line in the ink of its state. [stable] has no ticking seconds (TalkBack). */
internal data class HeadState(val text: String, val stable: String, val color: Color, val strong: Boolean = true)

/** What the agent does, and what it waits for: "Working 2m 11s · Question". That a waiting agent is ready goes without saying. */
@Composable
internal fun headStates(ui: ConversationUi): List<HeadState> {
    val need = ui.header.needs?.let { kind ->
        val word = stringResource(if (kind == NeedsKind.Question) R.string.inbox_kind_question else R.string.inbox_kind_attention)
        HeadState(word, word, StatusTone.Attention.colors().foreground)
    }
    val state = when {
        need != null && ui.header.status == HeaderStatus.Ready -> null
        // The card of the question says that its buttons wait; here one word leaves room for the question.
        need != null && ui.header.status == HeaderStatus.Busy -> stringResource(R.string.inbox_word_busy).let { HeadState(it, it, MaterialTheme.colorScheme.onSurface) }
        else -> headState(ui)
    }
    return listOfNotNull(state, need)
}

@Composable
private fun headState(ui: ConversationUi): HeadState? {
    val header = ui.header
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    header.room?.let { room ->
        // A closed room says so; live presence above "This room is closed" would contradict it.
        val text = if (room.status != "open") stringResource(R.string.chat_status_room_closed) else header.roomCounts?.let { counts ->
            if (counts.working > 0) stringResource(R.string.chat_room_counts_working, counts.online, counts.total,
                androidx.compose.ui.res.pluralStringResource(R.plurals.chat_room_working, counts.working, counts.working))
            else stringResource(R.string.chat_room_counts, counts.online, counts.total)
        } ?: return null
        val line = roomKindText(room.kind)?.takeIf { (header.roomCounts?.working ?: 0) == 0 }?.let { "$it · $text" } ?: text
        return HeadState(line, line, muted, strong = false)
    }
    val status = header.status ?: return null
    val now = rememberNow(status is HeaderStatus.Working)
    val ink = MaterialTheme.colorScheme.onSurface
    fun plain(word: String, color: Color = muted, strong: Boolean = false) = HeadState(word, word, color, strong)
    return when (status) {
        is HeaderStatus.Working -> {
            val word = stringResource(R.string.chat_status_working_plain)
            val since = status.since?.let { ((now - it) / 1000).takeIf { s -> s >= 0 } }
            HeadState(since?.let { stringResource(R.string.chat_status_working, durationText(it)) } ?: word, word, StatusTone.Working.colors().foreground)
        }
        HeaderStatus.Ready -> plain(stringResource(R.string.chat_status_ready), ink, strong = true)
        HeaderStatus.Busy -> plain(stringResource(R.string.chat_status_busy), ink, strong = true)
        HeaderStatus.Sleeping -> plain(stringResource(R.string.chat_status_sleeping))
        is HeaderStatus.Offline -> plain(status.lastSeen?.let { stringResource(R.string.chat_status_offline_seen, momentText(it)) } ?: stringResource(R.string.chat_status_offline))
        HeaderStatus.Ended -> plain(stringResource(R.string.chat_status_ended))
    }
}

/** What sort of room it is; a plain room says nothing about itself. */
@Composable
private fun roomKindText(kind: String?): String? = when (kind) {
    "group" -> stringResource(R.string.chat_kind_group)
    "host" -> stringResource(R.string.chat_kind_host)
    "project" -> stringResource(R.string.chat_kind_project)
    else -> null
}

/** "Working 2m 11s · build-02"; with room for it, also what the agent works on. */
@Composable
private fun StateLine(ui: ConversationUi, modifier: Modifier = Modifier, maxLines: Int = 1, task: Boolean = false) {
    val states = headStates(ui)
    val rest = listOfNotNull(ui.header.host.takeIf { ui.target is ConversationTarget.Direct }, ui.header.task.takeIf { task })
    if (states.isEmpty() && rest.isEmpty()) return
    Text(
        buildAnnotatedString {
            states.forEachIndexed { index, state ->
                if (index > 0) append(" · ")
                withStyle(SpanStyle(color = state.color, fontWeight = if (state.strong) FontWeight.Medium else null)) { append(state.text) }
            }
            rest.forEachIndexed { index, part -> if (index > 0 || states.isNotEmpty()) append(" · "); append(part) }
        },
        modifier.testTag("conversation-status"), maxLines = maxLines, overflow = TextOverflow.Ellipsis,
        style = MaterialTheme.typography.bodySmall.tabular, color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

@Composable
private fun HeaderTitle(ui: ConversationUi, title: String, wide: Boolean, onClick: () -> Unit) {
    val header = ui.header
    val room = ui.target is ConversationTarget.Room
    val label = stringResource(if (room) R.string.chat_show_members else R.string.chat_agent_info)
    val description = (listOf(title) + headStates(ui).map { it.stable } + listOfNotNull(header.host)).joinToString(", ")
    Row(
        Modifier.clip(AppShape.Chip).clickable(onClickLabel = label, role = Role.Button, onClick = onClick).heightIn(min = Size.TouchMin)
            .testTag("conversation-header").clearAndSetSemantics { contentDescription = description; heading() },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Space.s3),
    ) {
        if (room) {
            val counts = header.roomCounts
            RoomAvatar(counts?.online ?: 0, (counts?.working ?: 0) > 0, size = Size.AvatarBar, icon = roomIcon(header.room?.kind))
        } else PresenceAvatar(Engine.of(header.engine), header.presence, size = Size.AvatarBar, attention = header.needs != null)
        Column(Modifier.weight(1f, fill = false).padding(end = Space.s2)) {
            Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.titleSmall)
            if (!Layout.largeText) StateLine(ui, task = wide)
        }
    }
}

/** Large text: the state and the host under the app bar, where they have the whole width; a room shows its whole name there too. */
@Composable
private fun HeaderStrip(ui: ConversationUi, title: String) {
    Surface(color = MaterialTheme.colorScheme.surface) {
        Column(Modifier.fillMaxWidth().padding(horizontal = Layout.gutter, vertical = Space.s1).clearAndSetSemantics {},
            verticalArrangement = Arrangement.spacedBy(Space.s1)) {
            if (ui.target is ConversationTarget.Room) Text(title, Modifier.testTag("conversation-title"), maxLines = 4, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.titleSmall)
            StateLine(ui, maxLines = 2)
        }
    }
    RowDivider()
}

/** Without a single entry the head keeps the info button alone. */
private fun hasMenu(ui: ConversationUi): Boolean = when (ui.target) {
    is ConversationTarget.Direct -> (ui.header.canFollow && ui.header.followed != null) || ui.header.agent?.hostId != null || ui.header.canStop
    is ConversationTarget.Room -> ui.header.pushModes || ui.header.canEndConference
}

@Composable
private fun OverflowMenu(ui: ConversationUi, expanded: Boolean, onDismiss: () -> Unit, vm: ConversationViewModel, nav: AppNavigator) {
    val header = ui.header
    AppMenu(expanded, onDismiss) {
        when (ui.target) {
            is ConversationTarget.Direct -> {
                val followed = header.followed
                if (header.canFollow && followed != null) DropdownMenuItem(
                    // The quick sheet's toggle, as a menu item: the same words, the bell showing the state, a check when on (AN7 R1-39).
                    text = { Text(stringResource(R.string.inbox_quick_follow)) },
                    leadingIcon = { Icon(if (followed) AppIcons.Notifications else AppIcons.NotificationsOff, null) },
                    trailingIcon = { if (followed) Icon(AppIcons.Check, null) },
                    onClick = { onDismiss(); vm.setFollow(!followed) },
                    modifier = Modifier.testTag("menu-follow").semantics { toggleableState = ToggleableState(followed); role = Role.Switch },
                )
                header.agent?.hostId?.let { hostId ->
                    DropdownMenuItem(text = { Text(stringResource(R.string.chat_open_host)) }, leadingIcon = { Icon(AppIcons.Hosts, null) },
                        onClick = { onDismiss(); nav.openHost(hostId.toString()) }, modifier = Modifier.testTag("menu-host"))
                }
                if (header.canStop) DropdownMenuItem(
                    text = { Text(stringResource(R.string.chat_stop), color = MaterialTheme.colorScheme.error) },
                    leadingIcon = { Icon(AppIcons.Stop, null, tint = MaterialTheme.colorScheme.error) },
                    onClick = { onDismiss(); vm.askStop() }, modifier = Modifier.testTag("menu-stop"),
                )
            }
            is ConversationTarget.Room -> {
                if (header.pushModes) {
                    MenuHeading(stringResource(R.string.chat_push_title))
                    listOf(RoomPushMode.Follow to R.string.inbox_mode_follow, RoomPushMode.Default to R.string.inbox_mode_default, RoomPushMode.Mute to R.string.inbox_mode_mute)
                        .forEach { (mode, label) ->
                            DropdownMenuItem(
                                text = { Text(stringResource(label)) },
                                leadingIcon = { RadioButton(selected = header.pushMode == mode, onClick = null) },
                                onClick = { onDismiss(); vm.setPushMode(mode) },
                                // The drawn radio has no callback, so the row carries the role and the selection.
                                modifier = Modifier.testTag("menu-push-${mode.wire}").semantics { role = Role.RadioButton; selected = header.pushMode == mode },
                            )
                        }
                    if (header.canEndConference) RowDivider(Modifier.padding(vertical = Space.s1))
                }
                if (header.canEndConference) DropdownMenuItem(
                    text = { Text(stringResource(R.string.chat_end_conference), color = MaterialTheme.colorScheme.error) },
                    leadingIcon = { Icon(AppIcons.Stop, null, tint = MaterialTheme.colorScheme.error) },
                    onClick = { onDismiss(); vm.askEndConference() }, modifier = Modifier.testTag("menu-end-conference"),
                )
            }
        }
    }
}

@Composable
private fun ConversationSkeleton() {
    // The shape of what arrives: unframed reply lines, an own bubble on the right, more reply lines.
    val alpha = if (io.uggs.orchestrator.ui.theme.rememberAnimationsEnabled()) {
        androidx.compose.animation.core.rememberInfiniteTransition(label = "skeleton").animateFloat(0.55f, 1f,
            androidx.compose.animation.core.infiniteRepeatable(androidx.compose.animation.core.tween(900), androidx.compose.animation.core.RepeatMode.Reverse), label = "alpha").value
    } else 1f
    val loading = stringResource(R.string.loading)
    val fill = MaterialTheme.colorScheme.surfaceContainer
    val line: @Composable (Float) -> Unit = { width ->
        Box(Modifier.fillMaxWidth(width).height(Space.s4).background(fill, AppShape.Chip))
    }
    Column(
        Modifier.fillMaxSize().contentWidth(MaxWidth.Chat).padding(horizontal = Layout.gutter, vertical = Space.s4)
            .testTag("conversation-loading").clearAndSetSemantics { contentDescription = loading }.alpha(alpha),
        verticalArrangement = Arrangement.spacedBy(Space.s2, Alignment.Bottom),
    ) {
        line(0.9f); line(0.75f); line(0.4f)
        Spacer(Modifier.height(Space.s3))
        Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterEnd) {
            Box(Modifier.fillMaxWidth(0.6f).height(Space.s8 + Space.s2).background(fill, AppShape.Bubble))
        }
        Spacer(Modifier.height(Space.s3))
        line(0.85f); line(0.65f)
    }
}

/**
 * The decision bar above the composer, with the composer measured first: a Column hands out space in
 * declaration order, so in a short window (a tablet in landscape at large text with the keyboard up) the bar's
 * 40 % share left the composer a 14 dp sliver. The composer keeps its whole height; the bar gets what is left,
 * still within its own cap, and scrolls its question inside (its choices stay pinned).
 */
@Composable
private fun ComposerFirst(decision: (@Composable () -> Unit)?, composer: @Composable () -> Unit) {
    Layout(contents = listOf(decision ?: {}, composer)) { (bar, field), constraints ->
        val loose = constraints.copy(minHeight = 0)
        val fields = field.map { it.measure(loose) }
        val fieldHeight = fields.sumOf { it.height }
        val bars = bar.map { it.measure(loose.copy(maxHeight = (constraints.maxHeight - fieldHeight).coerceAtLeast(0))) }
        val width = if (constraints.hasBoundedWidth) constraints.maxWidth else (fields + bars).maxOfOrNull { it.width } ?: 0
        layout(width, (bars.sumOf { it.height } + fieldHeight).coerceIn(constraints.minHeight, constraints.maxHeight)) {
            var y = 0
            (bars + fields).forEach { it.placeRelative(0, y); y += it.height }
        }
    }
}

package io.uggs.orchestrator.chat.ui

import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SmallFloatingActionButton
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.chat.ChatNotifications
import io.uggs.orchestrator.chat.data.ChatFileStore
import io.uggs.orchestrator.chat.data.Message
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppMenu
import io.uggs.orchestrator.ui.components.AppScaffold
import io.uggs.orchestrator.ui.components.ConfirmDialog
import io.uggs.orchestrator.ui.components.EmptyState
import io.uggs.orchestrator.ui.components.ErrorState
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.QuietButton
import io.uggs.orchestrator.ui.components.SkeletonList
import io.uggs.orchestrator.ui.components.StateAction
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.contentWidth
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import kotlinx.coroutines.launch
import java.time.LocalTime
import java.util.concurrent.atomic.AtomicBoolean

/** What is open above the conversation. */
private sealed interface Over {
    data object Add : Over
    data object Model : Over
    data object Rename : Over
    data object Move : Over
    data object Delete : Over
    data object Files : Over
    data class Retry(val message: Message) : Over
    data class Details(val message: Message) : Over
}

/** One conversation, or the page where a new one begins. [onList] opens the list; null where it stands beside the page. */
@Composable
internal fun ChatScreen(session: SessionGraph, vm: ChatViewModel, list: ChatListViewModel, files: ChatFileStore, navigator: AppNavigator, project: String?, message: String?, onList: (() -> Unit)?) {
    // With the lifecycle: in the background nobody watches, so the server lets go of the stream and says by push that the answer is ready.
    val ui by vm.ui.collectAsStateWithLifecycle()
    val rows by vm.rows.collectAsStateWithLifecycle()
    val sidebar by list.ui.collectAsStateWithLifecycle()
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val resources = LocalResources.current
    val focus = remember { FocusRequester() }
    var over by remember { mutableStateOf<Over?>(null) }
    var marked by remember { mutableStateOf<String?>(null) }
    fun say(text: Int) { scope.launch { snackbar.showSnackbar(resources.getString(text)) } }
    val media = rememberChatMedia(vm::picking, vm::attach, ::say)
    val voice = rememberChatVoice(session, ui, vm, navigator, project) { scope.launch { snackbar.showSnackbar(it) } }
    val downloads = rememberChatDownloads(session, files) { scope.launch { snackbar.showSnackbar(it) } }

    LaunchedEffect(vm) {
        vm.effect.collect { effect ->
            when (effect) {
                is ChatEffect.Opened -> navigator.openChatConversation(effect.id)
                ChatEffect.Gone -> navigator.openChat()
                is ChatEffect.ToMessage -> marked = effect.id
            }
        }
    }
    var revealed by rememberSaveable { mutableStateOf<String?>(null) }
    LaunchedEffect(message) { if (message != null && message != revealed) { revealed = message; vm.reveal(message) } }
    // Opened, or something arrived while somebody looks: the server is told.
    var resumed by remember { mutableStateOf(false) }
    val context = LocalContext.current
    LifecycleResumeEffect(vm) { resumed = true; vm.id?.let { ChatNotifications.opened(context, it) }; onPauseOrDispose { resumed = false } }
    val unread = ui.thread?.detail?.conversation?.unread == true
    LaunchedEffect(resumed) { if (resumed) vm.readPreferred() }
    LaunchedEffect(resumed, unread) { if (resumed && unread) vm.seen() }
    // The same for an answer that ended on the screen: without that word the server tells the user's devices about it.
    var answered by remember(vm) { mutableStateOf(false) }
    LaunchedEffect(resumed, ui.running) { if (ui.running) answered = true else if (answered && resumed) { answered = false; vm.seen() } }

    val conversation = ui.thread?.detail?.conversation
    val projectName = (conversation?.projectId ?: project)?.let { id -> sidebar.projects.firstOrNull { it.id == id }?.name }
    // Until it was read, the list may know its name.
    val title = if (vm.id == null) "" else ui.title.ifBlank { sidebar.rows?.firstOrNull { it.id == vm.id }?.title.orEmpty() }.ifBlank { stringResource(R.string.ichat_new) }
    val actions = remember(vm, navigator) {
        ChatActions(
            openFile = navigator::openChatFile, openDocument = { navigator.openChatDocument(vm.id.orEmpty(), it.id, it.version) }, edit = { vm.edit(it); runCatching { focus.requestFocus() } },
            retry = { vm.retry(it) }, retryWith = { over = Over.Retry(it) }, branch = vm::branch, details = { over = Over.Details(it) }, decide = vm::decide,
            readAloud = { voice.readAloud(it) }, downloadAll = { downloads.answer(vm.id.orEmpty(), it.id) },
        )
    }

    CompositionLocalProvider(LocalChatFiles provides files) {
        AppScaffold(
            title, Modifier.testTag("screen-chat"), subtitle = projectName,
            leading = onList?.let { open -> { IconButton(open, Modifier.testTag("chat-open-list")) { Icon(AppIcons.ChatList, stringResource(R.string.ichat_list_open)) } } },
            actions = {
                if (vm.id != null) {
                    IconButton({ navigator.openChat() }, Modifier.testTag("chat-bar-new")) { Icon(AppIcons.NewChat, stringResource(R.string.ichat_new), Modifier.size(22.dp)) }
                    if (conversation != null) BarMenu(ui, vm, rows, { over = it }, { format -> downloads.export(vm.id, title, format) })
                }
            },
        ) { padding ->
            Column(Modifier.weight(1f).fillMaxWidth()) {
                val server = ui.server
                when {
                    server == null && ui.status.error != null && ui.thread?.detail == null -> ErrorState(stringResource(R.string.ichat_status_failed), body = ui.status.error?.let { errorText(it) }, onRetry = vm::refresh)
                    server?.enabled == false -> EmptyState(stringResource(R.string.ichat_off_title), icon = AppIcons.Chat, body = stringResource(R.string.ichat_off_body), tone = StatusTone.Neutral)
                    ui.missing -> EmptyState(stringResource(R.string.ichat_missing_title), icon = AppIcons.Chat, body = stringResource(R.string.ichat_missing_body), tone = StatusTone.Neutral, primary = StateAction(stringResource(R.string.ichat_new)) { navigator.openChat() })
                    else -> {
                        Box(Modifier.weight(1f).fillMaxWidth()) {
                            if (vm.id == null) Greeting(ui, session.me.me.collectAsStateWithLifecycle().value.data?.name, projectName, Modifier.fillMaxSize())
                            else Conversation(ui, rows, vm, RowContext(server?.engines.orEmpty(), locked = ui.running || ui.sending || !ui.canWrite, ui.deciding, ui.undecided, server?.voice?.offered == true, voice.reading, marked), actions, { marked = null }, Modifier.fillMaxSize())
                            // Above the field, never over it.
                            SnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter))
                        }
                        Status(ui, vm::refresh)
                        ChatComposer(ui, vm, ComposerActions({ over = Over.Add }, { over = Over.Model }, voice.dictate, voice.talk, voice.dictation), focus, Modifier.padding(padding))
                    }
                }
            }
        }
        voice.Overlay(actions)
        when (val open = over) {
            Over.Add -> AddSheet(ui, vm, media) { over = null }
            Over.Model -> ModelSheet(ui.server?.engines.orEmpty(), ui.selection, vm::select, { over = null })
            Over.Rename -> RenameDialog(ui.title, vm::rename) { over = null }
            Over.Move -> MoveSheet(sidebar.projects, conversation?.projectId, vm::move) { over = null }
            Over.Delete -> ConfirmDialog(stringResource(R.string.ichat_delete_title), stringResource(R.string.ichat_delete_body, title), stringResource(R.string.ichat_delete), { over = null; vm.delete() }, { over = null }, destructive = true)
            Over.Files -> ConversationFilesSheet(ui.thread?.detail?.documents.orEmpty(), conversationFiles(ui.thread?.messages.orEmpty()), actions) { over = null }
            is Over.Retry -> RetrySheet(ui, open.message, vm) { over = null }
            is Over.Details -> DetailsSheet(ui, open.message) { over = null }
            null -> Unit
        }
    }
}

@Composable
private fun BarMenu(ui: ChatUi, vm: ChatViewModel, rows: List<ChatRow>, open: (Over) -> Unit, export: (String) -> Unit) {
    val conversation = ui.thread?.detail?.conversation ?: return
    var shown by remember { mutableStateOf(false) }
    val documents = ui.thread.detail.documents.isNotEmpty() || remember(rows) { conversationFiles(ui.thread.messages).isNotEmpty() }
    @Composable fun entry(label: Int, tag: String, danger: Boolean = false, onClick: () -> Unit) =
        DropdownMenuItem({ Text(stringResource(label), color = if (danger) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface) }, { shown = false; onClick() }, Modifier.testTag(tag))
    Box {
        IconButton({ shown = true }, Modifier.testTag("chat-menu")) { Icon(AppIcons.More, stringResource(R.string.ichat_menu)) }
        AppMenu(shown, { shown = false }) {
            if (documents) entry(R.string.ichat_files, "menu-files") { open(Over.Files) }
            if (conversation.temporaryUntil == null) {
                entry(R.string.ichat_rename, "menu-rename") { open(Over.Rename) }
                entry(if (conversation.pinned) R.string.ichat_unpin else R.string.ichat_pin, "menu-pin") { vm.pin(!conversation.pinned) }
                entry(R.string.ichat_move, "menu-move") { open(Over.Move) }
                entry(if (conversation.archived) R.string.ichat_unarchive else R.string.ichat_archive, "menu-archive") { vm.archive(!conversation.archived) }
            }
            entry(R.string.ichat_export_pdf, "menu-export-pdf") { export("pdf") }
            entry(R.string.ichat_export_docx, "menu-export-docx") { export("docx") }
            entry(R.string.ichat_export_md, "menu-export-md") { export("md") }
            entry(R.string.ichat_delete, "menu-delete", danger = true) { open(Over.Delete) }
        }
    }
}

@Composable
private fun Greeting(ui: ChatUi, name: String?, project: String?, modifier: Modifier) {
    val hour = remember { LocalTime.now().hour }
    val first = name?.trim()?.substringBefore(' ')?.takeIf { it.isNotEmpty() }
    val words = stringResource(when (hour) { in 5..11 -> R.string.ichat_morning; in 12..17 -> R.string.ichat_afternoon; else -> R.string.ichat_evening })
    Column(modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(Space.s6), verticalArrangement = Arrangement.spacedBy(Space.s3, Alignment.CenterVertically), horizontalAlignment = Alignment.CenterHorizontally) {
        if (ui.canWrite || ui.server == null) Text(if (first == null) words else stringResource(R.string.ichat_greeting, words, first), Modifier.semantics { heading() }.testTag("chat-greeting"), style = MaterialTheme.typography.headlineSmall, textAlign = TextAlign.Center)
        if (project != null) Text(stringResource(R.string.ichat_in_project, project), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
        if (ui.memoryOff) Text(stringResource(R.string.ichat_memory_off_hint), Modifier.testTag("chat-memory-off-note"), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
        if (ui.temporary) Text(stringResource(R.string.ichat_temporary_hint), Modifier.testTag("chat-temporary-note"), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
    }
}

/** One quiet line above the field, only when something is not as usual. */
@Composable
private fun Status(ui: ChatUi, onRetry: () -> Unit) {
    // What is shown may be old, so nothing can be sent behind it.
    val stale = !ui.current && ui.thread?.detail != null && ui.thread.error != null
    val waiting = ui.thread?.detail?.conversation?.waitingFor.orEmpty()
    val text = when {
        ui.server?.enabled == true && !ui.canWrite -> stringResource(reasonText(ui.server?.reason))
        stale -> stringResource(R.string.ichat_conversation_old)
        ui.running && ui.thread?.connected == false -> stringResource(R.string.ichat_reconnecting)
        !ui.running && waiting.isNotEmpty() -> stringResource(R.string.ichat_waiting_for, waiting.joinToString(", "))
        else -> null
    } ?: return
    Row(Modifier.padding(horizontal = Layout.gutter, vertical = Space.s1).contentWidth(MaxWidth.Chat), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
        Text(text, Modifier.weight(1f, fill = false).testTag("chat-status").semantics { liveRegion = LiveRegionMode.Polite }, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        if (stale) QuietButton(onRetry, Modifier.testTag("chat-status-retry")) { Text(stringResource(R.string.action_retry)) }
    }
}

/** The messages. The list follows an answer while the reader is at its end; whoever scrolled up is left where they are. */
@Composable
private fun Conversation(ui: ChatUi, rows: List<ChatRow>, vm: ChatViewModel, context: RowContext, actions: ChatActions, onShown: () -> Unit, modifier: Modifier) {
    val thread = ui.thread
    val state = rememberLazyListState()
    val scope = rememberCoroutineScope()
    val keyboard = LocalFocusManager.current
    var follow by rememberSaveable { mutableStateOf(true) }
    val atEnd by remember { derivedStateOf { !state.canScrollForward } }
    // True while the page itself moves the list. Every other move away from the end, by finger, keys or TalkBack, lets go; coming back to it holds on again.
    val own = remember { AtomicBoolean(false) }
    suspend fun toEnd() { own.set(true); try { state.scrollToItem((state.layoutInfo.totalItemsCount - 1).coerceAtLeast(0)) } finally { own.set(false) } }
    LaunchedEffect(Unit) { snapshotFlow { state.isScrollInProgress to state.canScrollForward }.collect { (moving, more) -> if (!more) follow = true else if (moving && !own.get()) follow = false } }
    val asked = rows.lastOrNull { it is ChatRow.Question }?.key
    var seenQuestion by rememberSaveable { mutableStateOf<String?>(null) }
    LaunchedEffect(asked) { if (asked != null && asked != seenQuestion) { seenQuestion = asked; if (context.marked == null) follow = true } }
    LaunchedEffect(rows, follow) { if (follow && rows.isNotEmpty() && !state.isScrollInProgress) toEnd() }
    // The keyboard makes the page smaller: its end stays in view.
    LaunchedEffect(Unit) { snapshotFlow { state.layoutInfo.viewportSize }.collect { if (follow && state.layoutInfo.totalItemsCount > 0) toEnd() } }
    // The message may stand on another branch, whose rows come a moment later.
    val markedAt = if (context.marked == null) -1 else rows.indexOfFirst { it.message.id == context.marked }
    LaunchedEffect(context.marked, markedAt >= 0) { if (markedAt >= 0) { follow = false; state.scrollToItem(markedAt) } }
    Box(modifier.fillMaxWidth()) {
        if (thread?.detail == null) {
            // In place of the list, which would lie over it and take every tap.
            if (thread?.error != null) ErrorState(stringResource(R.string.ichat_conversation_failed), body = errorText(thread.error), onRetry = vm::refresh)
            else SkeletonList(Modifier.padding(Layout.gutter), count = 4)
            return@Box
        }
        LazyColumn(Modifier.fillMaxSize().testTag("chat-messages").pointerInput(Unit) { detectTapGestures { keyboard.clearFocus() } }, state, contentPadding = PaddingValues(horizontal = Layout.gutter, vertical = Space.s3)) {
            itemsIndexed(rows, key = { _, row -> row.key }, contentType = { _, row -> row::class }) { index, row ->
                Column(Modifier.contentWidth(MaxWidth.Chat)) {
                    Spacer(Modifier.height(gapBefore(row, rows.getOrNull(index - 1))))
                    ChatRowView(row, context, actions)
                }
            }
            item("end") {
                val until = thread?.detail?.conversation?.temporaryUntil
                Column(Modifier.contentWidth(MaxWidth.Chat).heightIn(min = 1.dp)) {
                    if (until != null) {
                        Text(stringResource(R.string.ichat_temporary_until, timeText(until)), Modifier.padding(top = Space.s4), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        QuietButton(vm::keep, flush = true) { Text(stringResource(R.string.ichat_temporary_keep)) }
                    }
                }
            }
        }
        // At the right, because what a card asks is decided at the left.
        if (!atEnd && !follow) SmallFloatingActionButton(
            { follow = true; onShown(); scope.launch { toEnd() } }, Modifier.align(Alignment.BottomEnd).padding(horizontal = Layout.gutter, vertical = Space.s3).size(Size.TouchMin).testTag("chat-to-end"), shape = AppShape.Pill,
            containerColor = AppTheme.status.control, contentColor = MaterialTheme.colorScheme.onSurface,
        ) { Icon(AppIcons.ToEnd, stringResource(R.string.ichat_to_end), Modifier.size(Size.IconSmall)) }
    }
}

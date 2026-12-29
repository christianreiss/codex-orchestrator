package io.uggs.orchestrator.chat.ui

import android.content.ClipData
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.viewmodel.compose.viewModel
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.chat.data.ChatDocument
import io.uggs.orchestrator.chat.data.document
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.feature.conversation.markdown.MarkdownBlock
import io.uggs.orchestrator.feature.conversation.markdown.MdBlock
import io.uggs.orchestrator.feature.conversation.markdown.annotate
import io.uggs.orchestrator.feature.conversation.markdown.defaultMarkdownColors
import io.uggs.orchestrator.feature.conversation.markdown.parseMarkdown
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppMenu
import io.uggs.orchestrator.ui.components.AppScaffold
import io.uggs.orchestrator.ui.components.AppSheet
import io.uggs.orchestrator.ui.components.ConfirmDialog
import io.uggs.orchestrator.ui.components.EmptyState
import io.uggs.orchestrator.ui.components.ErrorState
import io.uggs.orchestrator.ui.components.HeadButton
import io.uggs.orchestrator.ui.components.InlineError
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.Notice
import io.uggs.orchestrator.ui.components.QuietButton
import io.uggs.orchestrator.ui.components.SecondaryButton
import io.uggs.orchestrator.ui.components.Segment
import io.uggs.orchestrator.ui.components.SegmentedControl
import io.uggs.orchestrator.ui.components.SheetTitle
import io.uggs.orchestrator.ui.components.StateAction
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.contentWidth
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.monospace
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** What is open above the document. */
private sealed interface OverDocument {
    data object Versions : OverDocument
    data object Discard : OverDocument
    data object HandOver : OverDocument
    data class Formats(val way: Way) : OverDocument
}

/** One document: read it, look at another version, change it, take it along. */
@Composable
fun ChatDocumentEntry(session: SessionGraph, conversation: String, id: String, version: Int?, navigator: AppNavigator) {
    val vm: ChatDocumentViewModel = viewModel(key = "chat-document:${session.connection.owner}:$id:$version") { ChatDocumentViewModel(session.chat, conversation, id, version) }
    val ui by vm.ui.collectAsState()
    val me by session.me.me.collectAsState()
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val words = LocalResources.current
    val clipboard = LocalClipboard.current
    fun say(text: String) { scope.launch { snackbar.showSnackbar(text) } }
    val out = rememberFileOut(::say)
    var over by remember { mutableStateOf<OverDocument?>(null) }
    LaunchedEffect(vm) {
        vm.effect.collect { effect ->
            say(when (effect) {
                is DocumentEffect.Kept -> words.getString(R.string.ichat_f_kept, effect.document.name, effect.document.project)
                is DocumentEffect.NotKept -> words.getString(R.string.ichat_not_saved, errorText(effect.error, words))
            })
        }
    }
    val document = ui.document
    val editing = ui.editing.takeIf { document != null }
    // A save that is on its way cannot be taken back, so nobody is asked about it.
    val leaveEditing = { if (ui.saving) Unit else if (ui.editing?.dirty == true) over = OverDocument.Discard else vm.stopEditing() }
    BackHandler(editing != null) { leaveEditing() }

    fun copy(text: String) { scope.launch {
        // The clipboard takes about a megabyte; more than that throws.
        val copied = runCatching { clipboard.setClipEntry(ClipEntry(ClipData.newPlainText(document?.title, text))) }.isSuccess
        say(words.getString(if (copied) R.string.chat_copied else R.string.ichat_f_not_copied))
    } }
    fun send(way: Way, format: String = "source") { if (document != null) out.send(way) { session.chatFileStore.document(session.chat.api, document, format) } }

    AppScaffold(
        if (editing != null) stringResource(R.string.ichat_edit) else document?.title.orEmpty(), Modifier.testTag("screen-chat-document"),
        subtitle = if (editing != null) document?.title else document?.let { stringResource(documentKind(it.kind)) },
        onBack = { if (editing != null) leaveEditing() else navigator.back() },
        actions = {
            if (editing != null) {
                if (ui.saving) CircularProgressIndicator(Modifier.padding(end = Layout.gutter).size(Size.Icon), strokeWidth = 2.dp)
                else HeadButton(stringResource(R.string.ichat_save), AppIcons.Save, vm::save, Modifier.testTag("document-save"))
            } else if (document != null) {
                if (!ui.old) IconButton(vm::edit, Modifier.testTag("document-edit"), enabled = !ui.saving) { Icon(AppIcons.Edit, stringResource(R.string.ichat_edit)) }
                DocumentMenu(ui, canHandOver = me.data?.can(Capability.MESSAGING_MANAGE) == true, busy = out.busy, copy = { copy(document.content) }, keep = { vm.keep() }, handOver = { over = OverDocument.HandOver }) { way ->
                    // A text also leaves as Word or PDF, so it asks; everything else is its source.
                    if (document.kind == "markdown") over = OverDocument.Formats(way) else send(way)
                }
            }
        },
        snackbarHost = { SnackbarHost(snackbar) },
        pinned = if (document == null || editing != null || (document.kind == "code" && document.versions.size < 2)) null else { { Tools(ui, document, vm::setSource) { over = OverDocument.Versions } } },
    ) { padding ->
        if (document != null) Notes(ui, vm, onCopy = { ui.editing?.let { copy(it.typed.text.toString()) } })
        Box(Modifier.weight(1f).fillMaxWidth()) {
            when {
                document == null -> ui.error?.let { ErrorState(stringResource(R.string.ichat_f_document_failed), body = errorText(it), onRetry = vm::read) } ?: Fetching()
                editing != null -> Editor(editing, ui.saving, padding)
                ui.source || document.kind == "code" -> SourceText(remember(document.content) { textBlocks(document.content) }, padding, code = true)
                isolated(document.kind) -> Frame(ui.frame, vm::startPreview, Modifier.padding(padding))
                else -> Reading(document, padding)
            }
        }
    }
    when (val open = over) {
        OverDocument.Versions -> if (document != null) VersionsSheet(document, ui.latest, vm::choose) { over = null }
        OverDocument.Discard -> ConfirmDialog(stringResource(R.string.ichat_f_discard_title), stringResource(R.string.ichat_f_discard_body), stringResource(R.string.ichat_f_discard), { over = null; vm.stopEditing() }, { over = null }, destructive = true)
        OverDocument.HandOver -> if (document != null) HandOverSheet(session, conversation, document, ::say) { over = null }
        is OverDocument.Formats -> FormatSheet(open.way, { format -> over = null; send(open.way, format) }) { over = null }
        null -> Unit
    }
    ui.taken?.let { taken ->
        ConfirmDialog(stringResource(R.string.ichat_f_replace_title), stringResource(R.string.ichat_f_replace_body, taken.name, ui.project?.name.orEmpty()), stringResource(R.string.ichat_f_replace), { vm.keep(taken.id) }, vm::leaveTaken, destructive = true)
    }
}

@Composable
private fun DocumentMenu(ui: DocumentUi, canHandOver: Boolean, busy: Boolean, copy: () -> Unit, keep: () -> Unit, handOver: () -> Unit, send: (Way) -> Unit) {
    var shown by remember { mutableStateOf(false) }
    @Composable fun entry(label: String, tag: String, enabled: Boolean = true, onClick: () -> Unit) = DropdownMenuItem({ Text(label) }, { shown = false; onClick() }, Modifier.testTag(tag), enabled = enabled)
    Box {
        IconButton({ shown = true }, Modifier.testTag("document-menu")) { Icon(AppIcons.More, stringResource(R.string.ichat_f_more)) }
        AppMenu(shown, { shown = false }) {
            entry(stringResource(R.string.chat_copy), "document-copy", onClick = copy)
            entry(stringResource(R.string.ichat_f_share), "document-share", !busy) { send(Way.Share) }
            entry(stringResource(R.string.ichat_f_save), "document-download", !busy) { send(Way.Save) }
            ui.project?.let { entry(stringResource(R.string.ichat_f_keep, it.name), "document-keep", !ui.keeping, keep) }
            if (canHandOver) entry(stringResource(R.string.ichat_f_give), "document-give", onClick = handOver)
        }
    }
}

/** Under the title: how the document is shown and which version it is. */
@Composable
private fun Tools(ui: DocumentUi, document: ChatDocument, onSource: (Boolean) -> Unit, onVersions: () -> Unit) {
    val views: @Composable (Modifier) -> Unit = { modifier ->
        SegmentedControl(listOf(Segment(stringResource(R.string.ichat_f_preview), "document-preview-tab"), Segment(stringResource(R.string.ichat_f_source), "document-source-tab")), if (ui.source) 1 else 0, { onSource(it == 1) }, modifier)
    }
    val version: @Composable () -> Unit = {
        SecondaryButton(onVersions, Modifier.testTag("document-versions")) {
            Text(stringResource(R.string.ichat_f_version, document.version))
            Icon(AppIcons.ArrowDown, null, Modifier.padding(start = Space.s1).size(Size.IconInline))
        }
    }
    val several = document.versions.size > 1
    val switch = document.kind != "code"
    val place = Modifier.fillMaxWidth().padding(horizontal = Layout.gutter).padding(bottom = Space.s2)
    if (Layout.largeText) Column(place, verticalArrangement = Arrangement.spacedBy(Space.s2)) { if (switch) views(Modifier.fillMaxWidth()); if (several) version() }
    else Row(place, horizontalArrangement = Arrangement.spacedBy(Space.s3), verticalAlignment = Alignment.CenterVertically) { if (switch) views(Modifier.weight(1f)); if (several) version() }
}

/** What stands in the way, above the document: an older version, a change that was not saved, a version that came in between. */
@Composable
private fun Notes(ui: DocumentUi, vm: ChatDocumentViewModel, onCopy: () -> Unit) {
    val place = Modifier.contentWidth(MaxWidth.Chat).padding(horizontal = Layout.gutter, vertical = Space.s1)
    ui.error?.let { InlineError(stringResource(R.string.ichat_f_document_stale, errorText(it)), place, onRetry = vm::read) }
    ui.notSaved?.let { InlineError(stringResource(R.string.ichat_not_saved, errorText(it)), place.testTag("document-not-saved")) }
    if (ui.overtaken) Notice(stringResource(R.string.ichat_f_overtaken), StatusTone.Attention, place.testTag("document-overtaken"), stringResource(R.string.ichat_f_overtaken_body)) {
        SecondaryButton(onCopy, Modifier.testTag("document-copy-mine")) { Text(stringResource(R.string.ichat_f_copy_mine)) }
        SecondaryButton(vm::takeNewest, Modifier.testTag("document-take-newest")) { Text(stringResource(R.string.ichat_f_take_newest)) }
    }
    if (ui.old && ui.editing == null) Row(place.heightIn(min = Size.TouchMin), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
        Text(stringResource(R.string.ichat_f_old), Modifier.weight(1f).testTag("document-old"), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        QuietButton(vm::restore, Modifier.testTag("document-restore"), enabled = !ui.saving) { Text(stringResource(R.string.ichat_f_restore)) }
    }
}

/** A text, block by block. Unlike a message it is a document, so its headings have sizes. */
@Composable
private fun Reading(document: ChatDocument, padding: PaddingValues) {
    val blocks by produceState<List<MdBlock>?>(null, document.content) { value = withContext(Dispatchers.Default) { parseMarkdown(document.content) } }
    val shown = blocks ?: return Fetching()
    val colors = defaultMarkdownColors()
    val type = MaterialTheme.typography
    LazyColumn(
        Modifier.fillMaxSize().testTag("document-text"), verticalArrangement = Arrangement.spacedBy(Space.s3),
        contentPadding = PaddingValues(start = Layout.gutter, end = Layout.gutter, top = Space.s3, bottom = Space.s6 + padding.calculateBottomPadding()),
    ) {
        itemsIndexed(shown) { index, block ->
            SelectionContainer(Modifier.contentWidth(MaxWidth.Chat)) {
                if (block is MdBlock.Heading && block.level <= 3) Text(
                    remember(block, colors) { annotate(block.inlines, colors) }, Modifier.padding(top = if (index == 0) 0.dp else Space.s3).semantics { heading() },
                    style = when (block.level) { 1 -> type.headlineSmall; 2 -> type.titleLarge; else -> type.titleMedium },
                ) else MarkdownBlock(block, colors, first = index == 0)
            }
        }
    }
}

@Composable
private fun Editor(editing: Editing, saving: Boolean, padding: PaddingValues) {
    val focus = remember { FocusRequester() }
    val label = stringResource(R.string.ichat_f_editor)
    LaunchedEffect(editing) { runCatching { focus.requestFocus() } }
    BasicTextField(
        editing.typed,
        Modifier.contentWidth(MaxWidth.Chat).fillMaxSize().padding(padding).padding(horizontal = Layout.gutter, vertical = Space.s2).focusRequester(focus).testTag("document-editor").semantics { contentDescription = label },
        readOnly = saving, textStyle = MaterialTheme.typography.bodyMedium.monospace.copy(color = MaterialTheme.colorScheme.onSurface), cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
    )
}

@Composable
private fun Frame(frame: DocumentFrame?, onStart: () -> Unit, modifier: Modifier) {
    when (frame) {
        DocumentFrame.Asks -> EmptyState(stringResource(R.string.ichat_f_outside), modifier.testTag("preview-asks"), icon = AppIcons.Info, body = stringResource(R.string.ichat_f_outside_body), tone = StatusTone.Neutral,
            primary = StateAction(stringResource(R.string.ichat_f_show_preview), onStart))
        is DocumentFrame.Failed -> ErrorState(stringResource(R.string.ichat_f_preview_failed), modifier, body = errorText(frame.error), onRetry = onStart)
        is DocumentFrame.Ready -> IsolatedPreview(frame.page, modifier.fillMaxSize())
        DocumentFrame.Loading, null -> Fetching(stringResource(R.string.ichat_f_preview_building))
    }
}

/** Every version, the newest first, with who made it. */
@Composable
private fun VersionsSheet(document: ChatDocument, latest: Int, onChoose: (Int) -> Unit, onDismiss: () -> Unit) {
    AppSheet(onDismiss, Modifier.testTag("document-versions-sheet")) {
        SheetTitle(stringResource(R.string.ichat_f_versions), onDismiss, Modifier.padding(bottom = Space.s2))
        LazyColumn(Modifier.weight(1f, fill = false)) {
            items(document.versions.sortedByDescending { it.version }, key = { it.version }) { version ->
                val shown = version.version == document.version
                Row(Modifier.fillMaxWidth().selectable(shown, role = Role.RadioButton) { if (!shown) onChoose(version.version); onDismiss() }.heightIn(min = 60.dp).padding(horizontal = Space.s6, vertical = Space.s2).testTag("version-${version.version}"),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
                    Column(Modifier.weight(1f)) {
                        Text(stringResource(if (version.version == latest) R.string.ichat_f_version_newest else R.string.ichat_f_version, version.version), style = MaterialTheme.typography.bodyLarge)
                        Text(stringResource(if (version.by == "user") R.string.ichat_f_by_you else R.string.ichat_f_by_assistant) + " · " + timeText(version.createdAt), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    if (shown) Icon(AppIcons.Check, null, Modifier.size(20.dp), tint = MaterialTheme.colorScheme.primary)
                }
            }
        }
    }
}

/** What a text leaves as. */
@Composable
private fun FormatSheet(way: Way, onPick: (String) -> Unit, onDismiss: () -> Unit) {
    AppSheet(onDismiss, Modifier.testTag("document-formats-sheet")) {
        SheetTitle(stringResource(if (way == Way.Save) R.string.ichat_f_save else R.string.ichat_f_share), onDismiss, Modifier.padding(bottom = Space.s2))
        SheetAction(AppIcons.File, stringResource(R.string.ichat_f_as_word), "format-docx") { onPick("docx") }
        SheetAction(AppIcons.File, stringResource(R.string.ichat_file_pdf), "format-pdf") { onPick("pdf") }
        SheetAction(AppIcons.Code, stringResource(R.string.ichat_f_as_markdown), "format-source") { onPick("source") }
    }
}

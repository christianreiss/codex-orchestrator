package io.uggs.orchestrator.chat.ui

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import io.uggs.orchestrator.R
import io.uggs.orchestrator.chat.data.ChatMemory
import io.uggs.orchestrator.chat.data.Conversation
import io.uggs.orchestrator.chat.data.Project
import io.uggs.orchestrator.chat.data.ProjectFile
import io.uggs.orchestrator.feature.conversation.copyPicked
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppMenu
import io.uggs.orchestrator.ui.components.AppScaffold
import io.uggs.orchestrator.ui.components.ConfirmDialog
import io.uggs.orchestrator.ui.components.EmptyState
import io.uggs.orchestrator.ui.components.ErrorState
import io.uggs.orchestrator.ui.components.HeadButton
import io.uggs.orchestrator.ui.components.InlineError
import io.uggs.orchestrator.ui.components.QuietButton
import io.uggs.orchestrator.ui.components.SecondaryButton
import io.uggs.orchestrator.ui.components.SkeletonList
import io.uggs.orchestrator.ui.components.StateAction
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Space
import kotlinx.coroutines.launch

/** What is asked above the project. */
private sealed interface Asked {
    data object Name : Asked
    data object Gone : Asked
    data class File(val file: ProjectFile) : Asked
    data class Memory(val memory: ChatMemory) : Asked
}

/** One project: its chats, then what every chat in it knows. */
@Composable
internal fun ChatProjectScreen(vm: ProjectViewModel, navigator: AppNavigator, id: String, onList: (() -> Unit)?) {
    val ui by vm.ui.collectAsState()
    val context = LocalContext.current
    val resources = LocalResources.current
    val scope = rememberCoroutineScope()
    val snackbar = remember { SnackbarHostState() }
    var asked by remember { mutableStateOf<Asked?>(null) }
    var allChats by rememberSaveable { mutableStateOf(false) }
    var allFiles by rememberSaveable { mutableStateOf(false) }
    var allMemories by rememberSaveable { mutableStateOf(false) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isNotEmpty()) vm.picking()
        scope.launch { uris.forEach { uri -> copyPicked(context, uri)?.let { vm.add(it.file, it.name, it.mime) } ?: snackbar.showSnackbar(resources.getString(R.string.ichat_attach_unreadable)) } }
    }
    val project = ui.project
    AppScaffold(
        project?.name.orEmpty(), Modifier.testTag("screen-chat-project"), leading = listButton(onList), contentMaxWidth = MaxWidth.Form, snackbarHost = { SnackbarHost(snackbar) },
        actions = {
            if (project != null) {
                ProjectMenu({ asked = Asked.Name }, { vm.forgetDelete(); asked = Asked.Gone })
                HeadButton(stringResource(R.string.ichat_new), AppIcons.NewChat, { navigator.openChat(id) }, Modifier.testTag("project-new-chat"))
            }
        },
    ) { padding ->
        // About the project itself: it stands still, wherever the page was scrolled to.
        if (ui.problem?.at == "project") Column(Modifier.placeWidth()) { ProblemOf(ui.problem, "project") }
        when {
            ui.missing -> EmptyState(stringResource(R.string.ichat_p_project_missing), icon = AppIcons.Project, body = stringResource(R.string.ichat_missing_body), tone = StatusTone.Neutral, primary = StateAction(stringResource(R.string.ichat_new)) { navigator.openChat() })
            project == null && ui.error != null -> ErrorState(stringResource(R.string.ichat_p_project_failed), body = ui.error?.let { errorText(it) }, onRetry = vm::refresh)
            project == null -> SkeletonList(count = 5)
            else -> LazyColumn(Modifier.fillMaxSize().testTag("project-page"), contentPadding = PaddingValues(bottom = padding.calculateBottomPadding() + Space.s6)) {
                item("top") {
                    Column(Modifier.placeWidth(), verticalArrangement = Arrangement.spacedBy(Space.s1)) {
                        if (ui.error != null) InlineError(stringResource(R.string.ichat_p_project_failed), onRetry = vm::refresh)
                        sharedWords(project)?.let { PlaceNote(it, Modifier.testTag("project-shared")) }
                        if (ui.readable && !project.writable) PlaceNote(stringResource(R.string.ichat_p_read_only), Modifier.testTag("project-read-only"))
                    }
                }

                item("chats-title") { PlacePart(stringResource(R.string.ichat_p_chats)) { if (ui.chats?.isEmpty() == true) PlaceNote(stringResource(R.string.ichat_p_chats_none)) } }
                foldingRows("chat", ui.chats.orEmpty(), allChats, { allChats = it }, { it.id }) { row ->
                    PlaceRow(row.title.ifBlank { stringResource(R.string.ichat_new) }, "project-chat", line = chatLine(row), onClick = { navigator.openChatConversation(row.id) })
                }
                if (allChats && ui.nextChats != null) item("chats-more") { Column(Modifier.placeWidth()) { QuietButton(vm::moreChats, Modifier.testTag("project-chats-more"), flush = true, muted = true) { Text(stringResource(R.string.ichat_list_more)) } } }

                if (ui.readable) {
                    item("instructions") { Instructions(vm, project) }
                    item("files-title") {
                        PlacePart(stringResource(R.string.ichat_attach_files), action = {
                            if (project.writable) SecondaryButton({ picker.launch(arrayOf("*/*")) }, Modifier.testTag("project-add-files")) { Text(stringResource(R.string.ichat_add)) }
                        }) { FileNews(ui, vm) }
                    }
                    foldingRows("file", ui.detail?.files.orEmpty(), allFiles, { allFiles = it }, { it.id }) { file ->
                        PlaceRow(file.name, "project-file", line = fileLine(file, project), icon = fileIcon(file.kind), onClick = { navigator.openChatFile(file.ref) }, trailing = if (!project.writable) null else ({
                            RowDelete(stringResource(R.string.ichat_p_file_remove, file.name), "project-file-remove") { asked = Asked.File(file) }
                        }))
                    }
                }

                item("memory-title") {
                    PlacePart(stringResource(R.string.ichat_p_memory_here)) {
                        ProblemOf(ui.problem, "memory")
                        if (ui.detail?.memories?.isEmpty() == true) PlaceNote(stringResource(R.string.ichat_p_memory_none))
                    }
                }
                memoryRows(ui.detail?.memories.orEmpty(), allMemories, { allMemories = it }, { vm.memory.open(it.text, of = it.id) }, { asked = Asked.Memory(it) })
            }
        }
    }

    WritingSheet(
        vm.instructions, stringResource(R.string.ichat_p_instructions), stringResource(R.string.ichat_p_instructions_label), PROJECT_INSTRUCTIONS, "instructions-sheet", blank = true,
        notice = { writing -> writing.theirs?.let { ChangedMeanwhile(it, vm::takeTheirs, vm.instructions::insist) } },
    )
    MemorySheet(vm.memory)
    if (ui.taken.isNotEmpty()) ConfirmDialog(
        pluralStringResource(R.plurals.ichat_p_file_replace_title, ui.taken.size, ui.taken.size), stringResource(R.string.ichat_p_file_replace_body, ui.taken.joinToString("\n") { it.name }),
        stringResource(R.string.ichat_p_file_replace), vm::replaceTaken, vm::keepTaken, destructive = true,
    )
    when (val open = asked) {
        Asked.Name -> RenameDialog(project?.name.orEmpty(), vm::rename) { asked = null }
        is Asked.File -> ConfirmDialog(
            stringResource(R.string.ichat_p_file_remove_title), stringResource(if (project?.fleet == null) R.string.ichat_p_file_remove_body else R.string.ichat_p_file_remove_body_shared, open.file.name),
            stringResource(R.string.ichat_p_file_remove_confirm), { asked = null; vm.removeFile(open.file) }, { asked = null }, destructive = true,
        )
        is Asked.Memory -> ForgetDialog(open.memory, { vm.forget(open.memory) }) { asked = null }
        Asked.Gone -> ConfirmDialog(
            stringResource(R.string.ichat_p_project_delete_title), stringResource(if (project?.fleet?.slug == null) R.string.ichat_p_project_delete_body else R.string.ichat_p_project_delete_body_shared, project?.name.orEmpty()),
            stringResource(R.string.ichat_p_project_delete), { vm.delete { asked = null; navigator.openChat() } }, { asked = null }, destructive = true, busy = ui.deleting,
            error = ui.undeleted?.let { stringResource(R.string.ichat_p_not_deleted, errorText(it)) },
        )
        null -> Unit
    }
}

@Composable
private fun ProjectMenu(onRename: () -> Unit, onDelete: () -> Unit) {
    var shown by remember { mutableStateOf(false) }
    Box {
        IconButton({ shown = true }, Modifier.testTag("project-menu")) { Icon(AppIcons.More, stringResource(R.string.ichat_p_project_menu)) }
        AppMenu(shown, { shown = false }) {
            DropdownMenuItem({ Text(stringResource(R.string.ichat_rename)) }, { shown = false; onRename() }, Modifier.testTag("project-rename"))
            DropdownMenuItem({ Text(stringResource(R.string.ichat_p_project_delete), color = MaterialTheme.colorScheme.error) }, { shown = false; onDelete() }, Modifier.testTag("project-delete"))
        }
    }
}

/** Whether agents work in this project too. Sharing itself begins and ends in the console. */
@Composable
private fun sharedWords(project: Project): String? {
    val fleet = project.fleet ?: return null
    val name = fleet.title ?: fleet.slug.orEmpty()
    return when (fleet.state) {
        "missing" -> stringResource(R.string.ichat_p_shared_missing)
        "off" -> stringResource(R.string.ichat_p_shared_off)
        "archived" -> stringResource(R.string.ichat_p_shared_archived, name)
        else -> stringResource(R.string.ichat_p_shared, name)
    }
}

/** The first lines of the instructions, and the way to the whole text. */
@Composable
private fun Instructions(vm: ProjectViewModel, project: Project) {
    val writing by vm.instructions.writing.collectAsState()
    var whole by rememberSaveable { mutableStateOf(false) }
    var cut by remember { mutableStateOf(false) }
    val unsaved = writing?.let { !it.open && it.changed } == true
    PlacePart(stringResource(R.string.ichat_p_instructions), action = {
        if (project.writable) SecondaryButton(vm::write, Modifier.testTag("project-instructions-edit")) { Text(stringResource(if (unsaved) R.string.action_continue else R.string.ichat_edit)) }
    }) {
        if (unsaved) PlaceNote(stringResource(R.string.ichat_p_unsaved), Modifier.testTag("project-unsaved"))
        if (project.instructions.isBlank()) PlaceNote(stringResource(R.string.ichat_p_instructions_none))
        else {
            Text(project.instructions, Modifier.testTag("project-instructions"), style = MaterialTheme.typography.bodyMedium, maxLines = if (whole) Int.MAX_VALUE else 6, overflow = TextOverflow.Ellipsis, onTextLayout = { if (!whole) cut = it.hasVisualOverflow })
            if (cut) QuietButton({ whole = !whole }, flush = true, muted = true) { Text(stringResource(if (whole) R.string.ichat_projects_fewer else R.string.ichat_show_all)) }
        }
    }
}

/** What a chat does or holds, and when something happened there last. */
@Composable
private fun chatLine(row: Conversation): String =
    listOfNotNull(if (row.running) stringResource(R.string.ichat_row_running) else if (row.unread) stringResource(R.string.ichat_row_unread) else null, timeText(row.updatedAt)).joinToString(" · ")

/** What became of the files that were added. */
@Composable
private fun FileNews(ui: ProjectUi, vm: ProjectViewModel) = Column(Modifier.semantics { liveRegion = LiveRegionMode.Polite }, verticalArrangement = Arrangement.spacedBy(Space.s1)) {
    if (ui.uploading.isNotEmpty()) PlaceNote(stringResource(R.string.ichat_p_file_adding, ui.uploading.joinToString(", ")), Modifier.testTag("project-uploading"))
    ui.becameInstructions?.let { PlaceNote(stringResource(R.string.ichat_p_file_is_instructions, it), Modifier.testTag("project-became-instructions")) }
    ui.tooLarge.forEach { Refusal(stringResource(R.string.ichat_attach_large, it, vm.fileBytes / 1024 / 1024), "project-file-refused") }
    ui.refused.forEach { (name, error) -> Refusal(stringResource(R.string.ichat_p_file_refused, name, errorText(error)), "project-file-refused") }
    ProblemOf(ui.problem, "files")
    if (ui.detail?.files?.isEmpty() == true && ui.uploading.isEmpty()) PlaceNote(stringResource(R.string.ichat_p_files_none))
}

/** In a shared project it matters who wrote a file last, and when. */
@Composable
private fun fileLine(file: ProjectFile, project: Project): String =
    listOfNotNull(stringResource(fileKind(file.kind)), fileSize(file.sizeBytes), file.host.takeIf { project.fleet != null }, timeText(file.updatedAt).takeIf { project.fleet != null && it.isNotEmpty() }).joinToString(" · ")

private const val PROJECT_INSTRUCTIONS = 20_000

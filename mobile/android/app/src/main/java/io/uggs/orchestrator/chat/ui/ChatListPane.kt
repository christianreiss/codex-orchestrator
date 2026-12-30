package io.uggs.orchestrator.chat.ui

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import io.uggs.orchestrator.R
import io.uggs.orchestrator.chat.data.Conversation
import io.uggs.orchestrator.chat.data.MessageHit
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppSheet
import io.uggs.orchestrator.ui.components.ConfirmDialog
import io.uggs.orchestrator.ui.components.DotState
import io.uggs.orchestrator.ui.components.InlineError
import io.uggs.orchestrator.ui.components.ListEmpty
import io.uggs.orchestrator.ui.components.ListTools
import io.uggs.orchestrator.ui.components.QuietButton
import io.uggs.orchestrator.ui.components.RowDivider
import io.uggs.orchestrator.ui.components.SheetTitle
import io.uggs.orchestrator.ui.components.SkeletonList
import io.uggs.orchestrator.ui.components.StatusDot
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import java.time.LocalDate
import java.time.ZoneId

/** What of the chat is open beside the list. */
internal data class ChatPlace(val conversation: String? = null, val project: String? = null, val fresh: Boolean = false, val tasks: Boolean = false, val settings: Boolean = false)

/** Search, a new chat, projects, then the conversations: pinned, today, earlier. The same in the drawer of a phone and beside a wide page. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ChatListPane(vm: ChatListViewModel, place: ChatPlace, navigator: AppNavigator, onPicked: () -> Unit, modifier: Modifier = Modifier) {
    val ui by vm.ui.collectAsStateWithLifecycle()
    val problem by vm.problem.collectAsStateWithLifecycle()
    var acting by remember { mutableStateOf<Conversation?>(null) }
    var allProjects by rememberSaveable { mutableStateOf(false) }
    var newProject by rememberSaveable { mutableStateOf(false) }
    fun go(where: () -> Unit) { onPicked(); where() }
    Column(modifier.fillMaxSize().testTag("chat-list")) {
        ListTools(ui.query, vm::setQuery, stringResource(R.string.ichat_search), "chat-search", Modifier.padding(horizontal = Space.s4).padding(top = Space.s3, bottom = Space.s2))
        problem?.let { InlineError(stringResource(R.string.ichat_not_saved, errorText(it)), Modifier.padding(horizontal = Space.s4), onRetry = null) }
        val zone = ZoneId.systemDefault()
        val today = LocalDate.now(zone)
        val rows = ui.rows
        val plain = ui.query.isBlank() && !ui.archived
        LazyColumn(Modifier.weight(1f).fillMaxWidth(), contentPadding = PaddingValues(horizontal = Space.s3, vertical = Space.s1)) {
            if (plain) {
                item("new") { SideRow(AppIcons.NewChat, stringResource(R.string.ichat_new), place.fresh, "chat-new", accent = true) { go { navigator.openChat() } } }
                if (ui.projects.isNotEmpty()) item("projects-title") { GroupTitle(stringResource(R.string.ichat_projects)) }
                val shown = if (allProjects) ui.projects else ui.projects.take(PROJECTS_SHOWN)
                items(shown, key = { "p:" + it.id }) { project -> SideRow(AppIcons.Project, project.name, place.project == project.id, "chat-project") { go { navigator.openChatProject(project.id) } } }
                if (ui.projects.size > PROJECTS_SHOWN) item("projects-all") { QuietButton({ allProjects = !allProjects }, muted = true) { Text(if (allProjects) stringResource(R.string.ichat_projects_fewer) else stringResource(R.string.ichat_projects_all, ui.projects.size)) } }
                item("project-new") { SideRow(AppIcons.Add, stringResource(R.string.ichat_p_project_new), false, "chat-project-new") { newProject = true } }
            }
            if (ui.archived) item("archived-title") { GroupTitle(stringResource(R.string.ichat_archived)) }
            when {
                rows == null && ui.error != null -> item("error") { InlineError(stringResource(R.string.ichat_list_failed), Modifier.padding(Space.s2), onRetry = vm::refresh) }
                rows == null -> item("loading") { SkeletonList(count = 5) }
                rows.isEmpty() && ui.hits.isEmpty() && !ui.searching -> item("empty") {
                    ListEmpty(if (ui.query.isNotBlank()) stringResource(R.string.ichat_search_none, ui.query.trim()) else stringResource(if (ui.archived) R.string.ichat_archived_none else R.string.ichat_list_none))
                }
                else -> {
                    val (pinned, others) = rows.partition { it.pinned && plain }
                    val (now, before) = others.partition { parseTime(it.updatedAt)?.atZone(zone)?.toLocalDate() == today }
                    group("pinned", R.string.ichat_pinned, pinned, place, { acting = it }) { go { navigator.openChatConversation(it) } }
                    group("today", R.string.ichat_today, now, place, { acting = it }) { go { navigator.openChatConversation(it) } }
                    group("earlier", R.string.ichat_earlier, before, place, { acting = it }) { go { navigator.openChatConversation(it) } }
                }
            }
            if (ui.hits.isNotEmpty()) {
                item("hits-title") { GroupTitle(stringResource(R.string.ichat_found)) }
                items(ui.hits, key = { "h:" + it.conversationId }) { hit -> HitRow(hit) { go { navigator.openChatConversation(hit.conversationId, hit.messageId) } } }
                if (!ui.complete) item("hits-more") { Text(stringResource(R.string.ichat_found_incomplete), Modifier.padding(Space.s3), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
            }
            if (ui.searching) item("searching") { Box(Modifier.fillMaxWidth().padding(Space.s4), contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp) } }
            if (ui.more) item("more") { QuietButton(vm::loadMore, Modifier.fillMaxWidth(), enabled = !ui.loadingMore, muted = true) { Text(stringResource(R.string.ichat_list_more)) } }
        }
        // Above the keyboard of a tablet, and during a search, the room belongs to the conversations.
        if (ui.query.isBlank() && !WindowInsets.isImeVisible) {
            RowDivider()
            Column(Modifier.padding(horizontal = Space.s3, vertical = Space.s1)) {
                SideRow(AppIcons.Scheduled, stringResource(R.string.ichat_tasks), place.tasks, "chat-tasks") { go { navigator.openChatTasks() } }
                SideRow(if (ui.archived) AppIcons.ChatList else AppIcons.Archive, stringResource(if (ui.archived) R.string.ichat_archived_leave else R.string.ichat_archived), false, "chat-archived") { vm.setArchived(!ui.archived) }
                SideRow(AppIcons.Memory, stringResource(R.string.ichat_settings), place.settings, "chat-settings") { go { navigator.openChatSettings() } }
            }
        }
    }
    if (newProject) NewProjectDialog(vm, { go { navigator.openChatProject(it) } }) { newProject = false }
    acting?.let { row -> ConversationActions(row, vm, ui, onGone = { if (place.conversation == row.id) navigator.openChat() }) { acting = null } }
}

@OptIn(ExperimentalFoundationApi::class)
private fun androidx.compose.foundation.lazy.LazyListScope.group(key: String, title: Int, rows: List<Conversation>, place: ChatPlace, onAct: (Conversation) -> Unit, onOpen: (String) -> Unit) {
    if (rows.isEmpty()) return
    item("t:$key") { GroupTitle(stringResource(title)) }
    items(rows, key = { "c:" + it.id }) { row -> ConversationRow(row, place.conversation == row.id, { onAct(row) }) { onOpen(row.id) } }
}

@Composable
private fun GroupTitle(text: String) = Text(text, Modifier.padding(start = Space.s3, top = Space.s4, bottom = Space.s1).semantics { heading() }, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ConversationRow(row: Conversation, open: Boolean, onAct: () -> Unit, onOpen: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val title = row.title.ifBlank { stringResource(R.string.ichat_new) }
    val more = stringResource(R.string.ichat_options, title)
    val state = when { row.running -> stringResource(R.string.ichat_row_running); row.unread -> stringResource(R.string.ichat_row_unread); else -> null }
    Row(
        Modifier.fillMaxWidth().clip(AppShape.Control).background(if (open) colors.secondaryContainer else Color.Transparent).combinedClickable(role = Role.Button, onLongClickLabel = more, onLongClick = onAct, onClick = onOpen)
            .heightIn(min = Size.TouchMin).padding(start = Space.s3).testTag("chat-row").semantics { selected = open; state?.let { stateDescription = it } },
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2),
    ) {
        if (row.running) StatusDot(DotState.Working)
        Text(title, Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge, fontWeight = if (row.unread || open) FontWeight.SemiBold else null, maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (row.unread) Box(Modifier.size(8.dp).background(colors.primary, CircleShape))
        IconButton(onAct, Modifier.testTag("chat-row-more")) { Icon(AppIcons.More, more, Modifier.size(Size.IconSmall), tint = colors.onSurfaceVariant) }
    }
}

@Composable
private fun SideRow(icon: ImageVector, label: String, open: Boolean, tag: String, accent: Boolean = false, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.fillMaxWidth().clip(AppShape.Control).background(if (open) colors.secondaryContainer else Color.Transparent).combinedClickable(role = Role.Button, onClick = onClick).heightIn(min = Size.TouchMin).padding(horizontal = Space.s3).testTag(tag).semantics { selected = open },
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3),
    ) {
        Icon(icon, null, Modifier.size(20.dp), tint = if (accent) colors.primary else colors.onSurfaceVariant)
        Text(label, Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge, fontWeight = if (open) FontWeight.SemiBold else null, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun HitRow(hit: MessageHit, onClick: () -> Unit) {
    Column(Modifier.fillMaxWidth().clip(AppShape.Control).combinedClickable(role = Role.Button, onClick = onClick).heightIn(min = Size.RowMin).padding(horizontal = Space.s3, vertical = Space.s2).testTag("chat-hit"), verticalArrangement = Arrangement.Center) {
        Text(hit.title.ifBlank { stringResource(R.string.ichat_new) }, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Text(hit.excerpt.replace('\n', ' '), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

/** What can be done with a conversation from its row. */
@Composable
private fun ConversationActions(row: Conversation, vm: ChatListViewModel, ui: ChatListUi, onGone: () -> Unit, onDismiss: () -> Unit) {
    var step by rememberSaveable { mutableStateOf("menu") }
    val title = row.title.ifBlank { stringResource(R.string.ichat_new) }
    when (step) {
        "rename" -> RenameDialog(row.title, { vm.rename(row.id, it) }, onDismiss)
        "move" -> MoveSheet(ui.projects, row.projectId, { vm.move(row.id, it) }, onDismiss)
        "delete" -> ConfirmDialog(stringResource(R.string.ichat_delete_title), stringResource(R.string.ichat_delete_body, title), stringResource(R.string.ichat_delete), { vm.delete(row.id, onGone); onDismiss() }, onDismiss, destructive = true)
        else -> AppSheet(onDismiss, Modifier.testTag("chat-row-sheet")) {
            SheetTitle(title, onDismiss, Modifier.padding(bottom = Space.s2))
            SheetAction(AppIcons.Edit, stringResource(R.string.ichat_rename), "row-rename") { step = "rename" }
            SheetAction(if (row.pinned) AppIcons.Unpin else AppIcons.Pin, stringResource(if (row.pinned) R.string.ichat_unpin else R.string.ichat_pin), "row-pin") { vm.pin(row); onDismiss() }
            SheetAction(AppIcons.MoveTo, stringResource(R.string.ichat_move), "row-move") { step = "move" }
            SheetAction(if (row.archived) AppIcons.Unarchive else AppIcons.Archive, stringResource(if (row.archived) R.string.ichat_unarchive else R.string.ichat_archive), "row-archive") { vm.archive(row); onDismiss() }
            SheetAction(AppIcons.Delete, stringResource(R.string.ichat_delete), "row-delete", danger = true) { step = "delete" }
        }
    }
}
private const val PROJECTS_SHOWN = 4

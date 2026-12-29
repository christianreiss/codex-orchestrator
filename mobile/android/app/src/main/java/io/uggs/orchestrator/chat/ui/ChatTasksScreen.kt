package io.uggs.orchestrator.chat.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import io.uggs.orchestrator.R
import io.uggs.orchestrator.chat.data.ChatTask
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppScaffold
import io.uggs.orchestrator.ui.components.AppSheet
import io.uggs.orchestrator.ui.components.ConfirmDialog
import io.uggs.orchestrator.ui.components.EmptyState
import io.uggs.orchestrator.ui.components.ErrorState
import io.uggs.orchestrator.ui.components.HeadButton
import io.uggs.orchestrator.ui.components.InlineError
import io.uggs.orchestrator.ui.components.RowDivider
import io.uggs.orchestrator.ui.components.SheetTitle
import io.uggs.orchestrator.ui.components.SkeletonList
import io.uggs.orchestrator.ui.components.StateAction
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space

/** Every task: when it runs, a switch, and behind a tap what else can be done with it. */
@Composable
internal fun ChatTasksScreen(vm: ChatTasksViewModel, navigator: AppNavigator, onList: (() -> Unit)?) {
    val ui by vm.ui.collectAsState()
    val form by vm.form.collectAsState()
    var acting by remember { mutableStateOf<ChatTask?>(null) }
    var deleting by remember { mutableStateOf<ChatTask?>(null) }
    LaunchedEffect(vm) { vm.started.collect { navigator.openChatConversation(it) } }
    val tasks = ui.tasks
    AppScaffold(
        stringResource(R.string.ichat_tasks), Modifier.testTag("screen-chat-tasks"), leading = listButton(onList), contentMaxWidth = MaxWidth.Form,
        // An empty page has the same button in its middle.
        actions = { if (!tasks.isNullOrEmpty()) HeadButton(stringResource(R.string.ichat_p_task_new), AppIcons.Add, { vm.write(null) }, Modifier.testTag("task-new")) },
    ) { padding ->
        when {
            tasks == null && ui.error != null -> ErrorState(stringResource(R.string.ichat_p_tasks_failed), body = ui.error?.let { errorText(it) }, onRetry = vm::refresh)
            tasks == null -> SkeletonList(count = 4)
            tasks.isEmpty() -> EmptyState(stringResource(R.string.ichat_p_tasks_none), Modifier.testTag("tasks-empty"), icon = AppIcons.Scheduled, body = stringResource(R.string.ichat_p_tasks_none_body), tone = StatusTone.Neutral, primary = StateAction(stringResource(R.string.ichat_p_task_new)) { vm.write(null) })
            else -> LazyColumn(Modifier.fillMaxSize().testTag("tasks-page"), contentPadding = PaddingValues(bottom = padding.calculateBottomPadding() + Space.s6)) {
                if (ui.error != null) item("error") { Column(Modifier.placeWidth()) { InlineError(stringResource(R.string.ichat_p_tasks_failed), onRetry = vm::refresh) } }
                items(tasks, key = { it.id }) { task ->
                    Column(Modifier.placeWidth()) {
                        TaskRow(task, task.id in ui.busy, { vm.switch(task, it) }) { acting = task }
                        ProblemOf(ui.problem, task.id)
                        RowDivider()
                    }
                }
            }
        }
    }
    form?.let { TaskSheet(it, vm, ui.projects) }
    acting?.let { task ->
        AppSheet({ acting = null }, Modifier.testTag("task-sheet")) {
            SheetTitle(task.name, { acting = null }, Modifier.padding(bottom = Space.s2), subtitle = timingText(task.timing))
            SheetAction(AppIcons.Play, stringResource(R.string.ichat_p_task_run), "task-run") { acting = null; vm.run(task) }
            task.conversationId?.let { last -> SheetAction(AppIcons.Chat, stringResource(R.string.ichat_p_task_last_open), "task-last") { acting = null; navigator.openChatConversation(last) } }
            SheetAction(AppIcons.Edit, stringResource(R.string.ichat_edit), "task-edit") { acting = null; vm.write(task) }
            SheetAction(AppIcons.Delete, stringResource(R.string.ichat_delete), "task-delete", danger = true) { acting = null; deleting = task }
        }
    }
    deleting?.let { task ->
        ConfirmDialog(stringResource(R.string.ichat_p_task_delete_title), stringResource(R.string.ichat_p_task_delete_body, task.name), stringResource(R.string.ichat_p_task_delete), { deleting = null; vm.delete(task) }, { deleting = null }, destructive = true)
    }
}

@Composable
private fun TaskRow(task: ChatTask, busy: Boolean, onSwitch: (Boolean) -> Unit, onOpen: () -> Unit) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Row(
        Modifier.fillMaxWidth().clip(AppShape.Control).clickable(role = Role.Button, onClick = onOpen).heightIn(min = Size.RowMin).padding(vertical = Space.s2).testTag("task-row"),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(Space.half)) {
            Text(task.name, style = MaterialTheme.typography.titleMedium)
            Text(timingText(task.timing), style = MaterialTheme.typography.bodyMedium)
            Text(stateLine(task), Modifier.testTag("task-state"), style = MaterialTheme.typography.bodySmall, color = muted)
        }
        Switch(task.enabled, onSwitch, Modifier.testTag("task-switch").semantics { contentDescription = task.name }, enabled = !busy)
    }
}

/** What comes next, and what was last. */
@Composable
private fun stateLine(task: ChatTask): String {
    val next = when {
        task.done -> stringResource(R.string.ichat_p_task_done)
        !task.enabled -> stringResource(R.string.ichat_p_task_paused)
        task.nextAt != null -> stringResource(R.string.ichat_p_task_next, timeText(task.nextAt))
        else -> stringResource(R.string.ichat_p_task_next_none)
    }
    return if (task.lastAt == null) next else next + " · " + stringResource(R.string.ichat_p_task_last, timeText(task.lastAt))
}

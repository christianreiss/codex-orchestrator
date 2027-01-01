package io.uggs.orchestrator.chat.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.indication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import io.uggs.orchestrator.R
import io.uggs.orchestrator.chat.data.ChatEngine
import io.uggs.orchestrator.chat.data.ChatMemory
import io.uggs.orchestrator.chat.data.ChatRecap
import io.uggs.orchestrator.chat.data.Outcome
import io.uggs.orchestrator.chat.data.Selection
import io.uggs.orchestrator.chat.data.find
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.ui.components.AppField
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.ConfirmDialog
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.PanelTitle
import io.uggs.orchestrator.ui.components.QuietButton
import io.uggs.orchestrator.ui.components.RowDivider
import io.uggs.orchestrator.ui.components.contentWidth
import io.uggs.orchestrator.ui.components.controlEdge
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space

/** Something that was not done, and the part of the page ([at]) that says so; [say] takes the reason. */
internal data class PlaceProblem(val at: String, val say: Int, val error: AppError)

/** Runs [work] while the page is on the screen, and again whenever it comes back. */
@Composable
internal fun WhileSeen(key: Any, work: suspend () -> Unit) {
    val owner = LocalLifecycleOwner.current
    LaunchedEffect(key, owner) { owner.repeatOnLifecycle(Lifecycle.State.STARTED) { work() } }
}

/** What stands before the title where the list of chats does not stand beside the page. */
internal fun listButton(onList: (() -> Unit)?): (@Composable () -> Unit)? = onList?.let { open ->
    { IconButton(open, Modifier.testTag("chat-open-list")) { Icon(AppIcons.ChatList, stringResource(R.string.ichat_list_open)) } }
}

/** The one column of these pages, in the width of a form. */
@Composable
internal fun Modifier.placeWidth(): Modifier = contentWidth(MaxWidth.Form).padding(horizontal = Layout.gutter)

/** A part of a page: its title with what can be added there, and its first lines. */
@Composable
internal fun PlacePart(title: String, modifier: Modifier = Modifier, action: (@Composable RowScope.() -> Unit)? = null, content: @Composable () -> Unit = {}) =
    Column(modifier.placeWidth().padding(top = Space.s5)) { PanelTitle(title, action = action); content() }

@Composable
internal fun PlaceNote(text: String, modifier: Modifier = Modifier) = Text(text, modifier, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)

/** One entry of a list: its words, at most one quiet line, what can be done with it at the right. */
@Composable
internal fun PlaceRow(title: String, tag: String, modifier: Modifier = Modifier, line: String? = null, icon: ImageVector? = null, lines: Int = 2, clickLabel: String? = null, onClick: (() -> Unit)? = null, trailing: (@Composable () -> Unit)? = null) {
    val press = if (onClick == null) Modifier else Modifier.clip(AppShape.Control).clickable(onClickLabel = clickLabel, role = Role.Button, onClick = onClick)
    Row(modifier.fillMaxWidth().then(press).heightIn(min = 56.dp).testTag(tag), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
        if (icon != null) Icon(icon, null, Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        Column(Modifier.weight(1f).padding(vertical = Space.s2), verticalArrangement = Arrangement.spacedBy(Space.half)) {
            Text(title, style = MaterialTheme.typography.bodyLarge, maxLines = lines, overflow = TextOverflow.Ellipsis)
            if (line != null) Text(line, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        trailing?.invoke()
    }
}

@Composable
internal fun RowDelete(label: String, tag: String, onClick: () -> Unit) =
    IconButton(onClick, Modifier.testTag(tag)) { Icon(AppIcons.Delete, label, Modifier.size(Size.IconSmall), tint = MaterialTheme.colorScheme.onSurfaceVariant) }

/** A list that begins with a few entries and shows the rest on a tap, so that what stands below it stays within reach. */
internal fun <T> LazyListScope.foldingRows(part: String, all: List<T>, open: Boolean, onOpen: (Boolean) -> Unit, id: (T) -> String, row: @Composable (T) -> Unit) {
    // One more entry is not worth a button.
    val folds = all.size > ROWS_SHOWN + 1
    items(if (folds && !open) all.take(ROWS_SHOWN) else all, key = { "$part:" + id(it) }) { entry -> Column(Modifier.placeWidth()) { row(entry); RowDivider() } }
    if (folds) item("$part-all") {
        Column(Modifier.placeWidth()) { QuietButton({ onOpen(!open) }, Modifier.testTag("$part-all"), flush = true, muted = true) { Text(if (open) stringResource(R.string.ichat_projects_fewer) else stringResource(R.string.ichat_projects_all, all.size)) } }
    }
}

/** What the chat remembers: a tap changes an entry. */
internal fun LazyListScope.memoryRows(memories: List<ChatMemory>, open: Boolean, onOpen: (Boolean) -> Unit, onEdit: (ChatMemory) -> Unit, onDelete: (ChatMemory) -> Unit) =
    foldingRows("memory", memories, open, onOpen, { it.id }) { entry ->
        PlaceRow(entry.text, "chat-memory", lines = Int.MAX_VALUE, clickLabel = stringResource(R.string.ichat_edit), onClick = { onEdit(entry) }) {
            RowDelete(stringResource(R.string.ichat_p_memory_delete, entry.text.take(60)), "chat-memory-delete") { onDelete(entry) }
        }
    }

/** What later chats know of earlier ones: a tap opens the conversation it comes from. */
internal fun LazyListScope.recapRows(recaps: List<ChatRecap>, open: Boolean, onOpen: (Boolean) -> Unit, onShow: (ChatRecap) -> Unit, onDelete: (ChatRecap) -> Unit) =
    foldingRows("recap", recaps, open, onOpen, { it.conversationId }) { entry ->
        val from = listOf(entry.title, timeText(entry.updatedAt)).filter { it.isNotBlank() }.joinToString(" · ")
        PlaceRow(entry.gist, "chat-recap", line = (entry.points.map { "– $it" } + from).joinToString("\n"), lines = Int.MAX_VALUE, clickLabel = stringResource(R.string.ichat_p_recaps_open), onClick = { onShow(entry) }) {
            RowDelete(stringResource(R.string.ichat_p_memory_delete, entry.gist.take(60)), "chat-recap-delete") { onDelete(entry) }
        }
    }

@Composable
internal fun DropRecapDialog(recap: ChatRecap, onDrop: () -> Unit, onDismiss: () -> Unit) =
    ConfirmDialog(stringResource(R.string.ichat_p_recaps_delete_title), stringResource(R.string.ichat_p_recaps_delete_body, recap.gist), stringResource(R.string.ichat_delete), { onDismiss(); onDrop() }, onDismiss, destructive = true)

@Composable
internal fun ForgetDialog(memory: ChatMemory, onForget: () -> Unit, onDismiss: () -> Unit) =
    ConfirmDialog(stringResource(R.string.ichat_p_memory_delete_title), stringResource(R.string.ichat_p_quoted, memory.text), stringResource(R.string.ichat_delete), { onDismiss(); onForget() }, onDismiss, destructive = true)

@Composable
internal fun MemorySheet(writer: Writer) = WritingSheet(writer, stringResource(R.string.ichat_p_memory_title), stringResource(R.string.ichat_p_memory_label), MEMORY_CHARS, "memory-sheet", blank = false, minLines = 3)

/** A project begins with its name; the rest is on its page. */
@Composable
internal fun NewProjectDialog(vm: ChatListViewModel, onMade: (String) -> Unit, onDismiss: () -> Unit) {
    var name by rememberSaveable { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<AppError?>(null) }
    fun create() {
        busy = true; error = null
        vm.createProject(name.trim()) { made -> busy = false; when (made) { is Outcome.Refused -> error = made.error; is Outcome.Done -> { onDismiss(); onMade(made.value.id) } } }
    }
    ConfirmDialog(
        stringResource(R.string.ichat_p_project_new), "", stringResource(R.string.ichat_p_project_create), ::create, onDismiss, busy = busy, confirmEnabled = name.isNotBlank(), error = error?.let { stringResource(R.string.ichat_p_project_not_created, errorText(it)) },
        extra = { AppField(name, { name = it.take(200) }, stringResource(R.string.ichat_rename_label), Modifier.fillMaxWidth().testTag("project-name"), singleLine = true, enabled = !busy, keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences)) },
    )
}

/** Why the part [at] did not do what was asked. */
@Composable
internal fun ProblemOf(problem: PlaceProblem?, at: String) { if (problem?.at == at) Refusal(stringResource(problem.say, errorText(problem.error)), "place-problem", Modifier.padding(vertical = Space.s1)) }

/** A field that opens something to choose from: a calendar, a clock, the models. It reads as what is chosen, like a [io.uggs.orchestrator.ui.components.SelectField]. */
@Composable
internal fun PickField(label: String, value: String, tag: String, modifier: Modifier = Modifier, enabled: Boolean = true, onClick: () -> Unit) {
    val press = remember { MutableInteractionSource() }
    Column(modifier.fillMaxWidth().clickable(press, indication = null, enabled = enabled, role = Role.Button, onClick = onClick).testTag(tag), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(label, style = MaterialTheme.typography.labelLarge)
        Row(
            Modifier.fillMaxWidth().heightIn(min = Size.TouchMin).clip(AppShape.Control).background(if (enabled) AppTheme.status.control else MaterialTheme.colorScheme.surfaceContainer)
                .indication(press, ripple()).border(controlEdge(enabled), AppShape.Control).padding(horizontal = 14.dp, vertical = Space.s3),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2),
        ) {
            Text(value, Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge)
            Icon(AppIcons.ArrowDown, null, Modifier.size(Size.IconSmall), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

/** A switch with its name and what it means. */
@Composable
internal fun PlaceSwitch(label: String, hint: String?, on: Boolean, tag: String, enabled: Boolean = true, onChange: (Boolean) -> Unit) =
    Row(Modifier.fillMaxWidth().toggleable(on, enabled = enabled, role = Role.Switch, onValueChange = onChange).heightIn(min = 56.dp).testTag(tag), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
        Column(Modifier.weight(1f).padding(vertical = Space.s1)) {
            Text(label, style = MaterialTheme.typography.titleSmall)
            if (hint != null) Text(hint, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Switch(on, onCheckedChange = null, enabled = enabled)
    }

/** "Claude Opus · High"; a model the server no longer offers keeps its bare name. */
internal fun modelWords(engines: List<ChatEngine>, selection: Selection): String =
    listOfNotNull(engines.find(selection)?.model?.label ?: selection.model, selection.effort?.let(::effortText)).joinToString(" · ")

internal const val MEMORY_CHARS = 500
private const val ROWS_SHOWN = 5

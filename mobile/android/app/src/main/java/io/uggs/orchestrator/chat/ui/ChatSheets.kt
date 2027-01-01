package io.uggs.orchestrator.chat.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.chat.data.ChatEngine
import io.uggs.orchestrator.chat.data.Message
import io.uggs.orchestrator.chat.data.Project
import io.uggs.orchestrator.chat.data.Selection
import io.uggs.orchestrator.chat.data.find
import io.uggs.orchestrator.chat.data.with
import io.uggs.orchestrator.ui.components.AppField
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppSheet
import io.uggs.orchestrator.ui.components.ConfirmDialog
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.EngineLogo
import io.uggs.orchestrator.ui.components.Fact
import io.uggs.orchestrator.ui.components.FactList
import io.uggs.orchestrator.ui.components.FactValue
import io.uggs.orchestrator.ui.components.OptionChip
import io.uggs.orchestrator.ui.components.RowDivider
import io.uggs.orchestrator.ui.components.SheetTitle
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import java.text.NumberFormat

/** The plus of the field: what to attach, and what the next message or this chat may do. */
@Composable
internal fun AddSheet(ui: ChatUi, vm: ChatViewModel, media: ChatMedia, onDismiss: () -> Unit) {
    AppSheet(onDismiss, Modifier.testTag("chat-add-sheet")) {
        Column(Modifier.verticalScroll(rememberScrollState())) {
            SheetTitle(stringResource(R.string.ichat_add), onDismiss, Modifier.padding(bottom = Space.s2))
            SheetAction(AppIcons.Photos, stringResource(R.string.ichat_attach_photos), "chat-add-photos") { onDismiss(); media.photos() }
            SheetAction(AppIcons.Camera, stringResource(R.string.ichat_attach_camera), "chat-add-camera") { onDismiss(); media.camera() }
            SheetAction(AppIcons.File, stringResource(R.string.ichat_attach_files), "chat-add-files") { onDismiss(); media.files() }
            val web = ui.engine?.webSearch == true
            val lasting = ui.thread?.detail?.conversation?.temporaryUntil == null
            if (web || ui.server?.fleetAdmin == true || ui.id == null || lasting) RowDivider(Modifier.padding(vertical = Space.s2))
            if (web) {
                SheetSwitch(AppIcons.WebSearch, stringResource(R.string.ichat_web_search), stringResource(R.string.ichat_web_search_hint), ui.webSearch || ui.research, "chat-web-search", enabled = !ui.research, vm::setWebSearch)
                SheetSwitch(AppIcons.Research, stringResource(R.string.ichat_research), stringResource(R.string.ichat_research_hint), ui.research, "chat-research") { vm.setResearch(it); if (it) onDismiss() }
            }
            if (ui.server?.fleetAdmin == true) SheetSwitch(AppIcons.FleetAdmin, stringResource(R.string.ichat_fleet_admin), stringResource(R.string.ichat_fleet_admin_hint), ui.fleetAdmin, "chat-fleet-admin", onChange = vm::setFleetAdmin)
            if (lasting) SheetSwitch(AppIcons.NoMemory, stringResource(R.string.ichat_memory_off), stringResource(R.string.ichat_memory_off_hint), ui.memoryOff || ui.temporary, "chat-memory-off", enabled = !ui.temporary, vm::setMemoryOff)
            if (ui.id == null) SheetSwitch(AppIcons.Temporary, stringResource(R.string.ichat_temporary), stringResource(R.string.ichat_temporary_hint), ui.temporary, "chat-temporary", onChange = vm::setTemporary)
        }
    }
}

@Composable
internal fun SheetAction(icon: ImageVector, label: String, tag: String, danger: Boolean = false, onClick: () -> Unit) {
    val ink = if (danger) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface
    Row(Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onClick).heightIn(min = 52.dp).padding(horizontal = Space.s6, vertical = Space.s2).testTag(tag),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s4)) {
        Icon(icon, null, Modifier.size(20.dp), tint = if (danger) ink else MaterialTheme.colorScheme.onSurfaceVariant)
        Text(label, style = MaterialTheme.typography.bodyLarge, color = ink)
    }
}

@Composable
internal fun SheetSwitch(icon: ImageVector, label: String, hint: String, on: Boolean, tag: String, enabled: Boolean = true, onChange: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth().toggleable(on, enabled = enabled, role = Role.Switch, onValueChange = onChange).heightIn(min = 60.dp).padding(horizontal = Space.s6, vertical = Space.s2).testTag(tag),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s4)) {
        Icon(icon, null, Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        Column(Modifier.weight(1f)) {
            Text(label, style = MaterialTheme.typography.bodyLarge)
            Text(hint, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Switch(on, onCheckedChange = null, enabled = enabled)
    }
}

/** Engine, model and effort. One engine needs no heading. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ModelSheet(engines: List<ChatEngine>, selection: Selection?, onSelect: (Selection) -> Unit, onDismiss: () -> Unit, title: String = stringResource(R.string.ichat_model), efforts: Boolean = true) {
    val offered = engines.filter { it.models.isNotEmpty() || !it.available }
    val chosen = engines.find(selection)
    AppSheet(onDismiss, Modifier.testTag("chat-model-sheet")) {
        Column(Modifier.verticalScroll(rememberScrollState())) {
            SheetTitle(title, onDismiss, Modifier.padding(bottom = Space.s2))
            if (efforts && chosen != null && chosen.model.efforts.size > 1) {
                Heading(stringResource(R.string.ichat_effort))
                FlowRow(Modifier.padding(horizontal = Space.s6).padding(bottom = Space.s3), horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                    chosen.model.efforts.forEach { effort -> OptionChip(effortText(effort), selection?.effort == effort, { onSelect(Selection(chosen.engine.engine, chosen.model.id, effort)) }, Modifier.testTag("effort-$effort")) }
                }
                RowDivider(Modifier.padding(bottom = Space.s2))
            }
            offered.forEach { engine ->
                if (offered.size > 1) Heading(Engine.of(engine.engine).label.ifBlank { engine.engine } + if (engine.available) "" else " · " + stringResource(R.string.ichat_engine_unavailable))
                engine.models.forEach { model ->
                    val picked = chosen?.engine?.engine == engine.engine && chosen.model.id == model.id
                    Row(Modifier.fillMaxWidth().selectable(picked, enabled = engine.available, role = Role.RadioButton) { onSelect(selection.with(engine, model)); if (!efforts || model.efforts.size < 2) onDismiss() }
                        .heightIn(min = 52.dp).padding(horizontal = Space.s6, vertical = Space.s2).testTag("model-${model.id}"), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
                        EngineLogo(Engine.of(engine.engine), size = Size.EngineLogoRow, tint = MaterialTheme.colorScheme.onSurfaceVariant)
                        Text(model.label, Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge, color = if (engine.available) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant)
                        if (picked) Icon(AppIcons.Check, null, Modifier.size(20.dp), tint = MaterialTheme.colorScheme.primary)
                    }
                }
            }
        }
    }
}

@Composable
internal fun Heading(text: String) = Text(text, Modifier.padding(horizontal = Space.s6, vertical = Space.s2).semantics { heading() }, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)

/** Ask again: with the same model, or with another one. */
@Composable
internal fun RetrySheet(ui: ChatUi, message: Message, vm: ChatViewModel, onDismiss: () -> Unit) {
    var other by rememberSaveable { mutableStateOf(false) }
    if (other) return ModelSheet(ui.server?.engines.orEmpty(), message.selection, { vm.retry(message, it); onDismiss() }, onDismiss, stringResource(R.string.ichat_retry_with), efforts = false)
    AppSheet(onDismiss, Modifier.testTag("chat-retry-sheet")) {
        SheetTitle(stringResource(R.string.ichat_retry), onDismiss, Modifier.padding(bottom = Space.s2))
        SheetAction(AppIcons.Retry, stringResource(R.string.ichat_retry_same), "retry-same") { vm.retry(message); onDismiss() }
        SheetAction(AppIcons.Choose, stringResource(R.string.ichat_retry_with), "retry-with") { other = true }
    }
}

@Composable
internal fun DetailsSheet(ui: ChatUi, message: Message, onDismiss: () -> Unit) {
    val count = NumberFormat.getIntegerInstance()
    AppSheet(onDismiss, Modifier.testTag("chat-details-sheet")) {
        SheetTitle(stringResource(R.string.ichat_details), onDismiss, Modifier.padding(bottom = Space.s3))
        FactList(Modifier.padding(horizontal = Space.s6)) {
            message.selection?.let { selection ->
                Fact(stringResource(R.string.ichat_details_engine)) { FactValue(Engine.of(selection.engine).label.ifBlank { selection.engine }) }
                Fact(stringResource(R.string.ichat_model)) { FactValue(ui.server?.engines?.find(selection)?.model?.label ?: selection.model) }
                selection.effort?.let { Fact(stringResource(R.string.ichat_effort)) { FactValue(effortText(it)) } }
            }
            Fact(stringResource(R.string.ichat_details_time)) { FactValue(timeText(message.createdAt)) }
            message.usage?.let { usage ->
                usage.input?.let { Fact(stringResource(R.string.ichat_details_in)) { FactValue(count.format(it)) } }
                usage.output?.let { Fact(stringResource(R.string.ichat_details_out)) { FactValue(count.format(it)) } }
                usage.cacheRead?.let { Fact(stringResource(R.string.ichat_details_cached)) { FactValue(count.format(it)) } }
            }
        }
    }
}

@Composable
internal fun RenameDialog(title: String, onRename: (String) -> Unit, onDismiss: () -> Unit) {
    var name by rememberSaveable { mutableStateOf(title) }
    ConfirmDialog(
        stringResource(R.string.ichat_rename), "", stringResource(R.string.ichat_save), { onRename(name.trim()); onDismiss() }, onDismiss, confirmEnabled = name.isNotBlank() && name.trim() != title,
        extra = { AppField(name, { name = it.take(200) }, stringResource(R.string.ichat_rename_label), Modifier.fillMaxWidth().testTag("chat-rename"), singleLine = true) },
    )
}

/** Which project a conversation belongs to. */
@Composable
internal fun MoveSheet(projects: List<Project>, current: String?, onMove: (String?) -> Unit, onDismiss: () -> Unit) {
    AppSheet(onDismiss, Modifier.testTag("chat-move-sheet")) {
        Column(Modifier.verticalScroll(rememberScrollState())) {
            SheetTitle(stringResource(R.string.ichat_move), onDismiss, Modifier.padding(bottom = Space.s2))
            if (projects.isEmpty()) Text(stringResource(R.string.ichat_move_none), Modifier.padding(horizontal = Space.s6, vertical = Space.s3), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            else (listOf<Project?>(null) + projects).forEach { project ->
                val picked = project?.id == current
                Row(Modifier.fillMaxWidth().selectable(picked, role = Role.RadioButton) { if (!picked) onMove(project?.id); onDismiss() }.heightIn(min = 52.dp).padding(horizontal = Space.s6, vertical = Space.s2),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
                    Icon(if (project == null) AppIcons.Close else AppIcons.Project, null, Modifier.size(Size.IconSmall), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                    Text(project?.name ?: stringResource(R.string.ichat_move_nowhere), Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge)
                    if (picked) Icon(AppIcons.Check, null, Modifier.size(20.dp), tint = MaterialTheme.colorScheme.primary)
                }
            }
        }
    }
}

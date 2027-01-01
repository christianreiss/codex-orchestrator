package io.uggs.orchestrator.chat.ui

import android.Manifest
import android.content.pm.PackageManager
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import io.uggs.orchestrator.R
import io.uggs.orchestrator.chat.data.AttachProblem
import io.uggs.orchestrator.chat.data.Attachment
import io.uggs.orchestrator.chat.data.AttachmentState
import io.uggs.orchestrator.chat.data.find
import io.uggs.orchestrator.feature.conversation.copyPicked
import io.uggs.orchestrator.feature.conversation.newCaptureFile
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.EngineLogo
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.components.contentWidth
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.rememberHaptics
import kotlinx.coroutines.launch
import java.io.File

/** Pictures, camera and files, created once per screen so that a recomposition never loses a running capture. */
internal class ChatMedia(val photos: () -> Unit, val camera: () -> Unit, val files: () -> Unit)

@Composable
internal fun rememberChatMedia(onPick: () -> Unit, onFile: (File, String, String) -> Unit, onProblem: (Int) -> Unit): ChatMedia {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var capturePath by rememberSaveable { mutableStateOf<String?>(null) }
    fun take(uris: List<Uri>) { if (uris.isNotEmpty()) onPick(); scope.launch { uris.forEach { uri -> copyPicked(context, uri)?.let { onFile(it.file, it.name, it.mime) } ?: onProblem(R.string.ichat_attach_unreadable) } } }
    val photos = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(10)) { take(it) }
    val files = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { take(it) }
    val camera = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { ok ->
        val file = capturePath?.let(::File)
        capturePath = null
        if (file != null && ok && file.length() > 0) { onPick(); onFile(file, "photo.jpg", "image/jpeg") } else file?.delete()
    }
    fun capture() {
        val file = newCaptureFile(context)
        capturePath = file.absolutePath
        camera.launch(FileProvider.getUriForFile(context, context.packageName + ".files", file))
    }
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted -> if (granted) capture() else onProblem(R.string.ichat_attach_no_camera) }
    return remember {
        ChatMedia(
            photos = { photos.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) },
            camera = { if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) capture() else permission.launch(Manifest.permission.CAMERA) },
            files = { files.launch(arrayOf("*/*")) },
        )
    }
}

/** What the field asks the page to open or start. */
internal class ComposerActions(
    val add: () -> Unit,
    val model: () -> Unit,
    /** Null where nobody can speak: no microphone, no button. */
    val dictate: (() -> Unit)?,
    val talk: (() -> Unit)?,
    /** What the microphone does right now; null while nobody dictates. */
    val dictation: Dictation? = null,
)

/** The writing field: what is attached, the words, and below them what goes with them. */
@Composable
internal fun ChatComposer(ui: ChatUi, vm: ChatViewModel, actions: ComposerActions, focus: FocusRequester, modifier: Modifier = Modifier) {
    val haptics = rememberHaptics()
    val colors = MaterialTheme.colorScheme
    val muted = colors.onSurfaceVariant
    val interaction = remember { MutableInteractionSource() }
    val focused by interaction.collectIsFocusedAsState()
    // The field is ahead of the draft while somebody types. Only words from elsewhere (dictation, an edited question) come back into it, with the cursor at their end.
    var field by remember { mutableStateOf(TextFieldValue(ui.draft.text, TextRange(ui.draft.text.length))) }
    LaunchedEffect(ui.draft.revision) { if (ui.draft.text != field.text) field = TextFieldValue(ui.draft.text, TextRange(ui.draft.text.length)) }
    fun send() { if (ui.canSend) { haptics.confirm(); vm.send() } }
    Surface(modifier.fillMaxWidth().testTag("chat-composer"), color = colors.surface) {
        Column(Modifier.padding(horizontal = Layout.gutter).contentWidth(MaxWidth.Chat).padding(top = Space.s1, bottom = Space.s3), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
            problemText(ui)?.let { Text(it, Modifier.testTag("chat-problem").semantics { liveRegion = LiveRegionMode.Polite }, style = MaterialTheme.typography.bodyMedium, color = colors.error) }
            Surface(Modifier.fillMaxWidth(), shape = FieldShape, color = AppTheme.status.control, border = BorderStroke(if (focused) 2.dp else 1.dp, if (focused) colors.primary else colors.outline)) {
                Column(Modifier.padding(Space.s1)) {
                    ui.editing?.let { editing ->
                        Mode(AppIcons.Edit, stringResource(R.string.ichat_editing) + if (editing.files.isEmpty()) "" else " · " + stringResource(R.string.ichat_editing_files, editing.files.size), stringResource(R.string.ichat_editing_stop), "chat-editing", vm::stopEditing)
                    }
                    if (ui.draft.files.isNotEmpty()) LazyRow(Modifier.fillMaxWidth().padding(Space.s1).testTag("chat-attachments"), horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                        items(ui.draft.files, key = { it.key }) { AttachmentChip(it, vm) }
                    }
                    BasicTextField(
                        value = field,
                        onValueChange = { next -> val changed = next.text != field.text; field = next; if (changed) vm.type(next.text) },
                        modifier = Modifier.fillMaxWidth().padding(horizontal = Space.s3).heightIn(min = Size.TouchMin).focusRequester(focus).testTag("chat-field").onPreviewKeyEvent { event ->
                            // A hardware keyboard: Enter sends, Shift+Enter is a new line.
                            if ((event.key == Key.Enter || event.key == Key.NumPadEnter) && !event.isShiftPressed) { if (event.type == KeyEventType.KeyDown) send(); true } else false
                        },
                        textStyle = MaterialTheme.typography.bodyLarge.copy(color = colors.onSurface), maxLines = if (Layout.largeText) 5 else 8, interactionSource = interaction, cursorBrush = SolidColor(colors.primary),
                        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                        decorationBox = { inner ->
                            Box(Modifier.padding(vertical = Space.s3)) {
                                if (field.text.isEmpty()) Text(stringResource(actions.dictation?.hint ?: if (ui.research) R.string.ichat_hint_research else R.string.ichat_hint), style = MaterialTheme.typography.bodyLarge, color = muted, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                inner()
                            }
                        },
                    )
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        IconButton(actions.add, Modifier.size(Size.TouchMin).testTag("chat-add")) { Icon(AppIcons.Add, stringResource(R.string.ichat_add), Modifier.size(22.dp), tint = muted) }
                        // Only what is not the rule shows itself; the rest is behind the plus.
                        if (ui.research) Lit(AppIcons.Research, stringResource(R.string.ichat_research), "chat-research-on") { vm.setResearch(false) }
                        if (ui.fleetAdmin) Lit(AppIcons.FleetAdmin, stringResource(R.string.ichat_fleet_admin), "chat-admin-on") { vm.setFleetAdmin(false) }
                        if (ui.memoryOff) Lit(AppIcons.NoMemory, stringResource(R.string.ichat_memory_off), "chat-memory-off-on") { vm.setMemoryOff(false) }
                        Box(Modifier.weight(1f)) { ModelChip(ui, actions.model) }
                        if (actions.dictate != null) DictateButton(actions.dictation, actions.dictate)
                        MainButton(ui, onSend = ::send, onStop = { haptics.reject(); vm.stop() }, onTalk = actions.talk)
                    }
                }
            }
        }
    }
}

/** Send, Stop while an answer runs, or Talk while there is nothing to send. */
@Composable
private fun MainButton(ui: ChatUi, onSend: () -> Unit, onStop: () -> Unit, onTalk: (() -> Unit)?) {
    val empty = ui.draft.text.isBlank() && ui.draft.files.isEmpty()
    val (icon, label, action) = when {
        ui.running -> Triple(AppIcons.StopFilled, R.string.ichat_stop, onStop)
        empty && onTalk != null && ui.editing == null && ui.selection != null -> Triple(AppIcons.Talk, R.string.ichat_talk, onTalk)
        else -> Triple(AppIcons.Sending, R.string.chat_send, onSend)
    }
    val enabled = action != onSend || ui.canSend
    val colors = MaterialTheme.colorScheme
    IconButton(action, Modifier.size(Size.TouchMin).testTag(if (ui.running) "chat-stop" else if (action == onTalk) "chat-talk" else "chat-send"), enabled = enabled) {
        Box(Modifier.size(Size.Control).background(if (enabled) colors.primary else colors.primary.copy(alpha = 0.5f), CircleShape), contentAlignment = Alignment.Center) {
            Icon(icon, stringResource(label), Modifier.size(if (icon == AppIcons.StopFilled) 14.dp else Size.IconSmall), tint = colors.onPrimary)
        }
    }
}

/** Who answers: engine, model and effort, cut short before anything else moves. */
@Composable
private fun ModelChip(ui: ChatUi, onClick: () -> Unit) {
    val chosen = ui.server?.engines?.find(ui.selection)
    val words = if (chosen == null) stringResource(R.string.ichat_model_choose) else listOfNotNull(chosen.model.label, ui.selection?.effort?.let(::effortText)).joinToString(" · ")
    val label = stringResource(R.string.ichat_model_is, words)
    Surface(onClick, Modifier.testTag("chat-model").semantics { contentDescription = label }, enabled = ui.server != null, shape = AppShape.Pill, color = androidx.compose.ui.graphics.Color.Transparent, contentColor = MaterialTheme.colorScheme.onSurfaceVariant) {
        Row(Modifier.heightIn(min = Size.Control).padding(horizontal = Space.s2), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            if (chosen != null) EngineLogo(Engine.of(chosen.engine.engine), tint = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(words, Modifier.weight(1f, fill = false), style = MaterialTheme.typography.labelLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Icon(AppIcons.ArrowDown, null, Modifier.size(Size.IconInline))
        }
    }
}

/** A switch that is on: it says so and goes out with a tap. */
@Composable
private fun Lit(icon: ImageVector, label: String, tag: String, onOff: () -> Unit) {
    val off = stringResource(R.string.ichat_switch_off, label)
    IconButton(onOff, Modifier.size(Size.TouchMin).testTag(tag)) {
        Box(Modifier.size(36.dp).background(MaterialTheme.colorScheme.secondaryContainer, CircleShape), contentAlignment = Alignment.Center) { Icon(icon, off, Modifier.size(Size.IconSmall), tint = MaterialTheme.colorScheme.onSecondaryContainer) }
    }
}

/** What the words will become, above them, with the way back. */
@Composable
private fun Mode(icon: ImageVector, label: String, close: String, tag: String, onClose: () -> Unit) {
    Surface(Modifier.fillMaxWidth().testTag(tag), shape = AppShape.Panel, color = MaterialTheme.colorScheme.surfaceContainer) {
        Row(Modifier.padding(start = Space.s3), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
            Icon(icon, null, Modifier.size(Size.IconInline), tint = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(label, Modifier.weight(1f), style = MaterialTheme.typography.labelLarge)
            IconButton(onClose) { Icon(AppIcons.Close, close, Modifier.size(Size.IconSmall), tint = MaterialTheme.colorScheme.onSurfaceVariant) }
        }
    }
}

@Composable
private fun AttachmentChip(item: Attachment, vm: ChatViewModel) {
    val failed = item.state == AttachmentState.Failed
    val tone = if (failed) StatusTone.Error.colors() else null
    Surface(Modifier.testTag("chat-attachment"), shape = AppShape.Control, color = tone?.container ?: MaterialTheme.colorScheme.surfaceContainer, contentColor = tone?.onContainer ?: MaterialTheme.colorScheme.onSurface) {
        Row(Modifier.padding(start = Space.s3), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.widthIn(max = if (Layout.largeText) 260.dp else 190.dp).padding(vertical = Space.s2)) {
                Text(item.file?.name ?: item.name, style = MaterialTheme.typography.labelLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(
                    when (item.state) {
                        AttachmentState.Ready -> fileSize(item.file?.sizeBytes ?: item.size)
                        AttachmentState.Failed -> item.error?.let { errorText(it) } ?: stringResource(R.string.chat_upload_failed)
                        AttachmentState.Uploading -> stringResource(if (item.isAudio && item.progress >= 1f) R.string.ichat_attach_writing_down else R.string.chat_upload_uploading)
                    },
                    style = MaterialTheme.typography.bodySmall, color = tone?.onContainer ?: MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis,
                )
                if (item.state == AttachmentState.Uploading) LinearProgressIndicator(progress = { item.progress }, modifier = Modifier.widthIn(min = 80.dp).padding(top = Space.s1).clearAndSetSemantics {})
            }
            if (failed && item.local != null) IconButton({ vm.retryUpload(item.key) }) { Icon(AppIcons.Refresh, stringResource(R.string.chat_upload_retry, item.name), Modifier.size(Size.IconSmall)) }
            IconButton({ vm.removeUpload(item.key) }) { Icon(AppIcons.Close, stringResource(R.string.chat_upload_remove, item.name), Modifier.size(Size.IconSmall)) }
        }
    }
}

@Composable
private fun problemText(ui: ChatUi): String? = when (val problem = ui.problem) {
    is ChatProblem.NotSent -> stringResource(R.string.ichat_not_sent, errorText(problem.error))
    is ChatProblem.NotSaved -> stringResource(R.string.ichat_not_saved, errorText(problem.error))
    is ChatProblem.NotStopped -> stringResource(R.string.ichat_not_stopped, errorText(problem.error))
    is ChatProblem.Files -> problem.problems.map { file ->
        when (file) {
            is AttachProblem.Empty -> stringResource(R.string.ichat_attach_empty, file.name)
            is AttachProblem.TooLarge -> stringResource(R.string.ichat_attach_large, file.name, file.megabytes)
            is AttachProblem.TooMany -> stringResource(R.string.ichat_attach_many, file.most)
        }
    }.joinToString("\n")
    null -> if (ui.draft.text.length > (ui.server?.limits?.textChars ?: Int.MAX_VALUE)) stringResource(R.string.ichat_too_long) else null
}

private val FieldShape = RoundedCornerShape(24.dp)

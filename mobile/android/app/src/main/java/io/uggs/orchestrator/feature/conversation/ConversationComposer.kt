package io.uggs.orchestrator.feature.conversation

import android.Manifest
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import io.uggs.orchestrator.R
import io.uggs.orchestrator.data.attachments.Upload
import io.uggs.orchestrator.data.attachments.UploadState
import io.uggs.orchestrator.data.dictation.DictationAvailability
import io.uggs.orchestrator.data.dictation.DictationClip
import io.uggs.orchestrator.domain.RoomRecipients
import io.uggs.orchestrator.feature.hosts.agoText
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppMenu
import io.uggs.orchestrator.ui.components.AppSheet
import io.uggs.orchestrator.ui.components.DotState
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.MenuHeading
import io.uggs.orchestrator.ui.components.PrimaryButton
import io.uggs.orchestrator.ui.components.QuietButton
import io.uggs.orchestrator.ui.components.RowDivider
import io.uggs.orchestrator.ui.components.SecondaryButton
import io.uggs.orchestrator.ui.components.SheetTitle
import io.uggs.orchestrator.ui.components.StatusDot
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.buttonLineGap
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.components.contentWidth
import io.uggs.orchestrator.ui.components.controlEdge
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.rememberHaptics
import io.uggs.orchestrator.ui.theme.tabular
import java.io.File
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** The composer's launchers, created once per screen so a recomposition never loses a running capture. */
internal class ComposerMedia(
    val pickPhotos: () -> Unit,
    val takePhoto: () -> Unit,
    val pickFiles: () -> Unit,
    /** The mic: asks for the permission first, then probes and records. */
    val dictate: () -> Unit,
)

@Composable
internal fun rememberComposerMedia(vm: ConversationViewModel): ComposerMedia {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    // The camera writes into this file; kept across process recreation while the camera app runs.
    var capturePath by rememberSaveable { mutableStateOf<String?>(null) }

    fun attachUris(uris: List<android.net.Uri>) {
        scope.launch {
            uris.forEach { uri ->
                val picked = copyPicked(context, uri)
                if (picked == null) vm.notify(ConversationEffect.Problem(ConversationProblem.Attach)) else vm.attach(picked.file, picked.name, picked.mime)
            }
        }
    }
    val photos = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(10)) { attachUris(it) }
    val files = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { attachUris(it) }
    val camera = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { ok ->
        val file = capturePath?.let(::File)
        capturePath = null
        if (file != null && ok && file.length() > 0) vm.attach(file, "photo.jpg", "image/jpeg") else file?.delete()
    }
    fun launchCamera() {
        val file = newCaptureFile(context)
        capturePath = file.absolutePath
        camera.launch(FileProvider.getUriForFile(context, context.packageName + ".files", file))
    }
    val cameraPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) launchCamera() else vm.notify(ConversationEffect.CameraPermission)
    }
    val micPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) vm.startDictation() else vm.notify(ConversationEffect.MicPermission)
    }
    return remember(vm) {
        ComposerMedia(
            pickPhotos = { photos.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo)) },
            takePhoto = {
                if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) launchCamera()
                else cameraPermission.launch(Manifest.permission.CAMERA)
            },
            pickFiles = { files.launch(arrayOf("*/*")) },
            dictate = {
                if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) vm.startDictation()
                else micPermission.launch(Manifest.permission.RECORD_AUDIO)
            },
        )
    }
}

/** `+`: Photos (Photo Picker), Camera, File. */
@Composable
internal fun AttachSheet(onDismiss: () -> Unit, media: ComposerMedia) {
    AppSheet(onDismiss, Modifier.testTag("attach-sheet")) {
        SheetTitle(stringResource(R.string.chat_attach_title), onDismiss, Modifier.padding(bottom = Space.s2))
        SheetRow(AppIcons.Photos, stringResource(R.string.chat_attach_photos)) { onDismiss(); media.pickPhotos() }
        SheetRow(AppIcons.Camera, stringResource(R.string.chat_attach_camera)) { onDismiss(); media.takePhoto() }
        SheetRow(AppIcons.File, stringResource(R.string.chat_attach_file)) { onDismiss(); media.pickFiles() }
        Spacer(Modifier.heightIn(min = Space.s2))
    }
}

// ---- The open question ----

/** The question the agent waits for, in a card of its own above the field: its answers as buttons, or typed below. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun DecisionBar(decision: DecisionUi, vm: ConversationViewModel) {
    val haptics = rememberHaptics()
    var expanded by rememberSaveable(decision.promptId) { mutableStateOf(false) }
    var overflow by remember(decision.promptId) { mutableStateOf(false) }
    val ground = AppTheme.status.card
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    // The card takes at most 40 % of what the keyboard leaves and scrolls inside, so a long question never pushes the composer away.
    val density = LocalDensity.current
    val window = LocalWindowInfo.current.containerSize.height
    val keyboard = WindowInsets.ime.getBottom(density)
    val typing = keyboard > 0
    val cap = with(density) { ((window - keyboard).coerceAtLeast(0) * DECISION_SHARE).toDp() }
    val scroll = rememberScrollState()
    // Typing folds the question back to its first two lines, read from its first word, so the card leaves the
    // keyboard room; "Show the whole question" opens it again (AN7 R1-23).
    LaunchedEffect(typing) { if (typing) { expanded = false; scroll.scrollTo(0) } }
    Surface(
        Modifier.contentWidth(MaxWidth.Chat).padding(horizontal = Layout.gutter).padding(top = Space.s1).heightIn(max = cap).testTag("decision-bar"),
        shape = AppShape.Panel, color = ground, contentColor = MaterialTheme.colorScheme.onSurface, border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        // Only the question scrolls (a fade at each edge that hides text says there is more, AN7 R1-23); its toggle, the answers
        // and the plan button stay pinned below it, so they are on screen with a long question and the keyboard open (FR-34).
        // The pinned part is measured first and takes what it needs of the cap.
        BoxWithConstraints {
        // A short window (the composer keeps its whole height first; a phone or tablet at large text with the
        // keyboard up) may leave no room for the heading on its own line and one whole line of the question: then
        // the label moves into the question's first line and the padding shrinks, so the question still shows
        // beside its answers. The pinned part is measured, as it wraps at large text; it is the same in both
        // forms, so the choice does not flip back and forth.
        val headingLabel = stringResource(R.string.chat_decision_heading)
        var columnPx by remember(decision.promptId) { mutableIntStateOf(0) }
        var questionPx by remember(decision.promptId) { mutableIntStateOf(0) }
        val pinned = with(density) { (columnPx - questionPx).coerceAtLeast(0).toDp() }
        val full = with(density) {
            Space.s4 * 2 + MaterialTheme.typography.labelLarge.lineHeight.toDp() + Space.s2 + MaterialTheme.typography.bodyLarge.lineHeight.toDp() + pinned
        }
        val compact = decision.question.isNotBlank() && maxHeight < full
        Column(Modifier.fillMaxWidth().padding(horizontal = Space.s4, vertical = if (compact) Space.s2 else Space.s4).onSizeChanged { columnPx = it.height }
            .testTag(if (compact) "decision-compact" else "decision-full"),
            verticalArrangement = Arrangement.spacedBy(Space.s2 + Space.half)) {
            if (decision.promptId.isNotBlank()) {
                Column(Modifier.weight(1f, fill = false).onSizeChanged { questionPx = it.height }.scrollFades(scroll, ground).verticalScroll(scroll),
                    verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    if (!compact) Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                        StatusDot(DotState.Attention)
                        Text(headingLabel, Modifier.weight(1f).semantics { heading() }, style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.Medium))
                        decision.askedAt?.let { Text(agoText(rememberNow(true), it), style = MaterialTheme.typography.labelMedium.tabular.copy(fontWeight = FontWeight.Normal), color = muted) }
                    }
                    if (decision.question.isNotBlank()) {
                        val text = if (!compact) AnnotatedString(decision.question) else buildAnnotatedString {
                            withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) { append(headingLabel) }
                            append("  ")
                            append(decision.question)
                        }
                        Text(text, style = MaterialTheme.typography.bodyLarge, maxLines = if (expanded) Int.MAX_VALUE else if (typing) 2 else QUESTION_LINES,
                            overflow = TextOverflow.Ellipsis, onTextLayout = { if (!expanded) overflow = it.hasVisualOverflow })
                    }
                }
                // Pinned with the answers, on their row when it fits: in a tight window the question text gives way
                // before the way to open it, and the toggle costs no extra line.
                val showToggle = decision.question.isNotBlank() && overflow
                if (decision.choices.isNotEmpty() || showToggle) FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(buttonLineGap()), itemVerticalAlignment = Alignment.CenterVertically,
                ) {
                    decision.choices.forEach { choice ->
                        SecondaryButton(
                            onClick = { haptics.confirm(); vm.choose(choice) },
                            enabled = !decision.busy && decision.ready,
                            modifier = Modifier.testTag("choice-${choice.value}")) { Text(choice.label) }
                    }
                    if (showToggle) QuietButton({ expanded = !expanded }, Modifier.testTag("decision-toggle"), flush = true) {
                        Text(stringResource(if (expanded) R.string.chat_show_less else R.string.chat_show_question))
                    }
                }
                // Typing is the answer: the field below says so itself once somebody writes.
                val hint = when {
                    decision.choices.isNotEmpty() && !decision.ready -> if (decision.typed) R.string.chat_choices_wait_typed else R.string.chat_choices_wait
                    !decision.typed -> null
                    else -> if (decision.choices.isEmpty()) R.string.chat_answer_below else R.string.chat_answer_or_type
                }
                if (hint != null && !typing && !compact) Text(stringResource(hint), Modifier.testTag("answer-hint"), style = MaterialTheme.typography.bodySmall, color = muted)
            }
            when (decision.plan) {
                PlanState.Hidden -> Unit
                PlanState.Waiting -> Text(stringResource(R.string.chat_plan_waiting), style = MaterialTheme.typography.bodyMedium)
                PlanState.Ready, PlanState.Busy -> PrimaryButton(
                    onClick = { haptics.confirm(); vm.approvePlan() },
                    enabled = decision.plan == PlanState.Ready,
                    modifier = Modifier.testTag("approve-plan")) {
                    if (decision.plan == PlanState.Busy) CircularProgressIndicator(Modifier.padding(end = Space.s2).size(Size.IconSmall), strokeWidth = 2.dp)
                    Text(stringResource(R.string.chat_approve_plan))
                }
            }
        }
        }
    }
}

// ---- Composer ----

@Composable
internal fun Composer(ui: ConversationUi, vm: ConversationViewModel, media: ComposerMedia, focus: FocusRequester, onAttach: () -> Unit, modifier: Modifier = Modifier) {
    val composer = ui.composer
    val haptics = rememberHaptics()
    val room = ui.target is ConversationTarget.Room
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    fun send() { if (vm.send()) haptics.confirm() }
    Surface(modifier.fillMaxWidth().testTag("composer"), color = MaterialTheme.colorScheme.surface) {
        Column(Modifier.contentWidth(MaxWidth.Chat).padding(horizontal = Layout.gutter).padding(top = Space.s2, bottom = Space.s3), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
            composer.block?.let { block ->
                Text(blockText(block), Modifier.fillMaxWidth().testTag("composer-block"), style = MaterialTheme.typography.bodySmall, color = muted, textAlign = TextAlign.Center)
            }
            if (composer.uploads.isNotEmpty()) UploadRow(composer.uploads, vm)
            composer.dictation.clips.forEach { clip -> ClipChip(clip, vm, enabled = composer.dictation.phase == DictationPhase.Idle) }
            if (composer.dictation.phase == DictationPhase.Transcribing || composer.dictation.phase == DictationPhase.Checking) ProgressNote(
                stringResource(if (composer.dictation.phase == DictationPhase.Checking) R.string.chat_checking else R.string.chat_transcribing),
                tag = if (composer.dictation.phase == DictationPhase.Checking) "dictation-checking" else "dictation-transcribing",
            )
            if (composer.dictation.phase == DictationPhase.Recording) RecordingBar(composer.dictation, vm)
            else {
                val interaction = remember { MutableInteractionSource() }
                val focused by interaction.collectIsFocusedAsState()
                val colors = MaterialTheme.colorScheme
                // The mic stays beside Send, so dictation can add to what is already written (the text is appended).
                val mic = composer.block == null && composer.dictation.availability != DictationAvailability.NotConfigured
                val placeholder = when {
                    composer.answering -> stringResource(R.string.chat_your_answer)
                    room -> stringResource(R.string.chat_write_room)
                    composer.name != null -> stringResource(R.string.chat_message_to, composer.name)
                    else -> stringResource(R.string.chat_message_hint)
                }
                val attach: @Composable () -> Unit = {
                    IconButton(onAttach, Modifier.size(Size.TouchMin).testTag("composer-attach"), enabled = composer.block == null) {
                        Icon(AppIcons.Add, stringResource(R.string.chat_attach), Modifier.size(20.dp), tint = if (composer.block == null) muted else muted.copy(alpha = 0.5f))
                    }
                }
                val field: @Composable (Modifier) -> Unit = { place ->
                    // The words answer the question, not merely add a message: the field says so while they are written. Large text needs the line.
                    val label = placeholder.takeIf { composer.answering && !Layout.largeText }
                    MessageField(composer.text, vm::setText, ::send, placeholder, label, interaction, place.focusRequester(focus))
                }
                // One field: what a message needs stands inside its edge.
                Surface(Modifier.fillMaxWidth(), shape = FieldShape, color = AppTheme.status.control,
                    border = BorderStroke(if (focused) 2.dp else 1.dp, if (focused) colors.primary else colors.outline)) {
                    Column(Modifier.padding(Space.s1)) {
                        composer.replyPreview?.let { preview ->
                            ContextChip(stringResource(R.string.chat_replying_to, quoteAuthor(preview.author)), quoteContent(preview.content),
                                closeLabel = stringResource(R.string.chat_cancel_reply), tag = "reply-chip") { vm.replyTo(null) }
                        }
                        // In a room, and at large text on a phone, the words get the whole width and the buttons a row below them.
                        if (room || Layout.largeText) {
                            field(Modifier.fillMaxWidth().padding(horizontal = Space.s2))
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                attach()
                                Box(Modifier.weight(1f)) { if (room && composer.block == null) composer.recipients?.let { RecipientsChip(it, ui, vm) } }
                                if (mic) MicButton(composer.dictation, media, vm)
                                SendButton(::send, composer.canSend)
                            }
                        } else Row(verticalAlignment = Alignment.Bottom) {
                            attach()
                            field(Modifier.weight(1f))
                            if (mic) MicButton(composer.dictation, media, vm)
                            SendButton(::send, composer.canSend)
                        }
                    }
                }
            }
            // Said before sending, never in the way: the draft and Send stay as they are.
            if (room && composer.nobodyChosen) Text(stringResource(R.string.chat_recipients_choose), Modifier.testTag("recipients-choose"), style = MaterialTheme.typography.bodySmall, color = muted)
            else if (room && composer.recipientsWarning) Row(Modifier.testTag("recipients-warning"), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                Icon(AppIcons.Attention, null, Modifier.size(Size.IconInline), tint = AppTheme.status.attention)
                Text(stringResource(R.string.chat_recipients_nobody_online), style = MaterialTheme.typography.bodySmall, color = muted)
            }
        }
    }
}

@Composable
private fun MessageField(text: String, onText: (String) -> Unit, onSend: () -> Unit, placeholder: String, label: String?, interaction: MutableInteractionSource, modifier: Modifier) {
    val colors = MaterialTheme.colorScheme
    val style = MaterialTheme.typography.bodyLarge
    BasicTextField(
        value = text,
        onValueChange = onText,
        modifier = modifier.heightIn(min = Size.TouchMin).testTag("composer-field")
            .onPreviewKeyEvent { event ->
                // Hardware keyboard: Enter sends, Shift+Enter is a new line.
                if ((event.key == Key.Enter || event.key == Key.NumPadEnter) && !event.isShiftPressed) {
                    if (event.type == KeyEventType.KeyDown) onSend()
                    true
                } else false
            },
        textStyle = style.copy(color = colors.onSurface),
        maxLines = 6,
        interactionSource = interaction,
        cursorBrush = SolidColor(colors.primary),
        decorationBox = { field ->
            Column(Modifier.padding(horizontal = Space.s1, vertical = Space.s3)) {
                if (label != null && text.isNotEmpty()) Text(label, Modifier.testTag("composer-label"), style = MaterialTheme.typography.labelMedium, color = colors.onSurfaceVariant, maxLines = 1)
                Box(contentAlignment = Alignment.CenterStart) {
                    if (text.isEmpty()) Text(placeholder, style = style, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    field()
                }
            }
        },
    )
}

/** Send: a filled disc with an arrow; with nothing to send it is pale, not gone. */
@Composable
private fun SendButton(onClick: () -> Unit, enabled: Boolean) {
    val colors = MaterialTheme.colorScheme
    IconButton(onClick, Modifier.size(Size.TouchMin).testTag("composer-send"), enabled = enabled) {
        Box(Modifier.size(Size.Control).background(if (enabled) colors.primary else colors.primary.copy(alpha = 0.5f), CircleShape), contentAlignment = Alignment.Center) {
            Icon(AppIcons.Sending, stringResource(R.string.chat_send), Modifier.size(Size.IconSmall), tint = if (enabled) colors.onPrimary else colors.onPrimary.copy(alpha = 0.9f))
        }
    }
}

/** What the message answers, inside the field above the words, with the way to drop it. */
@Composable
private fun ContextChip(title: String, body: String, closeLabel: String, tag: String, onClose: () -> Unit) {
    Surface(Modifier.fillMaxWidth().testTag(tag), shape = AppShape.Control, color = MaterialTheme.colorScheme.surfaceContainer) {
        Row(Modifier.padding(start = Space.s3), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f).padding(vertical = Space.s2)) {
                Text(title, style = MaterialTheme.typography.labelLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (body.isNotBlank()) Text(body, style = MaterialTheme.typography.bodySmall, maxLines = 2, overflow = TextOverflow.Ellipsis,
                    color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            IconButton(onClose) { Icon(AppIcons.Close, closeLabel, Modifier.size(Size.IconSmall), tint = MaterialTheme.colorScheme.onSurfaceVariant) }
        }
    }
}

@Composable
private fun ProgressNote(text: String, tag: String) {
    Row(Modifier.testTag(tag).semantics(mergeDescendants = true) {}, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
        CircularProgressIndicator(Modifier.size(Size.IconSmall), strokeWidth = 2.dp)
        Text(text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
private fun UploadRow(uploads: List<Upload>, vm: ConversationViewModel) {
    LazyRow(Modifier.fillMaxWidth().testTag("attachment-previews"), horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
        items(uploads, key = { it.id }) { upload -> UploadChip(upload, vm) }
    }
}

@Composable
private fun UploadChip(upload: Upload, vm: ConversationViewModel) {
    val failed = upload.state == UploadState.Failed
    val stateWord = stringResource(when (upload.state) {
        UploadState.Uploading -> R.string.chat_upload_uploading
        UploadState.Ready -> R.string.chat_upload_ready
        UploadState.Failed -> R.string.chat_upload_failed
    })
    val colors = if (failed) StatusTone.Error.colors() else null
    Surface(Modifier.testTag("upload-${upload.name}"), shape = AppShape.Chip, color = colors?.container ?: MaterialTheme.colorScheme.surfaceContainer,
        contentColor = colors?.onContainer ?: MaterialTheme.colorScheme.onSurface) {
        Row(Modifier.padding(start = Space.s3), verticalAlignment = Alignment.CenterVertically) {
            // The state is glyph + word, and the word may wrap: at large text a one-line cap left "Upload" of "Upload failed".
            Column(Modifier.widthIn(max = if (Layout.largeText) 260.dp else 180.dp).semantics(mergeDescendants = true) { stateDescription = stateWord }) {
                Text(upload.name, style = MaterialTheme.typography.labelLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s1)) {
                    if (upload.state != UploadState.Uploading) {
                        Icon(if (failed) AppIcons.Error else AppIcons.Check, null, Modifier.size(Size.IconSmall),
                            tint = colors?.onContainer ?: StatusTone.Ok.colors().foreground)
                    }
                    Text(stateWord, style = MaterialTheme.typography.labelMedium, color = colors?.onContainer ?: MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2)
                }
                if (upload.state == UploadState.Uploading)
                    LinearProgressIndicator(progress = { upload.progress }, modifier = Modifier.widthIn(min = 80.dp).padding(top = Space.s1).clearAndSetSemantics {})
            }
            if (failed) IconButton({ vm.retryUpload(upload.id) }) { Icon(AppIcons.Refresh, stringResource(R.string.chat_upload_retry, upload.name)) }
            IconButton({ vm.removeUpload(upload.id) }) {
                Icon(AppIcons.Close, stringResource(if (upload.state == UploadState.Uploading) R.string.chat_upload_cancel else R.string.chat_upload_remove, upload.name))
            }
        }
    }
}

/** "Dictation not transcribed · Retry · Discard": the buttons sit under the words, never beside them. */
@Composable
private fun ClipChip(clip: DictationClip, vm: ConversationViewModel, enabled: Boolean) {
    // Quieter than the decision bar, which owns the attention container: a neutral card with an attention glyph.
    val colors = StatusTone.Attention.colors()
    Surface(Modifier.fillMaxWidth().testTag("dictation-clip"), shape = AppShape.Control, color = MaterialTheme.colorScheme.surfaceContainer, contentColor = MaterialTheme.colorScheme.onSurface) {
        Column(Modifier.padding(start = Space.s3, end = Space.s1, top = Space.s2)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                Icon(AppIcons.Warning, null, Modifier.size(Size.IconSmall), tint = colors.foreground)
                Text(stringResource(R.string.chat_clip_not_transcribed), style = MaterialTheme.typography.bodyMedium)
            }
            FlowRow(Modifier.align(Alignment.End), horizontalArrangement = Arrangement.End) {
                // The constructive action first, as everywhere else (Edit · Discard, Check again · Discard).
                QuietButton({ vm.retryClip(clip) }, Modifier.testTag("clip-retry"), enabled = enabled) { Text(stringResource(R.string.action_retry)) }
                QuietButton({ vm.discardClip(clip) }, Modifier.testTag("clip-discard"), enabled = enabled) { Text(stringResource(R.string.chat_discard)) }
            }
        }
    }
}

@Composable
private fun MicButton(dictation: DictationUi, media: ComposerMedia, vm: ConversationViewModel) {
    val offNetwork = dictation.availability == DictationAvailability.HomeNetworkOnly
    // The speech service answered but is busy: the mic keeps its look and says so; a tap explains, as off-network.
    val serviceBusy = dictation.availability == DictationAvailability.Busy
    val unavailable = stringResource(R.string.chat_dictate_off_network)
    val serviceBusyWord = stringResource(R.string.chat_dictate_busy)
    val busy = dictation.phase != DictationPhase.Idle
    IconButton(
        onClick = { if (offNetwork || serviceBusy) vm.explainDictation() else media.dictate() },
        enabled = !busy,
        modifier = Modifier.size(Size.TouchMin).testTag("composer-mic").semantics {
            if (offNetwork) stateDescription = unavailable else if (serviceBusy) stateDescription = serviceBusyWord
        },
    ) {
        // Off the home network the mic looks disabled but still explains itself on a tap.
        Icon(if (offNetwork) AppIcons.MicOff else AppIcons.Mic, stringResource(R.string.chat_dictate), Modifier.size(20.dp).alpha(if (offNetwork) 0.6f else 1f), tint = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/** Replaces the field while recording: timer, level, Cancel, "Stop & insert". */
@Composable
private fun RecordingBar(dictation: DictationUi, vm: ConversationViewModel) {
    var elapsed by remember { mutableLongStateOf(0L) }
    var level by remember { mutableFloatStateOf(0f) }
    LaunchedEffect(dictation.startedAt) {
        while (true) {
            elapsed = (System.nanoTime() / 1_000_000 - dictation.startedAt).coerceAtLeast(0) / 1000
            level = vm.level()
            delay(100)
        }
    }
    val haptics = rememberHaptics()
    val timer = "%d:%02d".format(elapsed / 60, elapsed % 60)
    val recording = stringResource(R.string.chat_recording)
    val meter: @Composable () -> Unit = {
        Row(Modifier.clearAndSetSemantics { contentDescription = recording }, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
            Box(Modifier.size(Space.s3).background(MaterialTheme.colorScheme.error, CircleShape))
            Text(timer, style = MaterialTheme.typography.titleSmall.tabular)
            LinearProgressIndicator(progress = { level }, modifier = Modifier.widthIn(min = Size.TouchMin, max = 160.dp))
        }
    }
    val buttons: @Composable () -> Unit = {
        QuietButton({ haptics.reject(); vm.cancelDictation() }, Modifier.testTag("dictation-cancel")) { Text(stringResource(R.string.action_cancel)) }
        PrimaryButton({ haptics.confirm(); vm.finishDictation() }, Modifier.testTag("dictation-stop")) { Text(stringResource(R.string.chat_stop_insert)) }
    }
    Surface(Modifier.fillMaxWidth().testTag("dictation-recording"), shape = FieldShape, color = AppTheme.status.control, border = controlEdge()) {
        if (Layout.largeText) Column(Modifier.padding(Space.s3), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
            meter()
            Row(Modifier.align(Alignment.End), horizontalArrangement = Arrangement.spacedBy(Space.s2)) { buttons() }
        } else Row(Modifier.padding(start = Space.s4, end = Space.s2), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.weight(1f)) { meter() }
            buttons()
        }
    }
}

/** "To: Everyone ⌄": who should answer a room message. A warning about it has its own line under the field. */
@Composable
private fun RecipientsChip(recipients: RoomRecipients, ui: ConversationUi, vm: ConversationViewModel) {
    var open by remember { mutableStateOf(false) }
    val members = ui.header.members
    val chosen = (recipients as? RoomRecipients.Members)?.ids
    val asks = recipients != RoomRecipients.Share
    val now = ui.composer.timingAvailable && ui.composer.immediate && asks
    val to = when (recipients) {
        RoomRecipients.Share -> stringResource(R.string.chat_to_room)
        RoomRecipients.AskAll -> stringResource(R.string.chat_to_everyone)
        is RoomRecipients.Members -> when (recipients.ids.size) {
            0 -> stringResource(R.string.chat_to_choose)
            1 -> stringResource(R.string.chat_to_member, members.firstOrNull { it.id in recipients.ids }?.name ?: stringResource(R.string.chat_member_unnamed))
            else -> stringResource(R.string.chat_to_members, recipients.ids.size)
        }
    }
    val choose = stringResource(R.string.chat_choose_recipients)
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Box {
        Surface(
            onClick = { open = true },
            modifier = Modifier.semantics { stateDescription = choose }.testTag("recipients-chip"),
            shape = AppShape.Pill, color = if (open) MaterialTheme.colorScheme.surfaceContainer else Color.Transparent, contentColor = if (open) MaterialTheme.colorScheme.onSurface else muted,
        ) {
            Row(Modifier.padding(horizontal = Space.s3, vertical = 7.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s1)) {
                Text(if (now) stringResource(R.string.chat_to_now, to) else to, Modifier.weight(1f, fill = false), style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Icon(AppIcons.ArrowDown, null, Modifier.size(Size.IconInline))
            }
        }
        AppMenu(open, { open = false }) {
            MenuHeading(stringResource(R.string.chat_recipients_title))
            AudienceItem(R.string.chat_recipients_everyone, recipients == RoomRecipients.AskAll, "recipients-all") { vm.setRecipients(RoomRecipients.AskAll) }
            if (members.isNotEmpty()) AudienceItem(R.string.chat_recipients_some, chosen != null, "recipients-some") { if (chosen == null) vm.setRecipients(RoomRecipients.Members(emptySet())) }
            if (chosen != null) members.forEach { member ->
                DropdownMenuItem(
                    text = {
                        Text(buildAnnotatedString {
                            append(member.name ?: stringResource(R.string.chat_member_unnamed))
                            withStyle(SpanStyle(color = muted)) { append(" · " + memberWord(member.presence)) }
                        })
                    },
                    leadingIcon = { Checkbox(member.id in chosen, onCheckedChange = null) },
                    onClick = { vm.setRecipients(recipients.toggle(member.id)) },
                    modifier = Modifier.padding(start = Space.s6).testTag("recipients-member-${member.id}").semantics { role = Role.Checkbox; toggleableState = ToggleableState(member.id in chosen) },
                )
            }
            AudienceItem(R.string.chat_recipients_nobody, recipients == RoomRecipients.Share, "recipients-share") { vm.setRecipients(RoomRecipients.Share) }
            if (ui.composer.timingAvailable) {
                RowDivider(Modifier.padding(vertical = Space.s1))
                // Only a message that asks somebody is delivered; without a request there is nothing to hurry.
                DropdownMenuItem(
                    text = {
                        Column(Modifier.widthIn(max = 260.dp).padding(vertical = Space.s1), verticalArrangement = Arrangement.spacedBy(Space.half)) {
                            Text(stringResource(R.string.chat_deliver_now))
                            Text(stringResource(if (asks) R.string.chat_deliver_now_hint else R.string.chat_deliver_now_share), style = MaterialTheme.typography.bodySmall, color = muted)
                        }
                    },
                    leadingIcon = { Checkbox(now, onCheckedChange = null, enabled = asks) },
                    enabled = asks,
                    onClick = { vm.setImmediate(!ui.composer.immediate) },
                    modifier = Modifier.testTag("recipients-now").semantics { role = Role.Checkbox; toggleableState = ToggleableState(now) },
                )
            }
        }
    }
}

/** One answer to "Who should answer?"; the menu stays open, so the choice can be seen and refined. */
@Composable
private fun AudienceItem(label: Int, chosen: Boolean, tag: String, onClick: () -> Unit) {
    DropdownMenuItem(text = { Text(stringResource(label)) }, leadingIcon = { RadioButton(chosen, onClick = null) }, onClick = onClick,
        modifier = Modifier.testTag(tag).semantics { role = Role.RadioButton; selected = chosen })
}

/** The largest share of the height the keyboard leaves that the decision bar may take. */
private const val DECISION_SHARE = 0.4f

/** Lines of a question shown at once; a longer one opens on request. */
private const val QUESTION_LINES = 6

/** The composer field and the recording bar that replaces it. */
private val FieldShape = RoundedCornerShape(Space.s5)

/** Draws a [color] fade over the top and bottom edge of a scrolled viewport while content is hidden there. */
private fun Modifier.scrollFades(scroll: ScrollState, color: Color): Modifier = drawWithContent {
    drawContent()
    val edge = 24.dp.toPx().coerceAtMost(size.height / 3)
    if (scroll.value > 0) drawRect(Brush.verticalGradient(listOf(color, Color.Transparent), startY = 0f, endY = edge), size = androidx.compose.ui.geometry.Size(size.width, edge))
    if (scroll.value < scroll.maxValue) drawRect(
        Brush.verticalGradient(listOf(Color.Transparent, color), startY = size.height - edge, endY = size.height),
        topLeft = Offset(0f, size.height - edge), size = androidx.compose.ui.geometry.Size(size.width, edge),
    )
}

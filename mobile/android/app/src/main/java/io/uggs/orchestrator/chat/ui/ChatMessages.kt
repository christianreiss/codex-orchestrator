package io.uggs.orchestrator.chat.ui

import android.content.ClipData
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.chat.data.ChatAction
import io.uggs.orchestrator.chat.data.ChatEngine
import io.uggs.orchestrator.chat.data.DocumentRef
import io.uggs.orchestrator.chat.data.FileRef
import io.uggs.orchestrator.chat.data.Message
import io.uggs.orchestrator.chat.data.Part
import io.uggs.orchestrator.chat.data.WebHit
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.feature.conversation.markdown.COPIED_MS
import io.uggs.orchestrator.feature.conversation.markdown.MarkdownBlock
import io.uggs.orchestrator.feature.conversation.markdown.MdBlock
import io.uggs.orchestrator.feature.conversation.markdown.TypedText
import io.uggs.orchestrator.feature.conversation.markdown.defaultMarkdownColors
import io.uggs.orchestrator.feature.conversation.markdown.safeLink
import io.uggs.orchestrator.ui.components.AppField
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.DotState
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.EngineLogo
import io.uggs.orchestrator.ui.components.Fact
import io.uggs.orchestrator.ui.components.FactList
import io.uggs.orchestrator.ui.components.FactValue
import io.uggs.orchestrator.ui.components.PrimaryButton
import io.uggs.orchestrator.ui.components.QuietButton
import io.uggs.orchestrator.ui.components.RowDivider
import io.uggs.orchestrator.ui.components.SecondaryButton
import io.uggs.orchestrator.ui.components.StatusDot
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.monospace
import io.uggs.orchestrator.ui.theme.rememberHaptics
import io.uggs.orchestrator.ui.theme.tabular
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.net.URI

/** What the rows can ask for. One object, so that a row that did not change is not drawn again. */
@Immutable
internal class ChatActions(
    val openFile: (FileRef) -> Unit,
    val openDocument: (DocumentRef) -> Unit,
    val edit: (Message) -> Unit,
    val retry: (Message) -> Unit,
    val retryWith: (Message) -> Unit,
    val branch: (String) -> Unit,
    val details: (Message) -> Unit,
    val decide: (action: String, approve: Boolean, confirmText: String?) -> Unit,
    val readAloud: (Message) -> Unit,
    val downloadAll: (Message) -> Unit,
)

/** What the rows need to know beside their message. */
@Immutable
internal data class RowContext(
    val engines: List<ChatEngine> = emptyList(),
    /** While an answer runs or is being sent, nothing starts another. */
    val locked: Boolean = false,
    val deciding: Map<String, Boolean> = emptyMap(),
    val undecided: Map<String, AppError> = emptyMap(),
    /** Reading out exists on this server. */
    val canRead: Boolean = false,
    /** The answer that is being read out. */
    val reading: String? = null,
    /** A message a search led to. */
    val marked: String? = null,
)

@Composable
internal fun ChatRowView(row: ChatRow, context: RowContext, actions: ChatActions) {
    val marked = context.marked == row.message.id
    val mark = MaterialTheme.colorScheme.primary
    Box(if (!marked) Modifier else Modifier.drawBehind { drawRect(mark, size = androidx.compose.ui.geometry.Size(3.dp.toPx(), size.height), topLeft = androidx.compose.ui.geometry.Offset(-10.dp.toPx(), 0f)) }.testTag("marked-message")) {
        when (row) {
            is ChatRow.Question -> Question(row.message, context, actions)
            is ChatRow.FromAgent -> AgentWords(row, context, actions)
            is ChatRow.Words -> SelectionContainer { MarkdownBlock(row.block, defaultMarkdownColors(), first = row.first) }
            is ChatRow.Thinking -> ActivityLine(
                stringResource(if (row.live) R.string.ichat_thinking else R.string.ichat_thought), live = row.live, line = row.text.trimEnd().substringAfterLast('\n'),
            ) { SelectionContainer { Text(row.text.trim(), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant) } }
            is ChatRow.Search -> ActivityLine(stringResource(R.string.ichat_searched, row.search.query)) {
                if (row.search.results.isEmpty()) Text(stringResource(R.string.ichat_search_nothing), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                else SourceList(row.search.results)
            }
            is ChatRow.Tool -> ActivityLine(
                if (row.tool.state == "failed") stringResource(R.string.ichat_tool_failed, row.tool.label) else row.tool.label, live = row.live, failed = row.tool.state == "failed", detail = null,
            )
            is ChatRow.Programs -> Programs(row.runs)
            is ChatRow.Files -> FileCards(row.files, actions)
            is ChatRow.Document -> DocumentCard(row.document.document, actions)
            is ChatRow.Card -> ActionCard(row.card.action, context, actions)
            is ChatRow.Research -> ResearchCard(row.research, row.message.running)
            is ChatRow.Working -> ActivityLine(stringResource(R.string.ichat_working), live = true, detail = null)
            is ChatRow.Foot -> AnswerFoot(row, context, actions)
        }
    }
}

/** The room above a row: between messages, between the parts of one, and next to nothing between lines of work. */
internal fun gapBefore(row: ChatRow, previous: ChatRow?) = when {
    previous == null -> 0.dp
    previous.message.id != row.message.id -> Space.s6
    row is ChatRow.Foot -> Space.s1
    quiet(row) && quiet(previous) -> 0.dp
    quiet(row) || quiet(previous) -> Space.s1
    else -> 10.dp
}
private fun quiet(row: ChatRow) = row is ChatRow.Thinking || row is ChatRow.Search || row is ChatRow.Tool || row is ChatRow.Programs || row is ChatRow.Working

// ---- What the user asked ----

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun Question(message: Message, context: RowContext, actions: ChatActions) {
    val you = stringResource(R.string.ichat_you)
    Column(Modifier.fillMaxWidth().semantics { contentDescription = you }, horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(Space.half)) {
        if (message.files.isNotEmpty()) FlowRow(horizontalArrangement = Arrangement.spacedBy(Space.s2, Alignment.End), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
            message.files.forEach { file -> if (file.kind == "image") ChatImage(file, Modifier.size(128.dp, 96.dp).clip(AppShape.Control).clickable(onClickLabel = file.name, role = Role.Button) { actions.openFile(file) }, crop = true) else FileChip(file) { actions.openFile(file) } }
        }
        if (message.text.isNotEmpty()) Surface(Modifier.widthIn(max = 560.dp).padding(start = Space.s8), shape = AppShape.Bubble, color = MaterialTheme.colorScheme.secondaryContainer, contentColor = MaterialTheme.colorScheme.onSecondaryContainer) {
            SelectionContainer { TypedText(message.text, Modifier.padding(horizontal = Space.s4, vertical = 10.dp)) }
        }
        Row(Modifier.offset(x = ACTION_INSET), verticalAlignment = Alignment.CenterVertically) {
            Branches(message, context, actions)
            if (message.text.isNotEmpty()) CopyButton(message.text)
            SmallAction(AppIcons.Edit, stringResource(R.string.ichat_edit), enabled = !context.locked, tag = "message-edit") { actions.edit(message) }
        }
    }
}

@Composable
private fun Branches(message: Message, context: RowContext, actions: ChatActions) {
    val branch = branchOf(message) ?: return
    Row(verticalAlignment = Alignment.CenterVertically) {
        SmallAction(AppIcons.Back, stringResource(R.string.ichat_branch_previous), enabled = branch.previous != null && !context.locked, tag = "branch-previous") { branch.previous?.let(actions.branch) }
        Text("${branch.position} / ${branch.total}", style = MaterialTheme.typography.labelMedium.tabular, color = MaterialTheme.colorScheme.onSurfaceVariant)
        SmallAction(AppIcons.Chevron, stringResource(R.string.ichat_branch_next), enabled = branch.next != null && !context.locked, tag = "branch-next") { branch.next?.let(actions.branch) }
    }
}

@Composable
internal fun SmallAction(icon: ImageVector, label: String, modifier: Modifier = Modifier, enabled: Boolean = true, tag: String = "", onClick: () -> Unit) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    IconButton(onClick, modifier.size(Size.TouchMin).testTag(tag), enabled = enabled) { Icon(icon, label, Modifier.size(Size.IconSmall), tint = if (enabled) muted else muted.copy(alpha = 0.4f)) }
}

@Composable
private fun CopyButton(text: String) {
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    var copied by remember(text) { mutableStateOf(false) }
    LaunchedEffect(copied) { if (copied) { delay(COPIED_MS); copied = false } }
    val label = stringResource(if (copied) R.string.chat_copied else R.string.chat_copy)
    SmallAction(if (copied) AppIcons.Check else AppIcons.Copy, label, tag = "message-copy") { scope.launch { clipboard.setClipEntry(ClipEntry(ClipData.newPlainText(label, text))); copied = true } }
}

// ---- What happened beside the words ----

/** One quiet line for thinking, a search, a tool or a program; it opens to its detail. */
@Composable
internal fun ActivityLine(label: String, live: Boolean = false, line: String = "", failed: Boolean = false, detail: (@Composable () -> Unit)?) {
    var open by rememberSaveable { mutableStateOf(false) }
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    val turn by animateFloatAsState(if (open) 90f else 0f, label = "disclosure")
    val state = stringResource(if (open) R.string.ichat_open else R.string.ichat_folded)
    Column(Modifier.fillMaxWidth()) {
        Row(
            (if (detail == null) Modifier else Modifier.clip(AppShape.Chip).clickable(role = Role.Button) { open = !open }.semantics { stateDescription = state })
                .fillMaxWidth().heightIn(min = if (detail == null) 32.dp else Size.TouchMin),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2),
        ) {
            if (live) StatusDot(DotState.Working, Modifier.padding(horizontal = Space.half))
            Text(label, Modifier.weight(1f, fill = false), style = MaterialTheme.typography.bodyMedium, color = if (failed) MaterialTheme.colorScheme.error else muted, maxLines = if (open) 6 else 1, overflow = TextOverflow.Ellipsis)
            if (live && line.isNotBlank() && !open) Text(line, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium, color = muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (detail != null) Icon(AppIcons.Chevron, null, Modifier.size(Size.IconInline).rotate(turn), tint = muted)
        }
        if (open && detail != null) {
            val edge = MaterialTheme.colorScheme.outlineVariant
            Box(Modifier.padding(bottom = Space.s2).drawBehind { drawRect(edge, size = androidx.compose.ui.geometry.Size(1.dp.toPx(), size.height)) }.padding(start = Space.s3)) { detail() }
        }
    }
}

@Composable
private fun Programs(runs: List<Part.Code>) {
    val running = runs.any { it.state == "running" }
    val failed = runs.count { it.state == "failed" }
    val label = when {
        runs.size == 1 -> stringResource(if (running) R.string.ichat_program_running else if (failed > 0) R.string.ichat_program_failed else R.string.ichat_program_ran)
        running -> pluralStringResource(R.plurals.ichat_programs_running, runs.size, runs.size)
        failed > 0 -> stringResource(R.string.ichat_programs_failed, runs.size, failed)
        else -> pluralStringResource(R.plurals.ichat_programs_ran, runs.size, runs.size)
    }
    ActivityLine(label, live = running, failed = failed > 0) {
        Column(verticalArrangement = Arrangement.spacedBy(Space.s4)) {
            runs.forEach { run ->
                Column(verticalArrangement = Arrangement.spacedBy(Space.s1)) {
                    MarkdownBlock(MdBlock.Code(run.language, run.code), defaultMarkdownColors(), first = true)
                    run.output?.let { output ->
                        Text(stringResource(if (output.isEmpty()) R.string.ichat_program_no_output else R.string.ichat_program_output), Modifier.padding(top = Space.s1), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        if (output.isNotEmpty()) MarkdownBlock(MdBlock.Code(null, output.take(OUTPUT_SHOWN)), defaultMarkdownColors(), first = true)
                    }
                }
            }
        }
    }
}
/** What a program printed can be endless; its whole text is in the file it wrote. */
private const val OUTPUT_SHOWN = 20_000

@Composable
private fun SourceList(results: List<WebHit>) {
    val uri = LocalUriHandler.current
    Column {
        results.forEach { hit ->
            val target = safeLink(hit.url)
            Column(
                (if (target == null) Modifier else Modifier.clip(AppShape.Chip).clickable(role = Role.Button) { runCatching { uri.openUri(target) } }).fillMaxWidth().heightIn(min = Size.TouchMin).padding(vertical = Space.s1),
                verticalArrangement = Arrangement.Center,
            ) {
                Text(hit.title.ifBlank { hit.url }, style = MaterialTheme.typography.bodyMedium, color = if (target != null) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(siteOf(hit.url), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}
private fun siteOf(url: String) = runCatching { URI(url).host }.getOrNull()?.removePrefix("www.") ?: url

// ---- Research ----

@Composable
private fun ResearchCard(research: Part.Research, running: Boolean) {
    val going = running && research.state != "done" && research.state != "failed"
    val pages = research.questions.sumOf { it.pages }
    val line = when {
        research.state == "done" -> pluralStringResource(R.plurals.ichat_research_done, research.sources, research.sources)
        research.state == "failed" || !running -> stringResource(R.string.ichat_research_unfinished)
        research.state == "planning" -> stringResource(R.string.ichat_research_planning)
        research.state == "writing" -> stringResource(R.string.ichat_research_writing)
        pages > 0 -> pluralStringResource(R.plurals.ichat_research_searching, pages, pages)
        else -> stringResource(R.string.ichat_research_searching_start)
    }
    // Folded once it is done, unless the reader says otherwise.
    var chosen by rememberSaveable { mutableStateOf<Boolean?>(null) }
    val open = (chosen ?: (research.state != "done")) && research.questions.isNotEmpty()
    CardFrame(Modifier.testTag("research")) {
        Row(
            Modifier.fillMaxWidth().clickable(enabled = research.questions.isNotEmpty(), role = Role.Button) { chosen = !open }.heightIn(min = 56.dp).padding(horizontal = Space.s4, vertical = Space.s2),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3),
        ) {
            if (going) StatusDot(DotState.Working) else Icon(AppIcons.Research, null, Modifier.size(Size.IconSmall), tint = MaterialTheme.colorScheme.onSurfaceVariant)
            Column(Modifier.weight(1f)) {
                Text(research.title.ifBlank { stringResource(R.string.ichat_research) }, style = MaterialTheme.typography.titleSmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(line, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            if (research.questions.isNotEmpty()) Icon(if (open) AppIcons.ArrowUp else AppIcons.ArrowDown, null, Modifier.size(Size.IconSmall), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        if (open) {
            RowDivider()
            Column(Modifier.padding(horizontal = Space.s4, vertical = Space.s3), verticalArrangement = Arrangement.spacedBy(Space.s3)) {
                research.questions.forEach { question ->
                    val state = if (question.state == "running" && !going) "failed" else question.state
                    Row(horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
                        StatusDot(when (state) { "running" -> DotState.Working; "done" -> DotState.On; "failed" -> DotState.Failed; else -> DotState.Off }, Modifier.padding(top = 6.dp))
                        Column {
                            Text(question.question, style = MaterialTheme.typography.bodyMedium)
                            Text(
                                if (state == "waiting") stringResource(R.string.ichat_research_waiting) else stringResource(R.string.ichat_research_counts, question.pages, question.findings),
                                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
            }
        }
        if (going) {
            RowDivider()
            Text(stringResource(R.string.ichat_research_goes_on), Modifier.padding(horizontal = Space.s4, vertical = Space.s2), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@Composable
internal fun CardFrame(modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    Surface(modifier.fillMaxWidth(), shape = AppShape.Panel, color = AppTheme.status.card, contentColor = MaterialTheme.colorScheme.onSurface, border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant)) { Column { content() } }
}

// ---- Files and documents ----

@Composable
private fun FileCards(files: List<FileRef>, actions: ChatActions) {
    Column(verticalArrangement = Arrangement.spacedBy(Space.s2)) {
        files.forEach { file ->
            if (file.kind == "image") Column(verticalArrangement = Arrangement.spacedBy(Space.half)) {
                ChatImage(file, Modifier.fillMaxWidth().heightIn(min = 96.dp, max = 420.dp).clip(AppShape.Control).clickable(onClickLabel = file.name, role = Role.Button) { actions.openFile(file) }, crop = false)
                Text(file.name + " · " + fileSize(file.sizeBytes), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
            } else CardRow(fileIcon(file.kind), file.name, stringResource(fileKind(file.kind)) + " · " + fileSize(file.sizeBytes), "file-card") { actions.openFile(file) }
        }
    }
}

@Composable
private fun DocumentCard(document: DocumentRef, actions: ChatActions) =
    CardRow(if (document.kind == "code") AppIcons.Code else AppIcons.File, document.title, stringResource(documentKind(document.kind)) + " · " + stringResource(R.string.ichat_version, document.version), "document-card") { actions.openDocument(document) }

/** Something that opens: a drawing, its name, what it is. */
@Composable
internal fun CardRow(icon: ImageVector, title: String, line: String, tag: String, onClick: () -> Unit) {
    CardFrame(Modifier.testTag(tag)) {
        Row(Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onClick).heightIn(min = Size.RowMin).padding(horizontal = Space.s4, vertical = Space.s2),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
            Icon(icon, null, Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
            Column(Modifier.weight(1f)) {
                Text(title, style = MaterialTheme.typography.titleSmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(line, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            Icon(AppIcons.Chevron, null, Modifier.size(Size.IconSmall), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@Composable
internal fun FileChip(file: FileRef, onClick: () -> Unit) {
    Surface(onClick, shape = AppShape.Control, color = MaterialTheme.colorScheme.surface, border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant)) {
        Row(Modifier.heightIn(min = Size.TouchMin).padding(horizontal = Space.s3), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
            Icon(fileIcon(file.kind), null, Modifier.size(Size.IconSmall), tint = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(file.name, Modifier.widthIn(max = 200.dp), style = MaterialTheme.typography.bodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(fileSize(file.sizeBytes), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

// ---- Cards that wait for a tap ----

/** Something the chat wants to do with the user's authority: what, the exact text, one button and Decline. The server decides what a tap means. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ActionCard(action: ChatAction, context: RowContext, actions: ChatActions) {
    val haptics = rememberHaptics()
    val change = action.change
    val danger = change?.risk == "danger"
    val waiting = action.state == "pending"
    val deciding = context.deciding[action.id]
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    var typed by rememberSaveable(action.id) { mutableStateOf("") }
    CardFrame(Modifier.testTag("action-card")) {
        Column(Modifier.padding(Space.s4), verticalArrangement = Arrangement.spacedBy(Space.s3)) {
            Column(verticalArrangement = Arrangement.spacedBy(Space.s1)) {
                if (waiting) Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    StatusDot(if (danger) DotState.Failed else DotState.Attention)
                    Text(stringResource(if (danger) R.string.ichat_card_danger else R.string.ichat_card_waits), style = MaterialTheme.typography.labelLarge, color = if (danger) MaterialTheme.colorScheme.error else AppTheme.status.attention)
                }
                Text(change?.title?.takeIf { it.isNotBlank() } ?: action.title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium)
            }
            if (change != null) FactList {
                change.target?.let { Fact(it.label) { FactValue(it.name) } }
                change.changes.forEach { field -> Fact(field.label) { FactValue(stringResource(R.string.ichat_card_change, field.before.ifBlank { stringResource(R.string.ichat_card_none) }, field.after.ifBlank { stringResource(R.string.ichat_card_none) })) } }
                if (change.consequences.isNotEmpty()) Fact(stringResource(R.string.ichat_card_happens)) { change.consequences.forEach { FactValue(it) } }
            } else {
                if (action.detail.isNotEmpty()) FactList { action.detail.forEach { row -> Fact(row.label) { FactValue(row.value) } } }
                if (action.text.isNotBlank()) ExactText(action.text)
            }
            cardLine(action)?.let { line ->
                Column(verticalArrangement = Arrangement.spacedBy(Space.half)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                        if (action.state == "running") CircularProgressIndicator(Modifier.size(Size.IconInline), strokeWidth = 2.dp)
                        Text(line, Modifier.testTag("card-line"), style = MaterialTheme.typography.labelLarge, color = if (action.state == "failed") MaterialTheme.colorScheme.error else muted)
                    }
                    action.result?.takeIf { it.isNotBlank() }?.let { Text(it, style = MaterialTheme.typography.bodyMedium) }
                }
            }
            if (waiting) {
                val word = change?.confirmText?.takeIf { danger && it.isNotBlank() }
                // The keyboard leaves room for the field only: once the name is right, the button it unlocks comes into view.
                val decision = remember { BringIntoViewRequester() }
                val right = word != null && typed.trim() == word
                val keyboard = if (right) WindowInsets.ime.getBottom(LocalDensity.current) else 0
                LaunchedEffect(right, keyboard) { if (right) decision.bringIntoView() }
                if (word != null) AppField(typed, { typed = it }, stringResource(R.string.ichat_card_type, word), Modifier.testTag("card-confirm-text"), enabled = deciding == null, singleLine = true, textStyle = MaterialTheme.typography.bodyLarge.monospace)
                FlowRow(Modifier.bringIntoViewRequester(decision), horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s1), itemVerticalAlignment = Alignment.CenterVertically) {
                    PrimaryButton({ haptics.confirm(); actions.decide(action.id, true, typed.trim().takeIf { word != null }) }, Modifier.testTag("card-approve"), enabled = deciding == null && (word == null || right), danger = danger) {
                        if (deciding == true) CircularProgressIndicator(Modifier.padding(end = Space.s2).size(Size.IconInline), strokeWidth = 2.dp)
                        Text(change?.confirmLabel?.takeIf { it.isNotBlank() } ?: action.confirm)
                    }
                    QuietButton({ haptics.reject(); actions.decide(action.id, false, null) }, Modifier.testTag("card-decline"), enabled = deciding == null, muted = true) { Text(stringResource(R.string.ichat_card_decline)) }
                }
            }
            context.undecided[action.id]?.let { Text(stringResource(R.string.ichat_card_undecided, errorText(it)), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error) }
        }
    }
}

/** The text that is sent or saved, whole: folded when it is long, never cut without saying so. */
@Composable
private fun ExactText(text: String) {
    val short = remember(text) { folded(text, 400) }
    var all by rememberSaveable { mutableStateOf(false) }
    Surface(Modifier.fillMaxWidth(), shape = AppShape.Control, color = MaterialTheme.colorScheme.surfaceContainer) {
        Column(Modifier.padding(horizontal = Space.s3, vertical = Space.s2)) {
            SelectionContainer { Text(if (short != null && !all) short else text, style = MaterialTheme.typography.bodyMedium) }
            if (short != null) QuietButton({ all = !all }, flush = true) { Text(stringResource(if (all) R.string.chat_show_less else R.string.ichat_show_all)) }
        }
    }
}

@Composable
private fun cardLine(action: ChatAction): String? = when (action.state) {
    "pending" -> null
    "running" -> stringResource(R.string.ichat_card_running)
    "done" -> stringResource(R.string.ichat_card_done)
    "failed" -> stringResource(R.string.ichat_card_failed)
    else -> stringResource(if (action.state == "declined") R.string.ichat_card_declined else R.string.ichat_card_expired) + " " + stringResource(when (action.kind) {
        "start_agent" -> R.string.ichat_card_nothing_started
        "request_work" -> R.string.ichat_card_nothing_sent
        "schedule_task" -> R.string.ichat_card_nothing_scheduled
        "admin_change" -> R.string.ichat_card_nothing_changed
        else -> R.string.ichat_card_nothing_saved
    })
}

// ---- What an agent wrote ----

/** Neither the user nor the model: set apart by a hairline, quiet. */
@Composable
private fun AgentWords(row: ChatRow.FromAgent, context: RowContext, actions: ChatActions) {
    val from = row.message.from
    var all by rememberSaveable { mutableStateOf(false) }
    val failed = from?.kind == "result" && (from.status == "failed" || from.status == "blocked")
    Column {
        CardFrame {
            Column(Modifier.padding(horizontal = Space.s4, vertical = Space.s3), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                    if (from != null) EngineLogo(Engine.of(from.engine))
                    Text(from?.name?.takeIf { it.isNotBlank() } ?: stringResource(R.string.ichat_an_agent), Modifier.weight(1f, fill = false), style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(stringResource(agentVerb(from?.kind, from?.status)), style = MaterialTheme.typography.bodyMedium, color = if (failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant)
                }
                SelectionContainer { Column(verticalArrangement = Arrangement.spacedBy(10.dp)) { (if (all) row.blocks else row.folded ?: row.blocks).forEachIndexed { index, block -> MarkdownBlock(block, defaultMarkdownColors(), first = index == 0) } } }
                if (row.folded != null) QuietButton({ all = !all }, flush = true) { Text(stringResource(if (all) R.string.chat_show_less else R.string.ichat_show_all)) }
            }
        }
        Branches(row.message, context, actions)
    }
}
private fun agentVerb(kind: String?, status: String?): Int = when {
    kind == "reply" -> R.string.ichat_agent_answered
    kind == "progress" -> R.string.ichat_agent_progress
    kind == "result" && status == "succeeded" -> R.string.ichat_agent_finished
    kind == "result" && (status == "failed" || status == "blocked") -> R.string.ichat_agent_failed
    kind == "result" -> R.string.ichat_agent_ended
    else -> R.string.ichat_agent_wrote
}

// ---- Under an answer ----

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AnswerFoot(row: ChatRow.Foot, context: RowContext, actions: ChatActions) {
    val message = row.message
    var allSources by rememberSaveable { mutableStateOf(false) }
    Column {
        if (row.files > 1) QuietButton({ actions.downloadAll(message) }, flush = true) { Icon(AppIcons.Download, null, Modifier.padding(end = Space.s2).size(Size.IconSmall)); Text(stringResource(R.string.ichat_download_all)) }
        if (row.sources.isNotEmpty()) {
            Text(stringResource(R.string.ichat_sources), Modifier.padding(top = Space.s2).semantics { heading() }, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            SourceList(if (allSources) row.sources else row.sources.take(SOURCES_SHOWN))
            if (row.sources.size > SOURCES_SHOWN) QuietButton({ allSources = !allSources }, flush = true) { Text(if (allSources) stringResource(R.string.ichat_sources_fewer) else stringResource(R.string.ichat_sources_all, row.sources.size)) }
        }
        endingText(message)?.let { ending ->
            FlowRow(Modifier.padding(top = Space.s1), horizontalArrangement = Arrangement.spacedBy(Space.s3), itemVerticalAlignment = Alignment.CenterVertically) {
                Text(ending, Modifier.testTag("answer-ending"), style = MaterialTheme.typography.bodyMedium, color = if (message.status == "failed") MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant)
                if (row.last) SecondaryButton({ actions.retry(message) }, enabled = !context.locked) { Text(stringResource(R.string.ichat_try_again)) }
            }
        }
        // The drawings line up with the words; only the touch areas reach further out.
        Row(Modifier.offset(x = -ACTION_INSET), verticalAlignment = Alignment.CenterVertically) {
            Branches(message, context, actions)
            if (message.text.isNotBlank()) CopyButton(message.text)
            if (message.text.isNotBlank() && message.status == "complete" && context.canRead) {
                val reading = context.reading == message.id
                SmallAction(if (reading) AppIcons.StopFilled else AppIcons.ReadAloud, stringResource(if (reading) R.string.ichat_read_stop else R.string.ichat_read), tag = "message-read") { actions.readAloud(message) }
            }
            SmallAction(AppIcons.Retry, stringResource(R.string.ichat_retry), enabled = !context.locked, tag = "message-retry") { actions.retryWith(message) }
            SmallAction(AppIcons.More, stringResource(R.string.ichat_details), tag = "message-details") { actions.details(message) }
        }
    }
}
private const val SOURCES_SHOWN = 3
/** Between the edge of a small action and its drawing. */
private val ACTION_INSET = (Size.TouchMin - Size.IconSmall) / 2

/** What happened to an answer that did not finish. */
@Composable
internal fun endingText(message: Message): String? = when (message.status) {
    "stopped" -> stringResource(R.string.ichat_end_stopped)
    "interrupted" -> stringResource(R.string.ichat_end_interrupted)
    "failed" -> when (message.error?.code) {
        "usage_limit" -> stringResource(R.string.ichat_end_usage_limit)
        "auth_rejected" -> stringResource(R.string.ichat_end_auth)
        "model_unavailable" -> stringResource(R.string.ichat_end_model)
        "invalid_input" -> stringResource(R.string.ichat_end_input)
        "timeout" -> stringResource(R.string.ichat_end_timeout)
        "output_limit" -> stringResource(R.string.ichat_end_output)
        "provider_error" -> stringResource(R.string.ichat_end_provider)
        else -> message.error?.message?.takeIf { it.isNotBlank() } ?: stringResource(R.string.ichat_end_failed)
    }
    else -> null
}

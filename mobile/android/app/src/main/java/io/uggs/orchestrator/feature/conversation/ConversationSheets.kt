package io.uggs.orchestrator.feature.conversation

import android.content.ClipData
import android.content.Intent
import android.graphics.BitmapFactory
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.OrchestratorApp
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.time.parseInstant
import io.uggs.orchestrator.domain.MemberPresence
import io.uggs.orchestrator.feature.conversation.markdown.COPIED_MS
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppSheet
import io.uggs.orchestrator.ui.components.Disclosure
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.Fact
import io.uggs.orchestrator.ui.components.FactList
import io.uggs.orchestrator.ui.components.FactValue
import io.uggs.orchestrator.ui.components.Presence
import io.uggs.orchestrator.ui.components.PresenceAvatar
import io.uggs.orchestrator.ui.components.SecondaryButton
import io.uggs.orchestrator.ui.components.SheetTitle
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.monospace
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** What the agent is, as the console lists it. The session id is for a bug report, so it waits behind "Technical details". */
@Composable
internal fun AgentInfoSheet(ui: ConversationUi, title: String, nav: AppNavigator, onDismiss: () -> Unit) {
    val header = ui.header
    val agent = header.agent
    AppSheet(onDismiss, Modifier.testTag("agent-info")) {
        Column(Modifier.verticalScroll(rememberScrollState())) {
            SheetTitle(title, onDismiss, subtitle = stringResource(R.string.chat_agent_info))
            Column(Modifier.padding(horizontal = Space.s6).padding(top = Space.s4), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                FactList {
                    headStates(ui).takeIf { it.isNotEmpty() }?.let { states -> Fact(stringResource(R.string.chat_info_state)) { FactValue(states.joinToString(" · ") { it.text }) } }
                    agent?.engine?.let { Fact(stringResource(R.string.chat_info_engine)) { FactValue(Engine.of(it).label) } }
                    (agent?.host?.takeIf { it.isNotBlank() } ?: agent?.fqdn ?: header.host)?.let { host ->
                        Fact(stringResource(R.string.chat_info_host)) {
                            val user = agent?.username?.takeIf { it.isNotBlank() }
                            FactValue(if (user == null) host else stringResource(R.string.chat_info_user_on_host, user, host))
                        }
                    }
                    header.task?.let { Fact(stringResource(R.string.chat_info_task)) { FactValue(it) } }
                    agent?.cwd?.takeIf { it.isNotBlank() }?.let { Fact(stringResource(R.string.chat_info_folder)) { Text(it, style = MaterialTheme.typography.bodySmall.monospace) } }
                    parseInstant(agent?.lastEventAt)?.let { at ->
                        Fact(stringResource(R.string.chat_info_last)) { FactValue(momentText(at)) }
                    }
                }
                (agent?.upstreamSessionId?.takeIf { it.isNotBlank() } ?: agent?.id)?.let { TechnicalDetails(it) }
                agent?.hostId?.let { hostId ->
                    SecondaryButton({ onDismiss(); nav.openHost(hostId.toString()) }, Modifier.testTag("open-host")) { Text(stringResource(R.string.chat_open_host)) }
                }
            }
            Spacer(Modifier.height(Space.s2))
        }
    }
}

@Composable
private fun TechnicalDetails(sessionId: String) {
    var open by rememberSaveable { mutableStateOf(false) }
    var copied by remember { mutableStateOf(false) }
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    LaunchedEffect(copied) { if (copied) { delay(COPIED_MS); copied = false } }
    Column {
        Disclosure(stringResource(R.string.chat_info_technical), open, { open = !open }, Modifier.testTag("info-technical"))
        if (open) Column(verticalArrangement = Arrangement.spacedBy(Space.s2)) {
            FactList { Fact(stringResource(R.string.chat_info_session)) { Text(sessionId, style = MaterialTheme.typography.bodySmall.monospace) } }
            SecondaryButton({ scope.launch { clipboard.setClipEntry(ClipEntry(ClipData.newPlainText("session", sessionId))) }; copied = true }, Modifier.testTag("copy-session")) {
                Icon(AppIcons.Copy, null, Modifier.padding(end = Space.s1).size(Size.IconSmall))
                Text(stringResource(if (copied) R.string.chat_copied else R.string.chat_copy_session))
            }
        }
    }
}

/** Who is in the room and what they do now; a tap opens that agent's own chat. */
@Composable
internal fun MembersSheet(header: ConversationHeader, title: String, nav: AppNavigator, onDismiss: () -> Unit, onEnd: () -> Unit) {
    AppSheet(onDismiss, Modifier.testTag("members-sheet")) {
        Column(Modifier.verticalScroll(rememberScrollState())) {
            SheetTitle(stringResource(R.string.chat_members), onDismiss, subtitle = title)
            header.room?.description?.takeIf { it.isNotBlank() }?.let {
                Text(it, Modifier.padding(horizontal = Space.s6).padding(top = Space.s3), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            Spacer(Modifier.height(Space.s3))
            val open = stringResource(R.string.chat_open_chat)
            header.members.forEach { member ->
                val engine = Engine.of(member.engine)
                val row = Modifier.fillMaxWidth().heightIn(min = Size.RowMin)
                Row(
                    (if (member.openable) row.clickable(onClickLabel = open, role = Role.Button) { onDismiss(); member.sessionId?.let(nav::openConversation) } else row)
                        .padding(horizontal = Space.s6, vertical = Space.s2).semantics(mergeDescendants = true) {}.testTag("member-${member.id}"),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(Space.s3),
                ) {
                    PresenceAvatar(engine, presenceOf(member.presence), size = Size.AvatarBar)
                    Column(Modifier.weight(1f)) {
                        Text(member.name ?: stringResource(R.string.chat_member_unnamed), style = MaterialTheme.typography.titleSmall)
                        Text(listOf(engine.label, memberWord(member.presence)).filter { it.isNotBlank() }.joinToString(" · "), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    if (member.openable) Icon(AppIcons.Chevron, null, Modifier.size(Size.IconSmall), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
            if (header.canEndConference) SecondaryButton(onEnd, Modifier.padding(horizontal = Space.s6).padding(top = Space.s4, bottom = Space.s2).testTag("end-conference"), danger = true) {
                Text(stringResource(R.string.chat_end_conference))
            }
        }
    }
}

private fun presenceOf(presence: MemberPresence): Presence = when (presence) {
    MemberPresence.Working -> Presence.Working
    MemberPresence.Listening, MemberPresence.Idle, MemberPresence.Available -> Presence.Ready
    MemberPresence.Offline -> Presence.Offline
}

// ---- Attachments in messages ----

private sealed interface TileState {
    data object Loading : TileState
    data class Image(val name: String, val bitmap: ImageBitmap) : TileState
    data class File(val name: String, val mime: String, val size: Long) : TileState
    data object Failed : TileState
}

/** The attachments of one message: images inline, other files as a tile that opens the file. */
@Composable
internal fun AttachmentTiles(conversation: String, ids: List<String>) {
    Column(verticalArrangement = Arrangement.spacedBy(Space.s2)) { ids.forEach { AttachmentTile(conversation, it) } }
}

@Composable
private fun AttachmentTile(conversation: String, id: String) {
    val context = LocalContext.current
    val session = OrchestratorApp.from(context).graph.session.value ?: return
    val scope = rememberCoroutineScope()
    val unknown = stringResource(R.string.chat_attachment_unknown)
    val state by produceState<TileState>(TileState.Loading, conversation, id) {
        val info = (session.attachments.info(conversation, id) as? ApiResult.Ok)?.value
        if (info == null) { value = TileState.Failed; return@produceState }
        val name = info.name?.takeIf { it.isNotBlank() } ?: unknown
        val mime = info.mimeType.orEmpty()
        value = if (mime.startsWith("image/") && info.sizeBytes in 1..IMAGE_LIMIT) {
            val file = (session.attachments.download(conversation, id) as? ApiResult.Ok)?.value
            val bitmap = file?.let { withContext(Dispatchers.IO) { decodeScaled(it) } }
            if (bitmap != null) TileState.Image(name, bitmap) else TileState.File(name, mime, info.sizeBytes)
        } else TileState.File(name, mime, info.sizeBytes)
    }
    // Opening downloads first: the tile shows that it is working and says so when the download or the hand-off fails (INT-5, INT-7).
    var opening by remember(conversation, id) { mutableStateOf(false) }
    var openFailed by remember(conversation, id) { mutableStateOf(false) }
    fun open(name: String, mime: String) {
        if (opening) return
        opening = true; openFailed = false
        scope.launch {
            val file = (session.attachments.download(conversation, id) as? ApiResult.Ok)?.value
            val handed = file != null && runCatching {
                val uri = FileProvider.getUriForFile(context, context.packageName + ".files", file)
                context.startActivity(Intent.createChooser(Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime.ifBlank { "application/octet-stream" })
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), name).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }.isSuccess
            opening = false; openFailed = !handed
        }
    }
    Column(verticalArrangement = Arrangement.spacedBy(Space.s1)) {
    when (val s = state) {
        TileState.Loading -> Surface(Modifier.size(width = 200.dp, height = 56.dp), shape = AppShape.Control, color = MaterialTheme.colorScheme.surfaceContainer) {}
        is TileState.Image -> Image(
            s.bitmap, s.name,
            Modifier.widthIn(max = 320.dp).heightIn(max = 320.dp).clip(AppShape.Control)
                .clickable(onClickLabel = stringResource(R.string.chat_attachment_open, s.name), role = Role.Image) { open(s.name, "image/*") },
            contentScale = ContentScale.Fit,
        )
        is TileState.File -> Surface(
            Modifier.widthIn(max = 320.dp).heightIn(min = Size.TouchMin)
                .clickable(onClickLabel = stringResource(R.string.chat_attachment_open, s.name), role = Role.Button) { open(s.name, s.mime) },
            shape = AppShape.Control, color = AppTheme.status.card, contentColor = MaterialTheme.colorScheme.onSurface,
            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        ) {
            Row(Modifier.padding(Space.s3).semantics(mergeDescendants = true) {}, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
                Icon(AppIcons.File, null)
                Column {
                    Text(s.name, style = MaterialTheme.typography.bodyMedium, maxLines = 2)
                    if (s.size > 0) Text(android.text.format.Formatter.formatShortFileSize(context, s.size), style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }
        TileState.Failed -> {
            val text = stringResource(R.string.chat_attachment_failed)
            Text(text, Modifier.semantics { contentDescription = text }, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
    if (opening) LinearProgressIndicator(Modifier.widthIn(max = 320.dp).fillMaxWidth().testTag("attachment-opening"))
    if (openFailed) Text(stringResource(R.string.chat_attachment_failed), Modifier.semantics { liveRegion = LiveRegionMode.Polite }.testTag("attachment-open-failed"),
        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
    }
}

private const val IMAGE_LIMIT = 15L * 1024 * 1024

/** Decodes an image no larger than about 1024 px on its long side. */
private fun decodeScaled(file: File): ImageBitmap? = runCatching {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(file.absolutePath, bounds)
    var sample = 1
    while (maxOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= 1024) sample *= 2
    BitmapFactory.decodeFile(file.absolutePath, BitmapFactory.Options().apply { inSampleSize = sample })?.asImageBitmap()
}.getOrNull()

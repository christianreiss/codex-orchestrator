package io.uggs.orchestrator.feature.conversation

import android.content.ClipData
import android.content.Intent
import android.graphics.BitmapFactory
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.height
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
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
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.OrchestratorApp
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.domain.MemberPresence
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppSheet
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.PresenceAvatar
import io.uggs.orchestrator.ui.components.Presence
import io.uggs.orchestrator.ui.components.outlinedButtonBorder
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.monospace
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

/** Agent info (§1.4): engine, host, folder, session id (copy), "Open host". */
@Composable
internal fun AgentInfoSheet(header: ConversationHeader, nav: AppNavigator, onDismiss: () -> Unit, onCopied: () -> Unit) {
    val agent = header.agent
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    var copied by remember { mutableStateOf(false) }
    LaunchedEffect(copied) { if (copied) { kotlinx.coroutines.delay(io.uggs.orchestrator.feature.conversation.markdown.COPIED_MS); copied = false } }
    AppSheet(onDismiss, Modifier.testTag("agent-info")) {
        Column(Modifier.padding(horizontal = Space.s6), verticalArrangement = Arrangement.spacedBy(Space.s4)) {
            Text(stringResource(R.string.chat_agent_info), Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge)
            agent?.engine?.let { InfoField(stringResource(R.string.chat_info_engine), Engine.of(it).label) }
            header.host?.let { InfoField(stringResource(R.string.chat_info_host), agent?.host?.takeIf { h -> h.isNotBlank() } ?: agent?.fqdn ?: it) }
            agent?.cwd?.takeIf { it.isNotBlank() }?.let { InfoField(stringResource(R.string.chat_info_folder), it, mono = true) }
            val sessionId = agent?.upstreamSessionId?.takeIf { it.isNotBlank() } ?: agent?.id
            sessionId?.let { id ->
                InfoField(stringResource(R.string.chat_info_session), id, mono = true)
                OutlinedButton(
                    onClick = {
                        scope.launch { clipboard.setClipEntry(ClipEntry(ClipData.newPlainText("session", id))) }
                        copied = true; onCopied()
                    },
                    modifier = Modifier.heightIn(min = Size.TouchMin).testTag("copy-session"),
                    border = outlinedButtonBorder(),
                ) {
                    Icon(AppIcons.Copy, null, Modifier.padding(end = Space.s1).size(Size.IconSmall))
                    Text(stringResource(if (copied) R.string.chat_copied else R.string.chat_copy_session))
                }
            }
            agent?.hostId?.let { hostId ->
                TextButton({ onDismiss(); nav.openHost(hostId.toString()) }, Modifier.heightIn(min = Size.TouchMin).testTag("open-host")) {
                    Text(stringResource(R.string.chat_open_host))
                }
            }
        }
        Spacer(Modifier.height(Space.s2))
    }
}

@Composable
private fun InfoField(label: String, value: String, mono: Boolean = false) {
    Column(Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}) {
        Text(label, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(value, style = if (mono) MaterialTheme.typography.bodyMedium.monospace else MaterialTheme.typography.bodyLarge)
    }
}

/** The members sheet (§1.4): presence word per member, "Open chat" (the whole row), End conference. */
@Composable
internal fun MembersSheet(header: ConversationHeader, nav: AppNavigator, onDismiss: () -> Unit, onEnd: () -> Unit) {
    AppSheet(onDismiss, Modifier.testTag("members-sheet")) {
        Text(stringResource(R.string.chat_members), Modifier.padding(horizontal = Space.s6, vertical = Space.s2).semantics { heading() },
            style = MaterialTheme.typography.titleLarge)
        val open = stringResource(R.string.chat_open_chat)
        header.members.forEach { member ->
            val name = member.name ?: stringResource(R.string.chat_member_unnamed)
            val word = memberWord(member.presence)
            val row = Modifier.fillMaxWidth().heightIn(min = Size.RowMin)
            Row(
                (if (member.openable) row.clickable(onClickLabel = open, role = Role.Button) { onDismiss(); member.sessionId?.let(nav::openConversation) } else row)
                    .padding(horizontal = Space.s6, vertical = Space.s2).semantics(mergeDescendants = true) {}.testTag("member-${member.id}"),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(Space.s3),
            ) {
                PresenceAvatar(Engine.of(member.engine), presenceOf(member.presence))
                Column(Modifier.weight(1f)) {
                    Text(name, style = MaterialTheme.typography.bodyLarge)
                    Text(word, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                if (member.openable) Icon(AppIcons.Chevron, null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        if (header.canEndConference) TextButton(onEnd, Modifier.padding(horizontal = Space.s4).heightIn(min = Size.TouchMin).testTag("end-conference")) {
            Text(stringResource(R.string.chat_end_conference), color = MaterialTheme.colorScheme.error)
        }
        Spacer(Modifier.height(Space.s2))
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
        TileState.Loading -> Surface(Modifier.size(width = 200.dp, height = 56.dp), shape = AppShape.Card, color = MaterialTheme.colorScheme.surfaceContainerHigh) {}
        is TileState.Image -> Image(
            s.bitmap, s.name,
            Modifier.widthIn(max = 320.dp).heightIn(max = 320.dp).clip(AppShape.Card)
                .clickable(onClickLabel = stringResource(R.string.chat_attachment_open, s.name), role = Role.Image) { open(s.name, "image/*") },
            contentScale = ContentScale.Fit,
        )
        is TileState.File -> Surface(
            Modifier.widthIn(max = 320.dp).heightIn(min = Size.TouchMin)
                .clickable(onClickLabel = stringResource(R.string.chat_attachment_open, s.name), role = Role.Button) { open(s.name, s.mime) },
            shape = AppShape.Card, color = MaterialTheme.colorScheme.surfaceContainerHigh, contentColor = MaterialTheme.colorScheme.onSurface,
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

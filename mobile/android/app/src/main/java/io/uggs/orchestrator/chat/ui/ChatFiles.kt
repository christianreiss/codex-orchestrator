package io.uggs.orchestrator.chat.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.chat.data.ChatFileStore
import io.uggs.orchestrator.chat.data.DocumentRef
import io.uggs.orchestrator.chat.data.FileRef
import io.uggs.orchestrator.chat.data.answerFiles
import io.uggs.orchestrator.chat.data.conversation
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppSheet
import io.uggs.orchestrator.ui.components.SheetTitle
import io.uggs.orchestrator.ui.theme.Space

/** Taking things out of the chat: to the share sheet or to Downloads. */
internal interface ChatDownloads {
    /** The conversation as `pdf`, `docx` or `md`. */
    fun export(conversation: String, title: String, format: String)
    /** Every file one answer made, as an archive. */
    fun answer(conversation: String, message: String)
}

@Composable
internal fun rememberChatDownloads(session: SessionGraph, files: ChatFileStore, say: (String) -> Unit): ChatDownloads {
    val out = rememberFileOut(say)
    return remember(session, files, out) {
        object : ChatDownloads {
            override fun export(conversation: String, title: String, format: String) = out.send(Way.Share) { files.conversation(session.chat.api, conversation, title, format) }
            override fun answer(conversation: String, message: String) = out.send(Way.Share) { files.answerFiles(session.chat.api, conversation, message) }
        }
    }
}

/** Documents and files of the conversation. */
@Composable
internal fun ConversationFilesSheet(documents: List<DocumentRef>, files: List<FileRef>, actions: ChatActions, onDismiss: () -> Unit) {
    AppSheet(onDismiss, Modifier.testTag("chat-files-sheet")) {
        SheetTitle(stringResource(R.string.ichat_files), onDismiss, Modifier.padding(bottom = Space.s2))
        LazyColumn(Modifier.fillMaxWidth().weight(1f, fill = false)) {
            if (documents.isNotEmpty()) item("documents") { Heading(stringResource(R.string.ichat_f_documents)) }
            items(documents, key = { "document:" + it.id }) { document ->
                SheetEntry(documentIcon(document.kind), document.title, stringResource(documentKind(document.kind)) + " · " + stringResource(R.string.ichat_version, document.version), "files-document") { onDismiss(); actions.openDocument(document) }
            }
            if (files.isNotEmpty()) item("files") { Heading(stringResource(R.string.ichat_attach_files)) }
            items(files, key = { "file:" + it.id }) { file ->
                SheetEntry(fileIcon(file.kind), file.name, stringResource(fileKind(file.kind)) + " · " + fileSize(file.sizeBytes), "files-file") { onDismiss(); actions.openFile(file) }
            }
        }
    }
}

internal fun documentIcon(kind: String): ImageVector = if (kind == "code") AppIcons.Code else AppIcons.File

/** Something in a sheet that opens: a drawing, its name, what it is. */
@Composable
private fun SheetEntry(icon: ImageVector, title: String, line: String, tag: String, onClick: () -> Unit) {
    Row(Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onClick).heightIn(min = 60.dp).padding(horizontal = Space.s6, vertical = Space.s2).testTag(tag),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s4)) {
        Icon(icon, null, Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyLarge, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(line, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

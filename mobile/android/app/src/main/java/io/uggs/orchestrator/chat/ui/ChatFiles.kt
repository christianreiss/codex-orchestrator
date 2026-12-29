package io.uggs.orchestrator.chat.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.chat.data.ChatFileStore
import io.uggs.orchestrator.chat.data.DocumentRef
import io.uggs.orchestrator.chat.data.FileRef
import io.uggs.orchestrator.navigation.AppNavigator

/** Taking things out of the chat: to the share sheet or to Downloads. */
internal interface ChatDownloads {
    /** The conversation as `pdf`, `docx` or `md`. */
    fun export(conversation: String, title: String, format: String)
    /** Every file one answer made, as an archive. */
    fun answer(conversation: String, message: String)
}

@Composable
internal fun rememberChatDownloads(session: SessionGraph, files: ChatFileStore, say: (String) -> Unit): ChatDownloads = remember {
    object : ChatDownloads {
        override fun export(conversation: String, title: String, format: String) = Unit
        override fun answer(conversation: String, message: String) = Unit
    }
}

/** Documents and files of the conversation. */
@Composable
internal fun ConversationFilesSheet(documents: List<DocumentRef>, files: List<FileRef>, actions: ChatActions, onDismiss: () -> Unit) = Unit

/** One file, as far as the phone or the server can show it. */
@Composable
fun ChatFileEntry(session: SessionGraph, file: FileRef, navigator: AppNavigator) = Unit

/** One document: read it, look at another version, change it, take it along. */
@Composable
fun ChatDocumentEntry(session: SessionGraph, conversation: String, id: String, version: Int?, navigator: AppNavigator) = Unit

package io.uggs.orchestrator.chat.ui

import androidx.compose.runtime.Composable
import androidx.lifecycle.viewmodel.compose.viewModel
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.navigation.AppNavigator

/** A project: its conversations, instructions, files and memory. */
@Composable
fun ChatProjectEntry(session: SessionGraph, id: String, navigator: AppNavigator) {
    val vm: ProjectViewModel = viewModel(key = "chat-project:${session.connection.owner}:$id") { ProjectViewModel(session, id) }
    WhileSeen(vm) { vm.watch() }
    ChatDrawer(session, navigator, ChatPlace(project = id)) { openList -> ChatProjectScreen(vm, navigator, id, openList) }
}

/** What the chat asks by itself, and when. */
@Composable
fun ChatTasksEntry(session: SessionGraph, navigator: AppNavigator) {
    val vm: ChatTasksViewModel = viewModel(key = "chat-tasks:${session.connection.owner}") { ChatTasksViewModel(session) }
    WhileSeen(vm) { vm.watch() }
    ChatDrawer(session, navigator, ChatPlace(tasks = true)) { openList -> ChatTasksScreen(vm, navigator, openList) }
}

/** Instructions, memory, first model and voice. */
@Composable
fun ChatSettingsEntry(session: SessionGraph, navigator: AppNavigator) {
    val vm: ChatSettingsViewModel = viewModel(key = "chat-settings:${session.connection.owner}") { ChatSettingsViewModel(session) }
    WhileSeen(vm) { vm.watch() }
    ChatDrawer(session, navigator, ChatPlace(settings = true)) { openList -> ChatSettingsScreen(vm, { navigator.openChatConversation(it) }, openList) }
}

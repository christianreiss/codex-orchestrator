package io.uggs.orchestrator.chat.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.Surface
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModelStoreOwner
import androidx.lifecycle.viewmodel.compose.LocalViewModelStoreOwner
import androidx.lifecycle.viewmodel.compose.viewModel
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.navigation.NavBadge
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.StatusTone
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

/** The list of conversations as a pane of its own, beside every page of the chat in a wide window. */
@Composable
fun ChatListEntry(session: SessionGraph, navigator: AppNavigator, conversation: String?, project: String?, fresh: Boolean, tasks: Boolean, settings: Boolean) {
    Surface(color = MaterialTheme.colorScheme.surface) {
        ChatListPane(listViewModel(session), ChatPlace(conversation, project, fresh, tasks, settings), navigator, onPicked = {}, Modifier.windowInsetsPadding(WindowInsets.safeDrawing))
    }
}

/** A conversation ([id]) or the page of a new one, optionally in [project]; [message] is one a search led to. */
@Composable
fun ChatEntry(session: SessionGraph, id: String?, project: String?, message: String?, navigator: AppNavigator) {
    val vm: ChatViewModel = viewModel(key = "chat:${session.connection.owner}:${id ?: "new:$project"}") { ChatViewModel(session, id, project) }
    ChatDrawer(session, navigator, ChatPlace(id, fresh = id == null && project == null)) { openList ->
        ChatScreen(session, vm, listViewModel(session), session.chatFileStore, navigator, project, message, openList)
    }
}

/** Puts the list into a drawer where it does not stand beside the page; the content gets the way to open it. */
@Composable
internal fun ChatDrawer(session: SessionGraph, navigator: AppNavigator, place: ChatPlace, content: @Composable (openList: (() -> Unit)?) -> Unit) {
    if (Layout.windowClass.twoPane) return content(null)
    val drawer = rememberDrawerState(DrawerValue.Closed)
    val scope = rememberCoroutineScope()
    val keyboard = LocalFocusManager.current
    BackHandler(drawer.isOpen) { scope.launch { drawer.close() } }
    ModalNavigationDrawer(
        drawerState = drawer,
        drawerContent = {
            ModalDrawerSheet(Modifier.widthIn(max = 340.dp).fillMaxHeight(), drawerShape = RectangleShape, drawerContainerColor = MaterialTheme.colorScheme.surface, drawerTonalElevation = 0.dp) {
                ChatListPane(listViewModel(session), place, navigator, onPicked = { scope.launch { drawer.close() } })
            }
        },
    ) { content { keyboard.clearFocus(); scope.launch { drawer.open() } } }
}

/** Who keeps the list: the activity, so that the search and the place in it outlive the pages. Set by the shell. */
val LocalChatListOwner = staticCompositionLocalOf<ViewModelStoreOwner?> { null }

@Composable
internal fun listViewModel(session: SessionGraph): ChatListViewModel {
    val owner = LocalChatListOwner.current ?: checkNotNull(LocalViewModelStoreOwner.current)
    return viewModel(owner, key = "chat-list:" + session.connection.owner) { ChatListViewModel(session) }
}

/** The badge of the chat: how many conversations hold something the user has not seen. */
fun chatBadge(session: SessionGraph): Flow<NavBadge> = session.chat.unread.map { if (it == 0) NavBadge.None else NavBadge.Count(it, StatusTone.Attention) }


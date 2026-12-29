package io.uggs.orchestrator.chat.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.chat.data.Message
import io.uggs.orchestrator.navigation.AppNavigator

/** Speaking as the page sees it: what the field offers, what is being read out, and the talk view above everything. */
internal interface ChatVoiceUi {
    val dictate: (() -> Unit)?
    val talk: (() -> Unit)?
    /** The answer that is being read out. */
    val reading: String?
    fun readAloud(message: Message)
    @Composable fun Overlay()
}

@Composable
internal fun rememberChatVoice(session: SessionGraph, ui: ChatUi, vm: ChatViewModel, navigator: AppNavigator, project: String?, say: (String) -> Unit): ChatVoiceUi = remember {
    object : ChatVoiceUi {
        override val dictate: (() -> Unit)? = null
        override val talk: (() -> Unit)? = null
        override val reading: String? = null
        override fun readAloud(message: Message) = Unit
        @Composable override fun Overlay() = Unit
    }
}

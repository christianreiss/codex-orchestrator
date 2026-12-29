package io.uggs.orchestrator.app

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import io.uggs.orchestrator.chat.SharedToChat
import io.uggs.orchestrator.navigation.AppRoot
import io.uggs.orchestrator.navigation.DeepLink
import io.uggs.orchestrator.navigation.DeepLinks

/**
 * The single activity. Edge to edge, the splash screen, and `orchestrator://` links from the launching
 * intent or a new one (notifications, AN5): the link waits in [link] until the shell can open it.
 * The manifest keeps the 0.x component name `.MainActivity` as an alias, so launcher shortcuts survive.
 */
class MainActivity : ComponentActivity() {
    private var link by mutableStateOf<DeepLink?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        installSplashScreen()
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val graph = OrchestratorApp.from(this).graph
        if (savedInstanceState == null) { link = DeepLinks.parse(intent?.dataString); SharedToChat.of(intent)?.let { graph.shared.value = it } }
        setContent { AppRoot(graph, link) { link = null } }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        DeepLinks.parse(intent.dataString)?.let { link = it }
        SharedToChat.of(intent)?.let { OrchestratorApp.from(this).graph.shared.value = it }
    }
}

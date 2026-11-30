package io.uggs.orchestrator.push

import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import io.uggs.orchestrator.app.OrchestratorApp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * The FCM entry point (manifest `<service>`). AN0b placeholder: it keeps the token registered; message
 * handling (PushHandler → NotificationPresenter, PLAN §2.6) is AN5's.
 */
class FirebaseService : FirebaseMessagingService() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    override fun onNewToken(token: String) {
        val session = OrchestratorApp.from(this).graph.session.value ?: return
        scope.launch { PushRegistration.registerToken(session, token) }
    }

    override fun onMessageReceived(message: RemoteMessage) = PushHandler.handle(applicationContext, message.data)

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }
}

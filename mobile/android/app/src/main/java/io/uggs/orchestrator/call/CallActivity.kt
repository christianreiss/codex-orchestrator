package io.uggs.orchestrator.call

import android.Manifest
import android.annotation.SuppressLint
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import io.uggs.orchestrator.app.MainActivity
import io.uggs.orchestrator.app.OrchestratorApp
import io.uggs.orchestrator.navigation.DeepLinks
import io.uggs.orchestrator.ui.theme.OrchestratorTheme
import kotlinx.coroutines.delay

/**
 * The page of a call. An activity of its own, because it has to stand over the locked screen at once, long
 * before the rest of the app knows who is signed in. Answering needs an unlocked device: what is said here
 * counts like an answer in the chat.
 */
class CallActivity : ComponentActivity() {
    private val calls get() = OrchestratorApp.from(this).graph.calls
    private var locked by mutableStateOf(true)
    /** The microphone was refused, and Android does not ask again. */
    private var microphoneRefused by mutableStateOf(false)
    private var near: PowerManager.WakeLock? = null

    // The rule is about FragmentActivity, which this is not; the old Fragment comes with Firebase.
    @SuppressLint("InvalidFragmentVersionForActivityResult")
    private val microphone = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        microphoneRefused = !granted
        if (granted) calls.answer()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= 27) { setShowWhenLocked(true); setTurnScreenOn(true) }
        else @Suppress("DEPRECATION") window.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        enableEdgeToEdge()
        val graph = OrchestratorApp.from(this).graph
        setContent {
            val state by calls.state.collectAsStateWithLifecycle()
            val appearance by graph.preferences.appearance.collectAsStateWithLifecycle()
            // Nothing rings any more, or it ended in a way that needs no word.
            LaunchedEffect(state?.phase) {
                val now = state
                if (now == null) finish()
                else if (now.phase == CallPhase.Ended && now.end?.quiet == true) { delay(QUIET_END_MS); leave() }
            }
            OrchestratorTheme(appearance) {
                state?.let {
                    CallScreen(it, locked, microphoneRefused, CallActions(
                        answer = ::answer, decline = calls::decline, hangUp = calls::hangUp, mute = calls::mute, speaker = calls::speaker,
                        openChat = { openChat(it.call) }, close = ::leave, allowMicrophone = ::openAppSettings,
                    ))
                }
            }
        }
        if (savedInstanceState == null) handle(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handle(intent)
    }

    private fun handle(intent: Intent) { if (intent.action == ACTION_ANSWER) answer() }

    override fun onResume() {
        super.onResume()
        locked = getSystemService(KeyguardManager::class.java).isKeyguardLocked
        val power = getSystemService(PowerManager::class.java)
        // At the ear the screen goes dark, so that no cheek hangs up.
        if (power.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK))
            near = power.newWakeLock(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK, "iris:call").also { it.setReferenceCounted(false); it.acquire(MAX_CALL_MS) }
    }

    override fun onPause() {
        near?.let { if (it.isHeld) it.release() }
        near = null
        super.onPause()
    }

    private fun answer() {
        val keyguard = getSystemService(KeyguardManager::class.java)
        if (!keyguard.isKeyguardLocked) return answerUnlocked()
        keyguard.requestDismissKeyguard(this, object : KeyguardManager.KeyguardDismissCallback() {
            override fun onDismissSucceeded() { locked = false; answerUnlocked() }
        })
    }

    private fun answerUnlocked() {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) calls.answer()
        else microphone.launch(Manifest.permission.RECORD_AUDIO)
    }

    private fun openChat(call: AgentCall) {
        startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(DeepLinks.chat(call.conversation)), this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP))
        leave()
    }

    private fun openAppSettings() = startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)))

    private fun leave() {
        calls.dismiss()
        finish()
    }

    companion object {
        const val ACTION_SHOW = "io.uggs.orchestrator.call.SHOW"
        const val ACTION_ANSWER = "io.uggs.orchestrator.call.ANSWER"
        private const val QUIET_END_MS = 1_500L
        private const val MAX_CALL_MS = 31 * 60_000L

        fun intent(context: Context, action: String): Intent = Intent(context, CallActivity::class.java).setAction(action).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_USER_ACTION)
    }
}

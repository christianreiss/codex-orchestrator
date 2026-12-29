package io.uggs.orchestrator.chat.voice

import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import androidx.core.content.ContextCompat
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.call.PlainRoute
import io.uggs.orchestrator.call.RouteEvents
import io.uggs.orchestrator.chat.data.CreateRequest
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.errorOrNull
import io.uggs.orchestrator.data.RefreshReason
import kotlinx.coroutines.launch
import okhttp3.WebSocketListener

/** [VoiceChat] over the chat of one pairing. */
class SessionVoice(private val session: SessionGraph) : VoiceChat {
    override suspend fun create(request: CreateRequest): AppError? {
        val error = session.chat.api.create(request).errorOrNull()
        if (error == null) session.scope.launch { session.chat.refreshList(RefreshReason.Action) }
        return error
    }
    override fun open(listener: WebSocketListener) = session.chat.api.voice(listener)
    override fun answering(conversation: String) { session.scope.launch { session.chat.load(conversation) } }
}

/** [VoicePlatform] of the running app: the audio focus, for a talk also the voice path with its loudspeaker or headset and the service that keeps the microphone. */
class AndroidVoicePlatform(private val context: Context, private val voice: () -> VoiceController) : VoicePlatform {
    private val audio = context.getSystemService(AudioManager::class.java)
    private val manager = context.getSystemService(NotificationManager::class.java)
    private val events = RouteEvents(answer = { false }, hangUp = { voice().stop() }, hold = { voice().hold(it) }, routed = {})
    private var route: PlainRoute? = null
    private var output: TalkOutput? = null

    /** The headphones were pulled out: an answer must not go on in the middle of the room. */
    private val unplugged = object : BroadcastReceiver() { override fun onReceive(context: Context, intent: Intent) { voice().stop() } }
    private var listening = false
    private val away = object : DefaultLifecycleObserver { override fun onStop(owner: LifecycleOwner) = voice().background(TalkService.running) }

    override fun start(state: VoiceState) {
        end()
        val talks = state.mode == VoiceMode.Talk
        // Somebody is on the phone: the focus is refused, and nothing would say when it is free again.
        val inCall = audio.mode == AudioManager.MODE_IN_CALL
        route = PlainRoute(context, events, talks).also { it.talk() }
        if (inCall) voice().hold(true)
        if (talks) {
            output = TalkOutput(audio).also { it.start() }
            // Refused, the talk works while the app is in front and ends when it no longer is.
            runCatching { TalkService.start(context) }
        }
        if (state.mode == VoiceMode.Read) {
            ContextCompat.registerReceiver(context, unplugged, IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY), ContextCompat.RECEIVER_NOT_EXPORTED)
            listening = true
        }
        ProcessLifecycleOwner.get().lifecycle.addObserver(away)
    }

    override fun update(state: VoiceState) { if (TalkService.running) manager.notify(TalkService.NOTIFICATION, TalkService.notification(context, state)) }
    override fun takeBack() { route?.takeBack() }

    override fun end() {
        val route = route ?: return
        this.route = null
        ProcessLifecycleOwner.get().lifecycle.removeObserver(away)
        if (listening) { context.unregisterReceiver(unplugged); listening = false }
        output?.let { it.stop(); TalkService.stop(context); manager.cancel(TalkService.NOTIFICATION) }
        output = null
        route.end(null)
    }
}

/** A talk sounds from a headset if there is one, otherwise from the loudspeaker, never from the earpiece: nobody holds the device to the ear and reads along. One that is put on or taken off meanwhile counts at once. */
private class TalkOutput(private val audio: AudioManager) : AudioDeviceCallback() {
    /** Says at once what is there, through [onAudioDevicesAdded]. */
    fun start() = audio.registerAudioDeviceCallback(this, null)
    fun stop() {
        audio.unregisterAudioDeviceCallback(this)
        if (Build.VERSION.SDK_INT < 31) @Suppress("DEPRECATION") { if (audio.isBluetoothScoOn) { audio.isBluetoothScoOn = false; audio.stopBluetoothSco() } }
    }
    override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) = choose()
    override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) = choose()

    private fun choose() {
        if (Build.VERSION.SDK_INT >= 31) {
            val offered = audio.availableCommunicationDevices
            val best = (HEADSETS + AudioDeviceInfo.TYPE_BUILTIN_SPEAKER).firstNotNullOfOrNull { type -> offered.firstOrNull { it.type == type } } ?: return
            if (audio.communicationDevice?.id != best.id) audio.setCommunicationDevice(best)
        } else @Suppress("DEPRECATION") {
            val there = audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).map { it.type }
            val bluetooth = AudioDeviceInfo.TYPE_BLUETOOTH_SCO in there && audio.isBluetoothScoAvailableOffCall
            audio.isSpeakerphoneOn = there.none { it in HEADSETS }
            if (bluetooth && !audio.isBluetoothScoOn) { audio.startBluetoothSco(); audio.isBluetoothScoOn = true }
        }
    }

    private companion object {
        /** Those that can carry a talk, the one that was most likely just put on first. */
        val HEADSETS = listOf(
            AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioDeviceInfo.TYPE_BLE_HEADSET, AudioDeviceInfo.TYPE_HEARING_AID,
            AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
        )
    }
}

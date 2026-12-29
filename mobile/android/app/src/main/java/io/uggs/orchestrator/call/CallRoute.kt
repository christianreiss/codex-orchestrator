package io.uggs.orchestrator.call

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.telecom.DisconnectCause
import androidx.core.telecom.CallAttributesCompat
import androidx.core.telecom.CallControlResult
import androidx.core.telecom.CallControlScope
import androidx.core.telecom.CallEndpointCompat
import androidx.core.telecom.CallsManager
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/** Where the sound of a call goes, and what headsets, cars and ordinary calls have to say about it. */
interface CallRoute {
    fun ring()
    fun talk()
    fun speaker(on: Boolean)
    /** After an ordinary call: this one is the active one again. */
    fun takeBack()
    fun end(cause: CallEnd?)
}

/** What a route reports back. */
class RouteEvents(
    /** A headset or a car wants to answer. False when that is not possible now, for example on a locked device. */
    val answer: () -> Boolean,
    val hangUp: () -> Unit,
    val hold: (Boolean) -> Unit,
    val routed: (speaker: Boolean) -> Unit,
)

/**
 * The call as the system knows it (Telecom): a headset or a car can answer and hang up, and an ordinary call
 * that comes in between holds this one. A device without Telecom, such as some tablets, gets [PlainRoute].
 */
class TelecomRoute(private val context: Context, private val scope: CoroutineScope, private val name: String, private val events: RouteEvents) : CallRoute {
    private val plain = PlainRoute(context, events)
    private var job: Job? = null
    private var control = CompletableDeferred<CallControlScope?>()

    override fun ring() {
        job = scope.launch {
            try {
                val calls = CallsManager(context)
                calls.registerAppWithTelecom(CallsManager.CAPABILITY_BASELINE)
                calls.addCall(
                    CallAttributesCompat(name, Uri.fromParts("sip", "agent", null), CallAttributesCompat.DIRECTION_INCOMING, CallAttributesCompat.CALL_TYPE_AUDIO_CALL, CallAttributesCompat.SUPPORTS_SET_INACTIVE),
                    // Returning means answered. Refused, the system drops its side and the page rings on.
                    onAnswer = { check(events.answer()) { "The page has to answer" } },
                    onDisconnect = { events.hangUp() },
                    onSetActive = { events.hold(false) },
                    onSetInactive = { events.hold(true) },
                ) {
                    control.complete(this)
                    launch { currentCallEndpoint.collect { events.routed(it.type == CallEndpointCompat.TYPE_SPEAKER) } }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // No Telecom here, or it refused: the call works without it.
            }
            control.complete(null)
        }
    }

    override fun talk() {
        scope.launch { if (control.await()?.answer(CallAttributesCompat.CALL_TYPE_AUDIO_CALL) !is CallControlResult.Success) plain.talk() }
    }

    override fun takeBack() {
        scope.launch { if (control.await()?.setActive() is CallControlResult.Success) events.hold(false) else plain.takeBack() }
    }

    override fun speaker(on: Boolean) {
        scope.launch {
            val call = control.await() ?: return@launch plain.speaker(on)
            val ends = call.availableEndpoints.first()
            val wanted = if (on) listOf(CallEndpointCompat.TYPE_SPEAKER) else listOf(CallEndpointCompat.TYPE_BLUETOOTH, CallEndpointCompat.TYPE_WIRED_HEADSET, CallEndpointCompat.TYPE_EARPIECE)
            wanted.firstNotNullOfOrNull { type -> ends.firstOrNull { it.type == type } }?.let { call.requestEndpointChange(it) }
        }
    }

    override fun end(cause: CallEnd?) {
        plain.end(cause)
        val running = job ?: return
        scope.launch {
            val reason = when (cause) {
                CallEnd.Declined -> DisconnectCause.REJECTED
                CallEnd.Missed -> DisconnectCause.MISSED
                CallEnd.HungUp -> DisconnectCause.LOCAL
                else -> DisconnectCause.REMOTE
            }
            // Also a call the system has not registered yet: left alone it would ring there for ever.
            runCatching { withTimeoutOrNull(REGISTER_MS) { control.await() }?.disconnect(DisconnectCause(reason)) }
            running.cancel()
        }
    }

    private companion object { const val REGISTER_MS = 6_000L }
}

/**
 * The same without Telecom: the voice mode of the audio system, its focus, and the loudspeaker switch. With [talks] false
 * only the focus is taken, for sound that is no talk (dictation, reading out): it stays where music would sound.
 */
class PlainRoute(context: Context, private val events: RouteEvents, private val talks: Boolean = true) : CallRoute {
    private val audio = context.getSystemService(AudioManager::class.java)
    private var focus: AudioFocusRequest? = null

    override fun ring() = Unit

    override fun takeBack() {
        focus?.let { if (audio.requestAudioFocus(it) != AudioManager.AUDIOFOCUS_REQUEST_FAILED) events.hold(false) }
    }

    override fun talk() {
        val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
            .setAudioAttributes(AudioAttributes.Builder().setUsage(if (talks) AudioAttributes.USAGE_VOICE_COMMUNICATION else AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .setOnAudioFocusChangeListener { change ->
                when (change) {
                    AudioManager.AUDIOFOCUS_GAIN -> events.hold(false)
                    AudioManager.AUDIOFOCUS_LOSS, AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> events.hold(true)
                }
            }.build()
        focus = request
        audio.requestAudioFocus(request)
        if (!talks) return
        audio.mode = AudioManager.MODE_IN_COMMUNICATION
        // A tablet has no earpiece: its loudspeaker is all there is.
        events.routed(!hasEarpiece())
    }

    private fun hasEarpiece() = audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).any { it.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE }

    override fun speaker(on: Boolean) {
        if (Build.VERSION.SDK_INT >= 31) {
            val speaker = audio.availableCommunicationDevices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
            if (on && speaker != null) audio.setCommunicationDevice(speaker) else audio.clearCommunicationDevice()
        } else @Suppress("DEPRECATION") { audio.isSpeakerphoneOn = on }
        events.routed(on)
    }

    override fun end(cause: CallEnd?) {
        val request = focus ?: return
        focus = null
        if (talks) {
            if (Build.VERSION.SDK_INT >= 31) audio.clearCommunicationDevice() else @Suppress("DEPRECATION") { audio.isSpeakerphoneOn = false }
            audio.mode = AudioManager.MODE_NORMAL
        }
        audio.abandonAudioFocusRequest(request)
    }
}

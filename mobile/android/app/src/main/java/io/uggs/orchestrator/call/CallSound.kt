package io.uggs.orchestrator.call

import android.annotation.SuppressLint
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import kotlin.concurrent.thread
import kotlin.math.PI
import kotlin.math.sin

/** The microphone and the loudspeaker of a call. Every method returns at once; [Listener] is called on threads of its own. */
interface CallSound {
    interface Listener {
        /** 512 samples of 16-bit sound at 16 kHz. */
        fun microphone(samples: ByteArray)
        fun started(piece: Int)
        /** Played to its end; a dropped piece is not reported. */
        fun ended(piece: Int)
    }

    /** Opens both. False when there is no microphone to be had. */
    fun open(listener: Listener): Boolean
    fun play(piece: Int, rate: Int, samples: ByteArray)
    fun pause()
    fun resume()
    fun drop()
    /** A quiet tick now and then: the line is open, the agent is busy. */
    fun waiting(on: Boolean)
    fun close()
}

const val HEAR_RATE = 16_000
const val FRAME_BYTES = 512 * 2

/** [CallSound] on the device's voice path, whose echo canceller keeps the agent from hearing itself. */
class DeviceCallSound : CallSound {
    private class Piece(val id: Int, val rate: Int, val samples: ByteArray)

    private val lock = Object()
    private val pieces = ArrayDeque<Piece>()
    private var paused = false
    private var ticking = false
    /** Raised by [drop]: the piece that is playing is thrown away. */
    private var epoch = 0
    @Volatile private var open = false
    private var threads: List<Thread> = emptyList()

    override fun open(listener: CallSound.Listener): Boolean {
        val microphone = microphone() ?: return false
        open = true
        threads = listOf(
            thread(name = "call-microphone") { hear(microphone, listener) },
            thread(name = "call-loudspeaker") { speak(listener) },
        )
        return true
    }

    // The call page asks for the permission before it answers; without it the recorder does not initialise.
    @SuppressLint("MissingPermission")
    private fun microphone(): AudioRecord? = runCatching {
        val least = AudioRecord.getMinBufferSize(HEAR_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, HEAR_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(least, FRAME_BYTES * 8))
    }.getOrNull()?.let { if (it.state == AudioRecord.STATE_INITIALIZED) it else { it.release(); null } }

    private fun hear(record: AudioRecord, listener: CallSound.Listener) {
        val effects = listOfNotNull(
            runCatching { if (AcousticEchoCanceler.isAvailable()) AcousticEchoCanceler.create(record.audioSessionId) else null }.getOrNull(),
            runCatching { if (NoiseSuppressor.isAvailable()) NoiseSuppressor.create(record.audioSessionId) else null }.getOrNull(),
        ).onEach { effect -> runCatching { effect.enabled = true } }
        try {
            record.startRecording()
            val frame = ByteArray(FRAME_BYTES)
            var filled = 0
            while (open) {
                val read = record.read(frame, filled, frame.size - filled)
                if (read < 0) break
                filled += read
                if (filled < frame.size) continue
                filled = 0
                listener.microphone(frame.copyOf())
            }
        } catch (_: IllegalStateException) {
            // The microphone was taken away: the server hears silence and the call goes on in text.
        } finally {
            effects.forEach { runCatching { it.release() } }
            runCatching { record.stop() }
            record.release()
        }
    }

    private fun speak(listener: CallSound.Listener) {
        var track: AudioTrack? = null
        var rate = 0
        fun trackFor(wanted: Int): AudioTrack {
            track?.takeIf { rate == wanted }?.let { return it }
            track?.release()
            rate = wanted
            return track(wanted).also { it.play(); track = it }
        }
        try {
            while (open) {
                val (piece, at) = synchronized(lock) {
                    if (pieces.isEmpty() || paused) lock.wait(TICK_EVERY_MS)
                    (if (paused) null else pieces.removeFirstOrNull()) to epoch
                }
                if (piece == null) {
                    if (synchronized(lock) { ticking && !paused && pieces.isEmpty() }) trackFor(TICK_RATE).write(TICK, 0, TICK.size)
                    continue
                }
                listener.started(piece.id)
                if (write(trackFor(piece.rate), piece, at)) listener.ended(piece.id)
            }
        } catch (_: IllegalStateException) {
            // The loudspeaker went away (a device was unplugged); the words still stand on the page.
        } finally {
            track?.let { runCatching { it.pause(); it.flush() }; it.release() }
        }
    }

    /** Writes a piece in short steps, so that a pause or a drop is heard at once. False when it was dropped. */
    private fun write(track: AudioTrack, piece: Piece, at: Int): Boolean {
        val step = piece.rate / 50 * 2
        val before = track.playbackHeadPosition
        var offset = 0
        while (open && offset < piece.samples.size) {
            when (held(track, at)) { Hold.Dropped -> return false; Hold.Go -> Unit }
            val written = track.write(piece.samples, offset, minOf(step, piece.samples.size - offset))
            if (written < 0) return false
            // Half a sample at the end is never taken.
            if (written == 0) break
            offset += written
        }
        // Written is not heard: the last tenths are still in the buffer.
        val end = before + piece.samples.size / 2
        var patience = 100
        while (open && track.playbackHeadPosition < end && patience-- > 0) {
            if (held(track, at) == Hold.Dropped) return false
            Thread.sleep(10)
        }
        return open
    }

    private enum class Hold { Go, Dropped }

    private fun held(track: AudioTrack, at: Int): Hold = synchronized(lock) {
        if (epoch == at && paused) {
            track.pause()
            while (open && paused && epoch == at) lock.wait(500)
            if (epoch == at) track.play()
        }
        if (epoch != at) { track.pause(); track.flush(); track.play(); Hold.Dropped } else Hold.Go
    }

    private fun track(rate: Int): AudioTrack {
        val least = AudioTrack.getMinBufferSize(rate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
        return AudioTrack.Builder()
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .setAudioFormat(AudioFormat.Builder().setSampleRate(rate).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
            .setBufferSizeInBytes(maxOf(least, rate / 10 * 2)).setTransferMode(AudioTrack.MODE_STREAM).build()
    }

    override fun play(piece: Int, rate: Int, samples: ByteArray) = signal { pieces.addLast(Piece(piece, rate, samples)) }
    override fun pause() = signal { paused = true }
    override fun resume() = signal { paused = false }
    override fun drop() = signal { pieces.clear(); epoch++; paused = false }
    override fun waiting(on: Boolean) = signal { ticking = on }
    private inline fun signal(change: () -> Unit) = synchronized(lock) { change(); lock.notifyAll() }

    override fun close() {
        open = false
        signal { pieces.clear(); epoch++ }
        val me = Thread.currentThread()
        threads.filter { it !== me }.forEach { runCatching { it.join(500) } }
        threads = emptyList()
    }

    private companion object {
        const val TICK_EVERY_MS = 2_000L
        const val TICK_RATE = 22_050
        /** 70 ms at 440 Hz, faded in and out, far below the loudness of speech. */
        val TICK: ByteArray = run {
            val samples = TICK_RATE * 70 / 1000
            ByteArray(samples * 2).also { out ->
                for (i in 0 until samples) {
                    val value = (sin(2 * PI * 440 * i / TICK_RATE) * sin(PI * i / samples) * 1_400).toInt()
                    out[2 * i] = value.toByte(); out[2 * i + 1] = (value shr 8).toByte()
                }
            }
        }
    }
}

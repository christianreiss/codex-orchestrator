package io.uggs.orchestrator.data.dictation

import android.content.Context
import android.media.MediaRecorder
import android.os.Build
import java.io.File

/*
 * The dictation recorder (carried from 0.x ChatMedia.kt). The process graph hands it out
 * (`AppGraph.recorder()`), so UI tests can record without a microphone.
 */

/** A dictation recording in progress. [level] is 0..1 for the level meter. */
interface AudioRecorder {
    fun start(target: File)
    fun level(): Float
    /** Stops and returns the file; null when nothing usable was recorded. */
    fun stop(): File?
    fun cancel()
}

/** MPEG-4/AAC at 16 kHz mono, which the speech service reads directly. */
class MediaAudioRecorder(private val context: Context) : AudioRecorder {
    private var recorder: MediaRecorder? = null
    private var file: File? = null

    override fun start(target: File) {
        target.parentFile?.mkdirs()
        val r = if (Build.VERSION.SDK_INT >= 31) MediaRecorder(context) else @Suppress("DEPRECATION") MediaRecorder()
        r.setAudioSource(MediaRecorder.AudioSource.MIC)
        r.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
        r.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
        r.setAudioChannels(1)
        r.setAudioSamplingRate(16_000)
        r.setAudioEncodingBitRate(48_000)
        r.setOutputFile(target.absolutePath)
        r.prepare()
        r.start()
        recorder = r; file = target
    }

    override fun level(): Float = runCatching { (recorder?.maxAmplitude ?: 0) / 32_767f }.getOrDefault(0f).coerceIn(0f, 1f)

    override fun stop(): File? {
        val r = recorder ?: return null
        recorder = null
        val ok = runCatching { r.stop() }.isSuccess
        r.release()
        return file?.takeIf { ok && it.length() > 0 } ?: run { file?.delete(); null }
    }

    override fun cancel() {
        recorder?.let { r -> runCatching { r.stop() }; r.release() }
        recorder = null
        file?.delete(); file = null
    }
}

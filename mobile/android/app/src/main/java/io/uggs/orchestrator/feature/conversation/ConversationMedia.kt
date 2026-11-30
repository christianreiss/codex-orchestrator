package io.uggs.orchestrator.feature.conversation

import android.content.Context
import android.media.MediaRecorder
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import io.uggs.orchestrator.app.OrchestratorApp
import io.uggs.orchestrator.data.dictation.DictationRepository
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.util.UUID

/*
 * Media for the composer (carried from 0.x ChatMedia.kt): copying picked or captured files into the app
 * cache before upload, the dictation recorder, and the seams the UI tests replace.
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

/**
 * The swap points of this feature. Production uses the process graph's dictation and the platform recorder;
 * UI tests point dictation at a local server and record without a microphone. (Request to AN0b: make
 * dictation injectable in `AppGraph`, then this goes.)
 */
object ConversationServices {
    @Volatile var dictationOverride: DictationRepository? = null
    @Volatile var recorderOverride: ((Context) -> AudioRecorder)? = null

    fun dictation(context: Context): DictationRepository = dictationOverride ?: OrchestratorApp.from(context).graph.dictation
    fun recorder(context: Context): AudioRecorder = recorderOverride?.invoke(context) ?: MediaAudioRecorder(context.applicationContext)
}

/** Folder for files on their way to an upload; shared with the FileProvider's `cache-path`. */
fun chatUploadsDir(context: Context): File = File(context.cacheDir, "chat-uploads").apply { mkdirs() }

/** A new empty file for the camera to write into. */
fun newCaptureFile(context: Context): File = File(chatUploadsDir(context), "photo-${UUID.randomUUID()}.jpg")

/** A picked file copied into the cache, with the name and type the provider reports. */
data class PickedFile(val file: File, val name: String, val mime: String)

suspend fun copyPicked(context: Context, uri: Uri): PickedFile? = withContext(Dispatchers.IO) {
    val resolver = context.contentResolver
    val mime = resolver.getType(uri) ?: "application/octet-stream"
    val name = runCatching {
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst()) c.getString(0) else null
        }
    }.getOrNull()?.takeIf { it.isNotBlank() }
        ?: ("file-" + UUID.randomUUID().toString().take(8) + (MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)?.let { ".$it" } ?: ""))
    val target = File(chatUploadsDir(context), UUID.randomUUID().toString() + "-" + name.replace(Regex("[^A-Za-z0-9._-]"), "_"))
    val copied = runCatching { resolver.openInputStream(uri)?.use { input -> target.outputStream().use { input.copyTo(it) } } }.getOrNull()
    if (copied == null || target.length() == 0L) { target.delete(); null } else PickedFile(target, name, mime)
}

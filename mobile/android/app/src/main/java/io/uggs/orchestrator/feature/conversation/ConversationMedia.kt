package io.uggs.orchestrator.feature.conversation

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import io.uggs.orchestrator.app.AppGraph
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.util.UUID

/*
 * Media for the composer (carried from 0.x ChatMedia.kt): copying picked or captured files into the app
 * cache before upload. The dictation recorder lives in `data/dictation/AudioRecorder.kt`.
 */

/** Folder for files on their way to an upload; shared with the FileProvider's `cache-path`. */
fun chatUploadsDir(context: Context): File = File(context.cacheDir, AppGraph.UPLOADS).apply { mkdirs() }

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

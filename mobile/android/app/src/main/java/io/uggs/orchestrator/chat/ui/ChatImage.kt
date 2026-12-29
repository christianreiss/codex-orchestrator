package io.uggs.orchestrator.chat.ui

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.util.LruCache
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import io.uggs.orchestrator.chat.data.ChatFileStore
import io.uggs.orchestrator.chat.data.FileRef
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.theme.Size
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File

/** Where the pictures of a conversation come from; the entry provides it. */
internal val LocalChatFiles = staticCompositionLocalOf<ChatFileStore?> { null }

/** Decoded pictures, so that a list that is scrolled back does not flicker. */
private val decoded = object : LruCache<String, Bitmap>(48 * 1024 * 1024) { override fun sizeOf(key: String, value: Bitmap) = value.allocationByteCount }

/** Reads [file] no larger than a screen needs it: a photo of 50 megapixels would not fit into memory. */
internal suspend fun decodeSampled(file: File, longest: Int): Bitmap? = withContext(Dispatchers.IO) {
    val key = "${file.path}:$longest"
    decoded.get(key) ?: runCatching {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.path, bounds)
        var sample = 1
        while (maxOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= longest) sample *= 2
        BitmapFactory.decodeFile(file.path, BitmapFactory.Options().apply { inSampleSize = sample })?.upright(file)
    }.getOrNull()?.also { decoded.put(key, it) }
}

/** A camera writes the picture as its sensor lies and only notes how it was held. */
private fun Bitmap.upright(file: File): Bitmap {
    val held = runCatching { ExifInterface(file.path).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL) }.getOrDefault(ExifInterface.ORIENTATION_NORMAL)
    val turn = turned(held) ?: return this
    return Bitmap.createBitmap(this, 0, 0, width, height, Matrix().apply { if (turn.mirrored) postScale(-1f, 1f); postRotate(turn.degrees) }, true)
}
internal data class Turn(val degrees: Float, val mirrored: Boolean)
/** What brings a picture with this EXIF orientation upright: mirrored left to right first, then turned clockwise. */
internal fun turned(orientation: Int): Turn? = when (orientation) {
    ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> Turn(0f, true)
    ExifInterface.ORIENTATION_ROTATE_180 -> Turn(180f, false)
    ExifInterface.ORIENTATION_FLIP_VERTICAL -> Turn(180f, true)
    ExifInterface.ORIENTATION_TRANSPOSE -> Turn(270f, true)
    ExifInterface.ORIENTATION_ROTATE_90 -> Turn(90f, false)
    ExifInterface.ORIENTATION_TRANSVERSE -> Turn(90f, true)
    ExifInterface.ORIENTATION_ROTATE_270 -> Turn(270f, false)
    else -> null
}

/** A picture of the conversation. It stands on white: a chart with a clear ground is unreadable on black. */
@Composable
internal fun ChatImage(file: FileRef, modifier: Modifier = Modifier, crop: Boolean, longest: Int = 1280) {
    val store = LocalChatFiles.current
    var picture by remember(file.id) { mutableStateOf<Bitmap?>(null) }
    var failed by remember(file.id) { mutableStateOf(false) }
    LaunchedEffect(file.id, store) {
        if (picture != null || store == null) return@LaunchedEffect
        picture = (store.file(file) as? ApiResult.Ok)?.value?.let { decodeSampled(it, longest) }
        failed = picture == null
    }
    val shown = picture
    // The room of the picture is known only once it is there; until then a quiet field stands in its place.
    if (shown != null) Image(shown.asImageBitmap(), file.name, (if (crop) modifier else modifier.aspectRatio(shown.width.toFloat() / shown.height, matchHeightConstraintsFirst = false)).background(Color.White), contentScale = if (crop) ContentScale.Crop else ContentScale.Fit)
    else Box(modifier.background(MaterialTheme.colorScheme.surfaceContainer).semantics { contentDescription = file.name }, contentAlignment = Alignment.Center) {
        if (failed) Icon(AppIcons.Image, null, tint = MaterialTheme.colorScheme.onSurfaceVariant) else CircularProgressIndicator(Modifier.size(Size.IconSmall), strokeWidth = androidx.compose.ui.unit.Dp(2f))
    }
}

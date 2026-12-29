package io.uggs.orchestrator.chat.ui

import android.graphics.Bitmap
import android.graphics.BitmapFactory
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
        BitmapFactory.decodeFile(file.path, BitmapFactory.Options().apply { inSampleSize = sample })
    }.getOrNull()?.also { decoded.put(key, it) }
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

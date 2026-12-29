package io.uggs.orchestrator.chat.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity

/** How closely a picture is looked at, and how far its middle is from the middle of its frame. */
@Immutable
internal data class Zoom(val scale: Float = 1f, val offset: Offset = Offset.Zero)

internal const val ZOOM_MAX = 8f
private const val ZOOM_TAP = 3f

/**
 * Closer by [factor] around the point [at] (from the middle of the frame) and moved by [pan]. The point under the fingers
 * stays there, and no edge of the [picture] comes further in than the frame needs.
 */
internal fun Zoom.by(factor: Float, at: Offset, pan: Offset, frame: Size, picture: Size): Zoom {
    val next = (scale * factor).coerceIn(1f, ZOOM_MAX)
    val moved = at - (at - offset) * (next / scale) + pan
    val x = ((picture.width * next - frame.width) / 2).coerceAtLeast(0f)
    val y = ((picture.height * next - frame.height) / 2).coerceAtLeast(0f)
    return Zoom(next, Offset(moved.x.coerceIn(-x, x), moved.y.coerceIn(-y, y)))
}

/** The size of a picture that fills [frame] without being cut. */
internal fun fitted(width: Int, height: Int, frame: Size): Size {
    val scale = minOf(frame.width / width, frame.height / height)
    return Size(width * scale, height * scale)
}

/** A picture to look at closely: pinch, drag, double tap. It stands on white like every picture of the chat. */
@Composable
internal fun ZoomImage(picture: ImageBitmap, name: String, modifier: Modifier = Modifier) {
    BoxWithConstraints(modifier.clipToBounds()) {
        val frame = Size(constraints.maxWidth.toFloat(), constraints.maxHeight.toFloat())
        val size = fitted(picture.width, picture.height, frame)
        // A turned device has another frame: what was looked at would be somewhere else.
        var zoom by remember(picture, frame) { mutableStateOf(Zoom()) }
        val middle = Offset(frame.width / 2, frame.height / 2)
        Box(
            Modifier.fillMaxSize()
                .pointerInput(picture, frame) { detectTapGestures(onDoubleTap = { at -> zoom = if (zoom.scale > 1f) Zoom() else zoom.by(ZOOM_TAP, at - middle, Offset.Zero, frame, size) }) }
                .pointerInput(picture, frame) { detectTransformGestures { at, pan, factor, _ -> zoom = zoom.by(factor, at - middle, pan, frame, size) } },
            contentAlignment = Alignment.Center,
        ) {
            val (width, height) = with(LocalDensity.current) { size.width.toDp() to size.height.toDp() }
            Image(
                picture, name,
                Modifier.graphicsLayer { scaleX = zoom.scale; scaleY = zoom.scale; translationX = zoom.offset.x; translationY = zoom.offset.y }.size(width, height).background(Color.White),
                contentScale = ContentScale.FillBounds,
            )
        }
    }
}

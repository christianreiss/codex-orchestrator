package io.uggs.orchestrator

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.media.ExifInterface
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.chat.ui.decodeSampled
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/** A camera turns no pixels, it only notes how it was held (EXIF, "Orientation"). */
@RunWith(AndroidJUnit4::class)
class ChatPictureTest {
    private val dir = File(InstrumentationRegistry.getInstrumentation().targetContext.cacheDir, "pictures").apply { mkdirs() }

    /** 160 × 80, the first pixel's corner red, the other end of the first row green, the rest blue. */
    private fun photo(orientation: Int) = File(dir, "photo-$orientation.jpg").also { file ->
        val picture = Bitmap.createBitmap(160, 80, Bitmap.Config.ARGB_8888)
        val paint = Paint()
        Canvas(picture).run {
            drawColor(Color.BLUE)
            drawRect(0f, 0f, 40f, 40f, paint.apply { color = Color.RED })
            drawRect(120f, 0f, 160f, 40f, paint.apply { color = Color.GREEN })
        }
        file.outputStream().use { picture.compress(Bitmap.CompressFormat.JPEG, 100, it) }
        ExifInterface(file.path).run { setAttribute(ExifInterface.TAG_ORIENTATION, orientation.toString()); saveAttributes() }
    }

    @Test fun aPhotoStandsAsItWasTaken() {
        // Where the standard puts the first pixel and the end of the first row, for each of its eight values.
        val expected = mapOf(
            1 to ("top left" to "top right"), 2 to ("top right" to "top left"), 3 to ("bottom right" to "bottom left"), 4 to ("bottom left" to "bottom right"),
            5 to ("top left" to "bottom left"), 6 to ("top right" to "bottom right"), 7 to ("bottom right" to "top right"), 8 to ("bottom left" to "top left"),
        )
        try {
            for ((orientation, corners) in expected) {
                val shown = runBlocking { decodeSampled(photo(orientation), 1280) }!!
                assertEquals("size for $orientation", if (orientation >= 5) 80 to 160 else 160 to 80, shown.width to shown.height)
                fun corner(of: (Int) -> Boolean) = listOf("top" to 10, "bottom" to shown.height - 10).flatMap { (row, y) -> listOf("left" to 10, "right" to shown.width - 10).map { (side, x) -> "$row $side" to shown.getPixel(x, y) } }
                    .single { of(it.second) }.first
                assertEquals("orientation $orientation", corners, corner { Color.red(it) > 180 } to corner { Color.green(it) > 180 })
            }
        } finally { dir.deleteRecursively() }
    }
}

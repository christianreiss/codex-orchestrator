package io.uggs.orchestrator

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.data.dictation.DictationClient
import kotlinx.coroutines.runBlocking
import org.junit.Assert
import org.junit.Assume
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * Opt-in: `-e dictationUrl https://<service> -e dictationClip /data/local/tmp/<clip>.m4a -e dictationExpect <word>`.
 * Needs a reachable speech service; a private authority must be trusted by the system store of the device.
 */
@RunWith(AndroidJUnit4::class)
class DictationLiveTest {
    @Test fun recordedClipComesBackAsText() {
        val args = InstrumentationRegistry.getArguments()
        val path = args.getString("dictationClip")
        val url = args.getString("dictationUrl")
        Assume.assumeTrue("Requires -e dictationUrl, -e dictationClip and a reachable service", path != null && url != null)
        val text = runBlocking { DictationClient(url!!).transcribe(File(path!!), "audio/mp4") }
        args.getString("dictationExpect")?.let { Assert.assertTrue("\"$text\" lacks \"$it\"", text.contains(it, ignoreCase = true)) }
        Assert.assertTrue(text.isNotBlank())
    }
}

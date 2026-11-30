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
 * Opt-in: `-e dictationClip /data/local/tmp/<clip>.m4a -e dictationExpect <word>`. Runs in the app
 * process, so the app's network security config (user CA store for the dictation host) applies.
 * Needs the internal network and the uggs.io root in the device's user CA store.
 */
@RunWith(AndroidJUnit4::class)
class DictationLiveTest {
    @Test fun recordedClipComesBackAsText() {
        val args = InstrumentationRegistry.getArguments()
        val path = args.getString("dictationClip")
        Assume.assumeTrue("Requires -e dictationClip and the internal network", path != null)
        val text = runBlocking { DictationClient().transcribe(File(path!!), "audio/mp4") }
        args.getString("dictationExpect")?.let { Assert.assertTrue("\"$text\" lacks \"$it\"", text.contains(it, ignoreCase = true)) }
        Assert.assertTrue(text.isNotBlank())
    }
}

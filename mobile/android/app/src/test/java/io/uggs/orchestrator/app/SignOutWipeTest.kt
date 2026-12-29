package io.uggs.orchestrator.app

import io.uggs.orchestrator.core.store.MemoryStore
import io.uggs.orchestrator.push.PushJournal
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/** A sign-out leaves no voice recording behind for the next pairing's Retry, and no push journal. */
class SignOutWipeTest {
    @get:Rule val tmp = TemporaryFolder()

    @Test fun dictationClipsRecordingsDownloadsAndTheJournalGo() {
        val cache = tmp.newFolder("cache")
        val clip = File(cache, "${AppGraph.DICTATION_CLIPS}/00000000-0000-0000-0000-000000000001.m4a").apply { parentFile!!.mkdirs(); writeText("voice") }
        val recording = File(cache, "${AppGraph.DICTATION_RECORDING_PREFIX}00000000-0000-0000-0000-000000000002.m4a").apply { writeText("voice") }
        val download = File(cache, "${AppGraph.DOWNLOADS}/owner/file.txt").apply { parentFile!!.mkdirs(); writeText("x") }
        val upload = File(cache, "${AppGraph.UPLOADS}/photo.jpg").apply { parentFile!!.mkdirs(); writeText("x") }
        val unrelated = File(cache, "image_cache").apply { mkdirs() }
        val store = MemoryStore()
        val journal = PushJournal(store)
        journal.trackOp("scope", "op-1", "A conversation title")
        journal.remember("scope", "push-1")

        wipeDeviceCaches(cache, journal)

        assertFalse("a kept clip would be offered for Retry after the next pairing", clip.exists())
        assertFalse(File(cache, AppGraph.DICTATION_CLIPS).exists())
        assertFalse(recording.exists())
        assertFalse(download.exists())
        assertFalse("a picked photo that was still being sent", upload.exists())
        assertTrue("other caches stay", unrelated.exists())
        assertEquals(null, store.getString(PushJournal.KEY))
        assertTrue(PushJournal(store).trackedOps("scope").isEmpty())
        assertFalse(PushJournal(store).seen("scope", "push-1"))
    }
}

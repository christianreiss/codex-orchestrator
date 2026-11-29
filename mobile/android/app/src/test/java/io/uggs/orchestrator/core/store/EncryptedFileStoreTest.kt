package io.uggs.orchestrator.core.store

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class EncryptedFileStoreTest {
    private val key = TestCiphers.newKey()
    private val dir = TestCiphers.tempDir("blob")
    private val file = File(dir, SessionFiles.OUTBOX)
    private val store = EncryptedFileStore(file, TestCiphers.cipher(key), 1024)

    @After fun cleanUp() { dir.deleteRecursively() }

    @Test fun writesAreSealedAtomicallyInThe0xLayout() {
        store.write("""{"version":1}""")
        assertEquals("""{"version":1}""", store.read())
        val bytes = file.readBytes()
        assertEquals("iv ‖ ciphertext ‖ tag", 12 + 13 + 16, bytes.size)
        assertEquals("""{"version":1}""", TestCiphers.legacyOpen(key, bytes))
        assertFalse("no temp file is left behind", File(file.path + ".tmp").exists())
        store.write("second")
        assertEquals("second", store.read())
        // A file 0.x `ChatCacheStore` wrote is read as is.
        file.writeBytes(TestCiphers.legacyFileBytes(key, "written by 0.10.2"))
        assertEquals("written by 0.10.2", store.read())
    }

    @Test fun aBackupLeftByAnInterrupted0xWriteIsPreferred() {
        // AtomicFile renames the old file to `.bak` before writing; a crash leaves a partial base file.
        File(file.path + ".bak").writeBytes(TestCiphers.legacyFileBytes(key, "last good"))
        file.writeBytes(byteArrayOf(1, 2, 3))
        assertEquals("last good", store.read())
        assertFalse(File(file.path + ".bak").exists())
        assertEquals("last good", store.read())
    }

    @Test fun anUnreadableOrOversizedFileIsDeleted() {
        file.writeBytes(ByteArray(40) { it.toByte() })
        assertNull(store.read())
        assertFalse(file.exists())
        file.writeBytes(TestCiphers.legacyFileBytes(TestCiphers.newKey(), "other key"))
        assertNull(store.read())
        assertFalse(file.exists())
        file.writeBytes(TestCiphers.legacyFileBytes(key, "x".repeat(2048)))
        assertNull("over the budget", store.read())
        assertFalse(file.exists())
        assertNull("a missing file is simply empty", store.read())
    }

    @Test fun nullDeletesAndOversizedWritesAreRefused() {
        store.write("value")
        File(file.path + ".bak").writeText("stale")
        store.write(null)
        assertFalse(file.exists())
        assertFalse(File(file.path + ".bak").exists())
        assertTrue(runCatching { store.write("x".repeat(1025)) }.isFailure)
        assertFalse(file.exists())
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    @After fun stopWriter() { scope.cancel() }

    @Test fun theWriterKeepsOnlyTheNewestBodyAndFencesDiscards() = runBlocking {
        val writer = BlobWriter(store)
        writer.persist("one"); writer.persist("two")
        scope.launch { writer.drain() }
        writer.flush()
        assertEquals("two", writer.read())
        writer.persist("two") // unchanged: no write
        writer.persist("three")
        writer.flush()
        assertEquals("three", writer.read())
        val epoch = writer.epoch
        writer.discard()
        writer.flush()
        assertFalse(file.exists())
        assertTrue(writer.epoch > epoch)
        writer.persist("three")
        writer.flush()
        assertEquals("a discard forgets the last body", "three", writer.read())
        writer.persist(null)
        writer.flush()
        assertFalse(file.exists())
        writer.close()
    }

    @Test fun flushIsBoundedWhenNoWriterRuns() = runBlocking {
        val writer = BlobWriter(store)
        writer.persist("never written")
        val started = System.nanoTime()
        writer.flush(timeoutMs = 100)
        assertTrue((System.nanoTime() - started) / 1_000_000 < 2_000)
        assertFalse(file.exists())
    }
}

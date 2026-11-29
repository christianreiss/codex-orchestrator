package io.uggs.orchestrator.core.store

import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeoutOrNull
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption

/**
 * One sealed blob of one pairing in the no-backup files directory (0.x `ChatCacheStore`): the file is
 * `iv ‖ AES-GCM(UTF-8 text)` and at most [maxBytes] of plain text. A file that cannot be opened is
 * deleted (caches are rebuildable); the outbox and ledger keep their own budgets.
 *
 * Writes go to a sibling temp file and are moved into place atomically. A `.bak` left by the 0.x
 * `AtomicFile` (crash mid-write) is preferred on read, as AtomicFile itself did.
 */
class EncryptedFileStore(private val file: File, private val cipher: SecretCipher, private val maxBytes: Int) {
    private val backup = File(file.path + ".bak")

    @Synchronized fun read(): String? {
        if (backup.exists()) { file.delete(); backup.renameTo(file) }
        if (!file.exists()) return null
        return try {
            val bytes = ByteArrayOutputStream()
            file.inputStream().use { input ->
                val buffer = ByteArray(8192)
                while (true) {
                    val count = input.read(buffer)
                    if (count < 0) break
                    if (bytes.size() + count > maxBytes + AesGcmCipher.IV_BYTES + AesGcmCipher.TAG_BYTES) throw IOException("blob over budget")
                    bytes.write(buffer, 0, count)
                }
            }
            String(cipher.open(bytes.toByteArray()), Charsets.UTF_8)
        } catch (e: Exception) { file.delete(); null }
    }

    /** Writes [value]; `null` deletes the file. */
    @Synchronized fun write(value: String?) {
        if (value == null) { file.delete(); backup.delete(); return }
        val bytes = value.toByteArray(Charsets.UTF_8)
        require(bytes.size <= maxBytes) { "blob over budget" }
        file.parentFile?.mkdirs()
        val temp = File(file.path + ".tmp")
        temp.outputStream().use { out -> out.write(cipher.seal(bytes)); out.fd.sync() }
        try { Files.move(temp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE) }
        catch (_: AtomicMoveNotSupportedException) { Files.move(temp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING) }
        backup.delete()
    }

    fun delete() = write(null)
}

/**
 * The single ordered writer of one [EncryptedFileStore] (0.x `ChatCacheWriter`). Writes are conflated:
 * only the newest body matters, and `null` deletes the file. Run [drain] in one long-lived coroutine.
 */
class BlobWriter(private val store: EncryptedFileStore) {
    private val writes = Channel<Pair<Long, String?>>(Channel.CONFLATED)
    private var lastBody: String? = null
    @Volatile private var queued = 0L
    private val written = MutableStateFlow(0L)
    /** Changes whenever the blob is discarded, fencing a restore that started earlier. */
    @Volatile var epoch = 0L; private set

    fun read(): String? = store.read()
    /** Queues [body] as the new blob; `null` deletes it. */
    @Synchronized fun persist(body: String?, force: Boolean = false) {
        if (force || body != lastBody) { lastBody = body; queue(body) }
    }
    @Synchronized fun discard() { epoch++; lastBody = null; queue(null) }
    private fun queue(body: String?) { writes.trySend(++queued to body) }
    /** Waits until everything queued so far is on disk; bounded, so a stopped writer never blocks a send. */
    suspend fun flush(timeoutMs: Long = 2_000) {
        val target = queued
        withTimeoutOrNull(timeoutMs) { written.first { it >= target } }
    }
    /** Runs until [close]; one writer keeps the order across refresh, revocation and re-pairing. */
    suspend fun drain() { for ((sequence, body) in writes) { runCatching { store.write(body) }; written.value = sequence } }
    fun close() { writes.close() }
}

/**
 * File names in the no-backup directory. The outbox keeps its 0.x name so pending sends survive the
 * upgrade; the transcript cache moves to a `v2` name and the 0.x cache is deleted once (PLAN §2.7).
 */
object SessionFiles {
    const val OUTBOX = "chat-outbox.bin"
    const val OUTBOX_MAX_BYTES = 1024 * 1024
    const val TRANSCRIPTS = "transcripts-v2.bin"
    const val TRANSCRIPTS_MAX_BYTES = 4 * 1024 * 1024
    /** Same name and document format as 0.x (`RoomHistoryCache`), so offline rooms survive the upgrade. */
    const val ROOMS = "room-cache.bin"
    const val ROOMS_MAX_BYTES = 2 * 1024 * 1024
    /** 0.x caches that 1.0 no longer reads. */
    val LEGACY_CACHES = listOf("active-chat-cache.bin")
}

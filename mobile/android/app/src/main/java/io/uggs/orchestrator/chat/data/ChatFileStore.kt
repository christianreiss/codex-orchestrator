package io.uggs.orchestrator.chat.data

import io.uggs.orchestrator.core.network.ApiResult
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.File

/**
 * Files of the chat on this device, in the cache: a picture is fetched once, whatever shows it. The oldest go when
 * [maxBytes] is passed; sign-out deletes the directory.
 */
class ChatFileStore(private val api: ChatApi, val dir: File, private val maxBytes: Long = 150L * 1024 * 1024) {
    private val locks = mutableMapOf<String, Mutex>()

    /** The file itself, from the cache or the server. The name ends as the original does, so other apps know what it is. */
    suspend fun file(ref: FileRef): ApiResult<File> = kept(ref.id + "." + ref.name.substringAfterLast('.', "bin").filter { it.isLetterOrDigit() }.take(8)) { target -> api.file(ref.id, target, MAX_FILE) }

    /** Something the server makes of a file or document, for example a page as a picture; [name] tells it apart. */
    suspend fun kept(name: String, fetch: suspend (File) -> ApiResult<File>): ApiResult<File> {
        val lock = synchronized(locks) { locks.getOrPut(name) { Mutex() } }
        return lock.withLock {
            withContext(Dispatchers.IO) {
                val target = File(dir.apply { mkdirs() }, name)
                if (target.length() > 0) { target.setLastModified(System.currentTimeMillis()); ApiResult.Ok(target) }
                else fetch(target).also { if (it is ApiResult.Ok) trim(target) }
            }
        }
    }
    /** Whatever was kept of these files: themselves and their pages. */
    fun forget(ids: List<String>) { if (ids.isNotEmpty()) dir.listFiles().orEmpty().filter { file -> ids.any { file.name.startsWith(it) } }.forEach { it.delete() } }
    private fun trim(newest: File) {
        var room = maxBytes
        dir.listFiles().orEmpty().filter { it.isFile }.sortedByDescending { if (it == newest) Long.MAX_VALUE else it.lastModified() }.forEach { room -= it.length(); if (room < 0) it.delete() }
    }

    companion object { const val MAX_FILE = 100L * 1024 * 1024 }
}

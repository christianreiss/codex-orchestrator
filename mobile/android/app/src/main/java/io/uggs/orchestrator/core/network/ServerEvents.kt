package io.uggs.orchestrator.core.network

import java.net.URLDecoder

/** One server-sent event. */
data class ServerEvent(val id: Long?, val event: String, val data: String)

/** The bytes of a page and the policy they were served with. */
class ServedPage(val bytes: ByteArray, val policy: String)

/** The file name of a `Content-Disposition`, without any directory; null when there is none. */
fun servedName(disposition: String?): String? {
    val header = disposition ?: return null
    val name = Regex("filename\\*=UTF-8''([^;]+)", RegexOption.IGNORE_CASE).find(header)?.groupValues?.get(1)?.let { runCatching { URLDecoder.decode(it.trim(), "UTF-8") }.getOrNull() }
        ?: Regex("filename=\"([^\"]+)\"", RegexOption.IGNORE_CASE).find(header)?.groupValues?.get(1)
    return name?.substringAfterLast('/')?.substringAfterLast('\\')?.filterNot { it.isISOControl() }?.trim()?.takeIf { it.isNotEmpty() }
}

/** Puts the lines of a `text/event-stream` together; comments and the retry hint are not events. */
class ServerEventReader {
    private var id: Long? = null
    private var event = "message"
    private val data = mutableListOf<String>()

    /** The event that [line] completes (it is the blank one), or null. */
    fun line(line: String): ServerEvent? {
        if (line.isEmpty()) {
            val whole = if (data.isEmpty()) null else ServerEvent(id, event, data.joinToString("\n"))
            id = null; event = "message"; data.clear()
            return whole
        }
        if (line.startsWith(":")) return null
        val field = line.substringBefore(':')
        val value = line.substringAfter(':', "").removePrefix(" ")
        when (field) {
            "data" -> data += value
            "event" -> event = value
            "id" -> id = value.toLongOrNull()
        }
        return null
    }
}

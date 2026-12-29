package io.uggs.orchestrator.core.network

/** One server-sent event. */
data class ServerEvent(val id: Long?, val event: String, val data: String)

/** The bytes of a page and the policy they were served with. */
class ServedPage(val bytes: ByteArray, val policy: String)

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

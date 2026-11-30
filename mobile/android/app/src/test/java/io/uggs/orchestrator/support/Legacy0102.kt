package io.uggs.orchestrator.support

import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest

/**
 * Frozen copies of the 0.10.2 derivations and readers that the upgrade tests use as oracles. The 0.x
 * sources were deleted with the old UI (AN0b); the logic below is copied verbatim from
 * `ChatHistoryCache.owner`, `UnreadStore.unreadScope` and `ChatOutbox.restore` / `OutboxEntry.parse` at
 * 8e484b8c0 and must never change: it is what a 0.10.2 install wrote and reads.
 */
object Legacy0102 {
    private fun sha256(text: String) = MessageDigest.getInstance("SHA-256").digest(text.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

    /** 0.x `ChatHistoryCache.owner(connection)`. */
    fun owner(server: String, deviceId: String, token: String): String = sha256("${server.trimEnd('/')}\u0000$deviceId\u0000$token")

    /** 0.x `unreadScope(server, deviceId)`. */
    fun unreadScope(server: String, deviceId: String): String = sha256(server.trimEnd('/') + "\n" + deviceId)

    data class Entry(val id: String, val conversation: String, val path: String, val body: String, val createdAt: String, val failed: Boolean, val error: String?, val attempts: Int)
    data class Draft(val text: String, val replyTo: String?)

    /** The 0.x `ChatOutbox(owner, saved)` reader (version 1 document; malformed data is ignored). */
    class Outbox(owner: String, saved: String?) {
        var entries: List<Entry> = emptyList(); private set
        var drafts: Map<String, Draft> = emptyMap(); private set

        init {
            runCatching {
                val document = saved?.takeIf { it.toByteArray(Charsets.UTF_8).size <= MAX_BYTES }?.let(::JSONObject)
                if (document != null && document.optInt("version") == VERSION && document.optString("owner") == owner && owner.isNotBlank()) {
                    val stored = document.optJSONArray("entries") ?: JSONArray()
                    entries = (0 until stored.length()).mapNotNull { stored.optJSONObject(it)?.let(::parse) }.distinctBy { it.id }
                    val result = linkedMapOf<String, Draft>()
                    document.optJSONObject("drafts")?.let { map ->
                        val order = document.optJSONArray("draft_order")?.let { list -> (0 until list.length()).mapNotNull { list.opt(it) as? String } }
                            ?: map.keys().asSequence().toList()
                        order.forEach { key ->
                            val draft = map.optJSONObject(key) ?: return@forEach
                            result[key] = Draft(draft.optString("text"), draft.optString("reply_to").takeIf { it.isNotBlank() && draft.has("reply_to") })
                        }
                    }
                    drafts = result
                }
            }
        }

        private fun parse(json: JSONObject): Entry? = runCatching {
            val body = json.getString("body")
            JSONObject(body) // Must still be a valid request.
            Entry(json.getString("id").also { require(it.isNotBlank()) }, json.getString("conversation").also { require(it.isNotBlank()) },
                json.getString("path").also { require(it.startsWith("/")) }, body, json.optString("created_at"),
                json.optBoolean("failed"), json.optString("error").takeIf { it.isNotBlank() && json.has("error") }, json.optInt("attempts"))
        }.getOrNull()

        private companion object {
            const val VERSION = 1
            const val MAX_BYTES = 1024 * 1024
        }
    }
}

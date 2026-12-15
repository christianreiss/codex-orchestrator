package io.uggs.orchestrator.data.transcript

import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.LivenessCode
import io.uggs.orchestrator.core.model.TranscriptEvent
import io.uggs.orchestrator.core.model.text
import io.uggs.orchestrator.core.store.SessionFiles
import io.uggs.orchestrator.domain.isEnded
import io.uggs.orchestrator.domain.timeline.noticeSeverity
import kotlinx.serialization.Serializable
import java.io.File

@Serializable
internal data class CachedChat(val agent: AgentSession, val events: List<TranscriptEvent> = emptyList(), val cursor: Long = 0)

@Serializable
internal data class CachedTranscripts(val version: Int = 0, val owner: String = "", val chats: List<CachedChat> = emptyList())

/**
 * Confirmed server events of recently opened direct chats, so a conversation renders at cold start and
 * offline (carried from 0.x `ChatHistoryCache`; document version 2 in [SessionFiles.TRANSCRIPTS] — the 0.x
 * file is deleted once, see [deleteLegacyTranscriptCaches]). Cached cards never confer live presence,
 * permissions or unread state: a card restores with `liveness: offline`, no presence, no prompt, no
 * unread counts. Not thread-safe; the repository confines it behind one lock.
 */
class ChatHistoryCache(private val owner: String, saved: String? = null) {
    companion object {
        const val VERSION = 2
        const val MAX_CHATS = 20
        const val MAX_EVENTS = 500
        const val MAX_BYTES = SessionFiles.TRANSCRIPTS_MAX_BYTES
        // `important_acknowledged` settles an earlier important message; `after=` paging never returns it again.
        private val cachedTypes = setOf("user_message", "assistant_message", "message_accepted", "message_read", "message_processing", "message_canceled", "failed", "important_acknowledged")

        private fun active(agent: AgentSession) = !isEnded(agent) && !agent.readOnly

        /** Only naming fields survive; everything live (presence, prompt, notices, unread, receiver) is dropped. */
        private fun card(agent: AgentSession) = AgentSession(
            id = agent.id, engine = agent.engine, host = agent.host, fqdn = agent.fqdn, hostId = agent.hostId, cwd = agent.cwd,
            sessionName = agent.sessionName, taskTitle = agent.taskTitle, launchName = agent.launchName,
            upstreamSessionId = agent.upstreamSessionId, daemonSession = agent.daemonSession, portalSessionId = agent.portalSessionId,
            remoteStatus = agent.remoteStatus, lastEventAt = agent.lastEventAt, preview = agent.preview,
            liveness = LivenessCode.Offline,
        )

        private fun cacheable(event: TranscriptEvent) = event.type in cachedTypes ||
            ((event.type == "attention" || event.type == "waiting_input") && noticeSeverity(event.payload) != null) ||
            // A notice's resolution settles its highlight, like an acknowledgement; it is never a row.
            (event.type == "attention_resolved" && event.payload.text("notice_id") != null)
    }

    private val chats = linkedMapOf<String, CachedChat>()

    init {
        runCatching {
            val text = saved?.takeIf { it.toByteArray(Charsets.UTF_8).size <= MAX_BYTES } ?: return@runCatching
            val document = AppJson.decodeFromString(CachedTranscripts.serializer(), text)
            if (document.version == VERSION && owner.isNotBlank() && document.owner == owner)
                document.chats.forEach { remember(it.agent, it.events, it.cursor) }
        }.onFailure { chats.clear() }
    }

    fun agents(): List<AgentSession> = chats.values.map { it.agent }
    fun events(id: String): List<TranscriptEvent> = chats[id]?.events.orEmpty()
    fun cursor(id: String): Long = chats[id]?.cursor ?: 0

    /** An authoritative agents snapshot: chats that ended, became read-only or vanished are evicted. */
    fun reconcile(agents: List<AgentSession>) {
        val live = agents.filter(::active).associateBy { it.id }
        chats.keys.retainAll(live.keys)
        chats.replaceAll { id, chat -> chat.copy(agent = card(live.getValue(id))) }
        trim()
    }

    fun remember(agent: AgentSession, events: List<TranscriptEvent>, cursor: Long = 0) {
        val id = agent.id
        if (id.isBlank()) return
        if (!active(agent)) { chats.remove(id); return }
        val confirmed = mergeChatEvents(emptyList(), events).filter(::cacheable).takeLast(MAX_EVENTS)
        chats.remove(id)
        if (confirmed.isEmpty()) return
        chats[id] = CachedChat(card(agent), confirmed, maxOf(cursor, events.maxOfOrNull { it.cursor } ?: 0))
        trim()
    }

    fun remove(id: String) { chats.remove(id) }
    fun clear() { chats.clear() }
    val isEmpty: Boolean get() = chats.isEmpty()

    fun json(): String = AppJson.encodeToString(CachedTranscripts.serializer(), CachedTranscripts(VERSION, owner, chats.values.toList()))

    private fun trim() {
        while (chats.size > MAX_CHATS) chats.remove(chats.keys.first())
        while (chats.isNotEmpty() && json().toByteArray(Charsets.UTF_8).size > MAX_BYTES) {
            val oldest = chats.keys.first()
            val chat = chats.getValue(oldest)
            if (chats.size > 1 || chat.events.size <= 1) chats.remove(oldest)
            else chats[oldest] = chat.copy(events = chat.events.drop(chat.events.size / 2))
        }
    }
}

/** A server replay replaces the cached row with the same cursor; local bubbles (cursor ≤ 0) never join. */
fun mergeChatEvents(cached: List<TranscriptEvent>, incoming: List<TranscriptEvent>): List<TranscriptEvent> {
    val byCursor = sortedMapOf<Long, TranscriptEvent>()
    for (event in cached + incoming) if (event.cursor > 0) byCursor[event.cursor] = event
    return byCursor.values.toList()
}

/** Deletes the 0.x transcript cache (and its AtomicFile backup) in [dir]; idempotent, so "once" needs no flag. */
fun deleteLegacyTranscriptCaches(dir: File): List<File> = SessionFiles.LEGACY_CACHES.flatMap { listOf(File(dir, it), File(dir, "$it.bak")) }
    .filter { it.exists() && it.delete() }

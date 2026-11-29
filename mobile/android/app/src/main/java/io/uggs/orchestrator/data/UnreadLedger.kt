package io.uggs.orchestrator.data

import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.arr
import io.uggs.orchestrator.core.model.bool
import io.uggs.orchestrator.core.model.int
import io.uggs.orchestrator.core.model.long
import io.uggs.orchestrator.core.model.obj
import io.uggs.orchestrator.core.model.strings
import io.uggs.orchestrator.core.store.Connection
import io.uggs.orchestrator.core.store.KeyValueStore
import io.uggs.orchestrator.domain.isEnded
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Unread replies per direct chat: reply cursors and counts only — neither message text nor credentials
 * belong in read state. Carried verbatim from 0.x `ReplyUnreadLedger` (UnreadStore.kt) with kotlinx JSON;
 * the persisted document is the 0.10.2 one (`{sessions:{<id>:{read,latest,count,pending,closed,settled}}}`).
 *
 * Rules kept from 0.x: a snapshot is not reading; a push with a cursor counts once; a cursorless (legacy)
 * push is provisional until a stable snapshot; shared reads advance only the read watermark; a closed
 * (ended) conversation drops its badge and refuses delayed pushes without inventing a read receipt.
 */
class ReplyUnreadLedger(json: JsonObject = JsonObject(emptyMap())) {
    private data class Entry(
        var read: Long = 0, var latest: Long = 0, var count: Int = 0,
        val pending: MutableSet<String> = linkedSetOf(), var closed: Boolean = false, var settled: Long = 0,
    )
    private val entries = linkedMapOf<String, Entry>()

    init {
        val sessions = json.obj("sessions") ?: JsonObject(emptyMap())
        for ((id, value) in sessions) {
            val row = value as? JsonObject ?: continue
            val read = (row.long("read") ?: 0).coerceAtLeast(0)
            val latest = (row.long("latest") ?: 0).coerceAtLeast(0)
            entries[id] = Entry(
                read, latest, (row.int("count") ?: if (latest > read) 1 else 0).coerceAtLeast(0),
                row.arr("pending")?.strings()?.take(MAX_PENDING)?.toMutableSet() ?: linkedSetOf(),
                row.bool("closed") ?: false, (row.long("settled") ?: 0).coerceAtLeast(0),
            )
        }
    }

    /**
     * Applies a snapshot: [cursors] are the sessions' `reply_cursor` (null: none yet). [pruneMissing] is true
     * for a stable authorized snapshot (no ledger write raced the request); only such a snapshot drops absent
     * sessions, applies the server's [counts], closes [closedIds] and resolves cursorless pushes.
     */
    fun observe(cursors: Map<String, Long?>, pruneMissing: Boolean = true, counts: Map<String, Int> = emptyMap(), closedIds: Set<String> = emptySet()) {
        if (pruneMissing) entries.keys.retainAll(cursors.keys)
        for ((id, cursor) in cursors) {
            if (pruneMissing && id in closedIds) {
                entries.getOrPut(id) { Entry() }.let {
                    it.closed = true; it.count = 0; it.pending.clear()
                    it.latest = maxOf(it.latest, cursor ?: 0)
                }
                continue
            }
            if (entries[id]?.closed == true) {
                if (!pruneMissing) continue
                entries.getValue(id).closed = false
            }
            if (cursor != null && cursor >= 0) entries.getOrPut(id) { Entry() }.let {
                if (cursor > it.latest && cursor > it.read) it.count = maxOf(it.count, 1)
                it.latest = maxOf(it.latest, cursor)
                if (pruneMissing && id in counts) it.count = counts.getValue(id).coerceAtLeast(0)
                if (it.latest <= it.read) it.count = 0
                // A stable authorized snapshot resolves pushes from older servers/jobs that did not carry
                // their source event cursor.
                if (pruneMissing) it.pending.clear()
            }
        }
    }

    /** A reply push; true when the conversation is unread afterwards. */
    fun push(id: String, cursor: Long?, notificationId: String): Boolean {
        if (id.isBlank() || id.length > 256 || notificationId.isBlank() || notificationId.length > 256) return false
        val entry = entries.getOrPut(id) { Entry() }
        if (entry.closed) return false
        if (cursor != null && cursor > 0) {
            if (cursor <= entry.read) return false
            if (cursor > entry.latest) entry.count = (entry.count.toLong() + 1).coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
            entry.latest = maxOf(entry.latest, cursor)
        } else {
            if (entry.pending.size >= MAX_PENDING) entry.pending.remove(entry.pending.first())
            entry.pending.add(notificationId)
        }
        return entry.count > 0 || entry.pending.isNotEmpty()
    }

    /** The operator saw the conversation up to [cursor]. */
    fun read(id: String, cursor: Long) {
        if (cursor <= 0) return
        entries.getOrPut(id) { Entry() }.let {
            it.read = maxOf(it.read, cursor); it.latest = maxOf(it.latest, cursor)
            if (it.read >= it.latest) it.count = 0
            // Only a stable authorized snapshot can resolve a cursorless push: it may have arrived after the
            // reply currently visible in chat.
        }
    }

    /** Reads made on another device (the snapshot's `read_cursor`, a `read` push). */
    fun sharedReads(cursors: Map<String, Long>) {
        for ((id, cursor) in cursors) if (id.isNotBlank() && cursor > 0) {
            read(id, cursor)
            entries.getValue(id).let { it.settled = maxOf(it.settled, cursor) }
        }
    }

    /** The server acknowledged these submitted read cursors (`processed_read_cursors`). */
    fun settle(cursors: Map<String, Long>) {
        for ((id, cursor) in cursors) entries[id]?.let { it.settled = maxOf(it.settled, minOf(it.read, cursor)) }
    }

    fun hasPendingReads() = entries.values.any { it.read > it.settled }
    fun readCursor(id: String): Long = entries[id]?.read ?: 0
    fun unreadIds(): Set<String> = entries.filterValues { !it.closed && (it.count > 0 || it.pending.isNotEmpty()) }.keys.toSet()
    fun unreadReplyCount(id: String): Int = entries[id]?.let {
        if (it.closed) 0 else (it.count.toLong() + it.pending.size).coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
    } ?: 0

    /** At most 500 cursors (the server's limit): with [pendingOnly] the oldest unacknowledged, else the newest. */
    fun readCursors(pendingOnly: Boolean = false): Map<String, Long> {
        val eligible = entries.filterValues { it.read > 0 && (!pendingOnly || it.read > it.settled) }.toList()
        return (if (pendingOnly) eligible.take(MAX_CURSORS) else eligible.takeLast(MAX_CURSORS)).toMap().mapValues { it.value.read }
    }

    fun latestCursor(id: String): Long? = entries[id]?.latest?.takeIf { it > 0 }

    fun json(): JsonObject = buildJsonObject {
        put("sessions", buildJsonObject {
            for ((id, entry) in entries) put(id, buildJsonObject {
                put("read", entry.read); put("latest", entry.latest); put("count", entry.count)
                put("pending", JsonArray(entry.pending.map(::JsonPrimitive)))
                put("closed", entry.closed); put("settled", entry.settled)
            })
        })
    }

    companion object {
        const val MAX_PENDING = 200
        const val MAX_CURSORS = 500
    }
}

/** Unread replies as the UI reads them: count per session id (only unread sessions are present). */
data class UnreadSnapshot(val counts: Map<String, Int> = emptyMap()) {
    val ids: Set<String> get() = counts.keys
}

/**
 * The persisted ledger of the current pairing in the `unread-replies` preferences, in the 0.10.2 layout:
 * `scope` (sha256 of server and device id, [Connection.unreadScope]), `revision` (bumped on every write, so
 * a snapshot requested before a write is not treated as stable) and `state` (the [ReplyUnreadLedger] JSON).
 * Carried from 0.x `UnreadStore`; thread-safe, one instance per process.
 *
 * [currentScope] names the scope of the pairing that is stored right now; a shared read that arrives for
 * another pairing (a late push after re-pairing) is ignored.
 */
class UnreadLedger(private val prefs: KeyValueStore, private val currentScope: () -> String? = { null }) {
    private val lock = Any()
    private val state = MutableStateFlow(UnreadSnapshot())
    val snapshot: StateFlow<UnreadSnapshot> = state.asStateFlow()

    init { synchronized(lock) { publish(ledger()) } }

    /** Binds the ledger to [connection]; another pairing's state is wiped. */
    fun activate(connection: Connection) = synchronized(lock) {
        val scope = connection.unreadScope
        if (prefs.getString(SCOPE_KEY) != scope) {
            val next = prefs.getLong(REVISION_KEY, 0) + 1
            check(prefs.edit { clear(); putString(SCOPE_KEY, scope); putLong(REVISION_KEY, next) }) { "unread state not saved" }
        }
        publish(ledger())
    }

    fun revision(): Long = synchronized(lock) { prefs.getLong(REVISION_KEY, 0) }

    /**
     * Applies an agents snapshot requested at [expectedRevision] (null: treat as stable). Returns whether it
     * was stable; an unstable result asks the caller to refresh again. [processed] is the server's
     * `processed_read_cursors` echo.
     */
    fun observeReplies(agents: List<AgentSession>, expectedRevision: Long? = null, processed: Map<String, Long>? = null): Boolean = synchronized(lock) {
        val rows = agents.filter { it.id.isNotBlank() }
        val cursors = rows.associate { it.id to it.replyCursor?.coerceAtLeast(0) }
        val stable = expectedRevision == null || expectedRevision == prefs.getLong(REVISION_KEY, 0)
        val counts = rows.filter { it.unreadReplyCount != null }.associate { it.id to it.unreadReplyCount!!.coerceAtLeast(0) }
        val closedIds = rows.filter(::isEnded).map { it.id }.toSet()
        val ledger = ledger()
        // Shared receipts advance only the read watermark. They never consume a newer local reply or let an
        // old snapshot lower a device's position.
        if (processed != null) ledger.settle(processed)
        ledger.sharedReads(rows.associate { it.id to (it.readCursor ?: 0) })
        ledger.observe(cursors, pruneMissing = stable, counts = counts, closedIds = closedIds)
        save(ledger)
        stable
    }

    /** A read made elsewhere, for the pairing of [connection]; false when that pairing is no longer current. */
    fun observeSharedRead(connection: Connection, sessionId: String, cursor: Long): Boolean = synchronized(lock) {
        val expected = connection.unreadScope
        if (prefs.getString(SCOPE_KEY) != expected || currentScope() != expected) return@synchronized false
        val ledger = ledger(); ledger.sharedReads(mapOf(sessionId to cursor)); save(ledger); true
    }

    fun observePush(sessionId: String, eventCursor: Long?, notificationId: String): Boolean = synchronized(lock) {
        val ledger = ledger(); val unread = ledger.push(sessionId, eventCursor, notificationId); save(ledger); unread
    }

    fun markRead(sessionId: String, replyCursor: Long) = synchronized(lock) {
        val ledger = ledger(); ledger.read(sessionId, replyCursor); save(ledger)
    }

    fun unreadIds(): Set<String> = synchronized(lock) { ledger().unreadIds() }
    fun unreadReplyCount(sessionId: String): Int = synchronized(lock) { ledger().unreadReplyCount(sessionId) }
    fun readCursor(id: String): Long = synchronized(lock) { ledger().readCursor(id) }
    fun hasPendingReads(): Boolean = synchronized(lock) { ledger().hasPendingReads() }
    fun readCursors(pendingOnly: Boolean = false): Map<String, Long> = synchronized(lock) { ledger().readCursors(pendingOnly) }
    fun latestCursor(sessionId: String): Long? = synchronized(lock) { ledger().latestCursor(sessionId) }

    /** Sign-out: everything goes; the revision still advances, fencing snapshots requested before. */
    fun clear() = synchronized(lock) {
        val next = prefs.getLong(REVISION_KEY, 0) + 1
        check(prefs.edit { clear(); putLong(REVISION_KEY, next) }) { "unread state not cleared" }
        publish(ReplyUnreadLedger())
    }

    private fun ledger() = ReplyUnreadLedger(
        runCatching { AppJson.parseToJsonElement(prefs.getString(STATE_KEY) ?: "{}") as? JsonObject }.getOrNull() ?: JsonObject(emptyMap()))

    private fun save(ledger: ReplyUnreadLedger) {
        val value = ledger.json().toString()
        if ((prefs.getString(STATE_KEY) ?: "{}") != value) {
            check(prefs.edit { putString(STATE_KEY, value); putLong(REVISION_KEY, prefs.getLong(REVISION_KEY, 0) + 1) }) { "unread state not saved" }
        }
        publish(ledger)
    }

    private fun publish(ledger: ReplyUnreadLedger) {
        state.value = UnreadSnapshot(ledger.unreadIds().associateWith(ledger::unreadReplyCount))
    }

    companion object {
        const val PREFERENCES = "unread-replies"
        const val SCOPE_KEY = "scope"
        const val REVISION_KEY = "revision"
        const val STATE_KEY = "state"
    }
}

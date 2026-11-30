package io.uggs.orchestrator.push

import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.store.KeyValueStore
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

/**
 * What the push layer remembers between deliveries, per pairing (`scope`): push ids already handled
 * (dedupe, the newest [MAX_SEEN]), the newest reply cursor that alerted per chat (a late or repeated push
 * never alerts twice, carried from 0.x `push-seen`), resolution tombstones (FCM does not keep order: an
 * approval push that arrives after its `resolved` must not post), the reply-notification policy, and the
 * outbox entries notification actions created (a definitive failure is told by a "Not sent" notification).
 *
 * Never message text, tokens or server addresses. One JSON document in the `push-journal` preferences;
 * thread-safe. Another scope's document is replaced on first use.
 */
class PushJournal(private val store: KeyValueStore, private val now: () -> Long = System::currentTimeMillis) {
    private val lock = Any()

    private data class State(
        val scope: String,
        val seen: LinkedHashSet<String> = linkedSetOf(),
        val delivered: LinkedHashMap<String, Long> = linkedMapOf(),
        val resolved: LinkedHashMap<String, Long> = linkedMapOf(),
        val ops: LinkedHashMap<String, String> = linkedMapOf(),
        var repliesEnabled: Boolean = true,
    )

    private fun read(scope: String): State {
        val json = runCatching { AppJson.parseToJsonElement(store.getString(KEY) ?: "{}") as? JsonObject }.getOrNull()
        if (json == null || (json["scope"] as? JsonPrimitive)?.content != scope) return State(scope)
        fun strings(name: String) = (json[name] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.content }.orEmpty()
        fun longs(name: String) = (json[name] as? JsonObject)?.mapNotNull { (k, v) -> (v as? JsonPrimitive)?.longOrNull?.let { k to it } }.orEmpty()
        fun texts(name: String) = (json[name] as? JsonObject)?.mapNotNull { (k, v) -> (v as? JsonPrimitive)?.content?.let { k to it } }.orEmpty()
        return State(
            scope,
            LinkedHashSet(strings("seen")), LinkedHashMap(longs("delivered").toMap()), LinkedHashMap(longs("resolved").toMap()),
            LinkedHashMap(texts("ops").toMap()), (json["replies_enabled"] as? JsonPrimitive)?.content?.toBooleanStrictOrNull() ?: true,
        )
    }

    private fun write(state: State) {
        trim(state.seen, MAX_SEEN); trim(state.delivered, MAX_SEEN); trim(state.resolved, MAX_RESOLVED); trim(state.ops, MAX_OPS)
        val cutoff = now() - RESOLVED_TTL_MS
        state.resolved.entries.removeIf { it.value < cutoff }
        val json = buildJsonObject {
            put("scope", state.scope)
            put("seen", JsonArray(state.seen.map(::JsonPrimitive)))
            put("delivered", JsonObject(state.delivered.mapValues { JsonPrimitive(it.value) }))
            put("resolved", JsonObject(state.resolved.mapValues { JsonPrimitive(it.value) }))
            put("ops", JsonObject(state.ops.mapValues { JsonPrimitive(it.value) }))
            put("replies_enabled", state.repliesEnabled)
        }
        store.edit { putString(KEY, json.toString()) }
    }

    private fun <T> update(scope: String, block: State.() -> T): T = synchronized(lock) {
        val state = read(scope); val result = state.block(); write(state); result
    }

    private fun <T> query(scope: String, block: State.() -> T): T = synchronized(lock) { read(scope).block() }

    fun seen(scope: String, pushId: String): Boolean = query(scope) { pushId in seen }

    /** Records [pushId] as handled; with [cursor], the reply cursor that alerted for [target]. */
    fun remember(scope: String, pushId: String, target: String? = null, cursor: Long? = null) = update(scope) {
        seen.remove(pushId); seen.add(pushId)
        if (target != null && cursor != null) { delivered.remove(target); delivered[target] = cursor }
    }

    fun deliveredCursor(scope: String, target: String): Long = query(scope) { delivered[target] ?: 0 }

    /** A `resolved` push or a local decision: the item's notifications go, late pushes for it post nothing. */
    fun resolve(scope: String, item: String) = update(scope) { resolved.remove(item); resolved[item] = now() }
    fun resolved(scope: String): Set<String> = query(scope) { val cutoff = now() - RESOLVED_TTL_MS; resolved.filterValues { it >= cutoff }.keys }
    fun isResolved(scope: String, item: String): Boolean = query(scope) { (resolved[item] ?: return@query false) >= now() - RESOLVED_TTL_MS }

    fun repliesEnabled(scope: String): Boolean = query(scope) { repliesEnabled }
    /** Returns true when the value changed. */
    fun setRepliesEnabled(scope: String, enabled: Boolean): Boolean = update(scope) { (repliesEnabled != enabled).also { repliesEnabled = enabled } }

    /** An outbox entry a notification action created, with the conversation title for a "Not sent" notice. */
    fun trackOp(scope: String, entryId: String, title: String) = update(scope) { ops.remove(entryId); ops[entryId] = title.take(200) }
    fun trackedOps(scope: String): Map<String, String> = query(scope) { LinkedHashMap(ops) }
    fun forgetOps(scope: String, entryIds: Collection<String>) { if (entryIds.isNotEmpty()) update(scope) { entryIds.forEach(ops::remove) } }

    fun clear() = synchronized(lock) { store.edit { remove(KEY) } }

    private fun <K> trim(set: LinkedHashSet<K>, max: Int) { while (set.size > max) set.remove(set.first()) }
    private fun <K, V> trim(map: LinkedHashMap<K, V>, max: Int) { while (map.size > max) map.remove(map.keys.first()) }

    companion object {
        const val PREFERENCES = "push-journal"
        const val KEY = "journal"
        const val MAX_SEEN = 200
        const val MAX_RESOLVED = 300
        const val MAX_OPS = 100
        /** Resolution tombstones outlive any retry of the original push (the server keeps a job at most a day). */
        const val RESOLVED_TTL_MS = 48 * 3_600_000L
    }
}

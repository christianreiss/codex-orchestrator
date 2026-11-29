package io.uggs.orchestrator.data.outbox

import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.FailureKind
import io.uggs.orchestrator.core.store.BlobWriter
import io.uggs.orchestrator.core.time.Clock
import io.uggs.orchestrator.domain.FailedSendInfo
import io.uggs.orchestrator.domain.LocalSend
import io.uggs.orchestrator.core.time.epochMillis
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonObject

/** Schedules background delivery (AN5: a unique `OutboxWorker`); the default does nothing. */
fun interface OutboxScheduler {
    fun schedule()
    companion object { val None = OutboxScheduler {} }
}

/** A write the server confirmed, with its response body (the message view, room event, …). */
data class Delivered(val entry: OutboxEntry, val response: JsonObject)

/** What one background drain achieved (AN5's worker maps it to `Result.success()` / `retry()`). */
enum class DrainOutcome {
    /** Nothing deliverable is left (empty, or only definitive failures that wait for the operator). */
    Done,
    /** Transient failures remain; try again with backoff. */
    Retry,
    /** A 401 put the outbox on hold until the session is re-verified or ended. */
    HeldForSession,
}

/**
 * Every operator write that must not be lost (PLAN §2.5): direct and room sends, answers, withdraws,
 * starts, the sign-out revoke and the feedback report. Entries are persisted in the 0.10.2 outbox file
 * before the first request, and each retry POSTs the frozen body with the same id.
 *
 * In the foreground the owner calls [enqueue] (which attempts at once) and [pump] after each refresh;
 * in the background [drain] runs from the worker. All outbox mutations are serialised by one lock; only
 * one request per entry is ever in flight, and per conversation only the oldest entry is sent, so
 * messages keep their order.
 */
class OutboxRepository(
    private val outbox: ChatOutbox,
    private val writer: BlobWriter,
    /** The API of the current session, null while unpaired. */
    private val api: () -> ApiClient?,
    private val clock: Clock,
    private val scheduler: OutboxScheduler = OutboxScheduler.None,
) {
    private val lock = Mutex()
    private val inFlightIds = MutableStateFlow<Set<String>>(emptySet())
    val inFlight: StateFlow<Set<String>> = inFlightIds.asStateFlow()
    val snapshot: StateFlow<OutboxSnapshot> get() = outbox.snapshot
    private val deliveredEvents = MutableSharedFlow<Delivered>(extraBufferCapacity = 64)
    /** Confirmed writes, for the repositories that show them (a bubble turns into the server's message). */
    val delivered: SharedFlow<Delivered> = deliveredEvents.asSharedFlow()
    private val held = MutableStateFlow(false)
    /** True after a 401: nothing is sent until [resumeAfterSession] (the session was re-verified) or [clear]. */
    val heldForSession: StateFlow<Boolean> = held.asStateFlow()
    private var restoredOwner: String? = null

    init { outbox.onChange = { writer.persist(outbox.json()) } }

    /** Binds the outbox to [owner] and merges its saved blob once (0.x `OutboxHub.bind`). Blank: unpaired. */
    suspend fun restore(owner: String) = lock.withLock {
        if (restoredOwner == owner) return@withLock
        if (outbox.owner != owner) outbox.reset(owner)
        writer.flush()
        if (owner.isBlank()) { writer.discard(); restoredOwner = owner; return@withLock }
        val wipes = outbox.wipes
        val saved = writer.read()
        if (outbox.owner == owner && outbox.wipes == wipes) outbox.restore(owner, saved)
        restoredOwner = owner
        if (outbox.entries.any { !it.failed }) scheduler.schedule()
    }

    /** Persists [entry] (before any request) and, when [attempt], sends it now. */
    suspend fun enqueue(entry: OutboxEntry, attempt: Boolean = true): OutboxResult? {
        lock.withLock { outbox.enqueue(entry) }
        writer.flush()
        return if (attempt) attempt(entry.id) else { scheduler.schedule(); null }
    }

    /**
     * One attempt of entry [id]; null when it is unknown, already in flight, held, not yet its turn, or there
     * is no session. Per conversation only the oldest unconfirmed entry is sent, so a newer message never
     * overtakes an older one that is in flight or waiting for its backoff; once the oldest is confirmed or
     * refused for good, the next one goes out. A definitive rejection marks the entry failed (shown as
     * "Not sent"); a transient one schedules a retry.
     */
    suspend fun attempt(id: String): OutboxResult? {
        val conversation = lock.withLock { outbox.entry(id)?.conversation } ?: return null
        var result = send(id) ?: return null
        val first = result
        // The conversation's next entry may go now, unless this one still blocks it (transient failure, hold).
        while (result is OutboxResult.Accepted || (result as OutboxResult.Rejected).kind == FailureKind.Definitive) {
            val next = lock.withLock { nextDue(conversation) } ?: break
            result = send(next) ?: break
        }
        return first
    }

    /**
     * A user action on [target] (a new send, a repeated tap): the conversation's older unconfirmed entries
     * go first and now, ignoring their backoff (0.x: the composer retried the oldest send before a new one),
     * then [target]. Stops at the first entry that still blocks the conversation (in flight, held, or a
     * transient failure). Definitively failed entries are skipped; they wait for Retry or Discard.
     * Returns the attempt of [target], null when it was not attempted.
     */
    suspend fun sendInOrder(conversation: String, target: String): OutboxResult? {
        while (true) {
            val head = lock.withLock { head(conversation) } ?: return null
            val result = send(head.id) ?: return null
            if (head.id == target) return result
            if (result is OutboxResult.Rejected && result.kind != FailureKind.Definitive) return null
        }
    }

    /** The due, idle head of [conversation], if any. */
    private fun nextDue(conversation: String): String? {
        val head = head(conversation) ?: return null
        return head.id.takeIf { it !in inFlightIds.value && head.nextAttemptAt <= clock.elapsed() && !held.value }
    }

    private fun head(conversation: String): OutboxEntry? = outbox.entries.firstOrNull { !it.failed && it.conversation == conversation }

    private suspend fun send(id: String): OutboxResult? {
        val entry = lock.withLock {
            val e = outbox.entry(id) ?: return null
            if (held.value || id in inFlightIds.value || head(e.conversation)?.id != id) return null
            inFlightIds.update { it + id }
            e
        }
        try {
            writer.flush()
            val client = api() ?: return null
            val result = when (val answer = client.postRaw(entry.path, entry.body, JsonObject.serializer(), idempotencyKey = entry.id)) {
                is ApiResult.Ok -> OutboxResult.Accepted(answer.value)
                is ApiResult.Err -> OutboxResult.Rejected(answer.error)
            }
            lock.withLock {
                when (result) {
                    is OutboxResult.Accepted -> outbox.remove(entry.id)
                    is OutboxResult.Rejected -> {
                        outbox.update(entry.id) { it.afterFailure(result, clock.elapsed(), ::describe) }
                        if (result.kind == FailureKind.HoldForSession) held.value = true
                    }
                }
            }
            when (result) {
                is OutboxResult.Accepted -> deliveredEvents.emit(Delivered(entry, result.response))
                is OutboxResult.Rejected -> if (result.kind == FailureKind.Transient) scheduler.schedule()
            }
            return result
        } finally { inFlightIds.update { it - id } }
    }

    /**
     * Sends, per conversation, the oldest unconfirmed entry whose backoff is due and that [canSend] allows
     * (an offline agent's sends wait). Returns the monotonic time of the next due retry, or null.
     */
    suspend fun pump(canSend: (OutboxEntry) -> Boolean = { true }): Long? {
        val now = clock.elapsed()
        val due = lock.withLock {
            if (held.value) return null
            outbox.entries.filter { !it.failed }.groupBy { it.conversation }.values.map { it.first() }
                .filter { it.id !in inFlightIds.value && it.nextAttemptAt <= now && canSend(it) }
        }
        // One head per conversation and pass: the next entry waits for the next pump, which re-checks [canSend].
        for (entry in due) send(entry.id)
        return lock.withLock { outbox.entries.filter { !it.failed && it.nextAttemptAt > clock.elapsed() }.minOfOrNull { it.nextAttemptAt } }
    }

    /** The worker's loop: pumps until nothing is due; transient failures ask for another run. */
    suspend fun drain(): DrainOutcome {
        retryNow() // Under the lock: the outbox is not thread-safe, and the worker runs off the main thread.
        repeat(MAX_DRAIN_ROUNDS) {
            pump()
            if (held.value) return DrainOutcome.HeldForSession
            val pending = lock.withLock { outbox.entries.filter { !it.failed } }
            if (pending.isEmpty()) return DrainOutcome.Done
            if (pending.all { it.nextAttemptAt > clock.elapsed() }) return DrainOutcome.Retry
        }
        return DrainOutcome.Retry
    }

    /** Connectivity returned: every automatic retry is due now. */
    suspend fun retryNow() = lock.withLock { outbox.retryNow() }

    /** An explicit "Retry now" of a failed or waiting entry: the same id and body. */
    suspend fun retry(id: String): OutboxResult? {
        lock.withLock { outbox.update(id) { it.copy(failed = false, error = null, nextAttemptAt = 0) } }
        return attempt(id)
    }

    /** Drops a definitively failed entry ("Discard"); returns it so its text can go back to the composer. */
    suspend fun discard(id: String): OutboxEntry? = lock.withLock {
        val entry = outbox.entry(id)?.takeIf { it.failed && it.id !in inFlightIds.value } ?: return@withLock null
        outbox.remove(id); entry
    }

    /** The session was re-verified after a 401: deliveries continue. */
    fun resumeAfterSession() { held.value = false }

    fun draft(key: String?): ChatDraft? = outbox.draft(key)
    suspend fun setDraft(key: String, text: String, replyTo: String?) = lock.withLock { outbox.setDraft(key, text, replyTo) }

    /** Drops the entries (and with [drafts] the drafts) of matching conversations, e.g. after a permission loss. */
    suspend fun clearWhere(drafts: Boolean = true, match: (String) -> Boolean) = lock.withLock { outbox.clearWhere(drafts, match) }

    /** Sign-out: everything goes, and the file is deleted. */
    suspend fun clear() = lock.withLock { outbox.clear(); held.value = false; restoredOwner = null; writer.discard() }

    suspend fun flush() = writer.flush()

    /** The local delivery side of [entry] for [io.uggs.orchestrator.domain.mergeDelivery]. */
    fun localSend(entry: OutboxEntry): LocalSend = when {
        entry.failed -> LocalSend.Rejected(entry.error)
        entry.id in inFlightIds.value -> LocalSend.InFlight
        entry.attempts > 0 -> LocalSend.Retrying(entry.attempts, entry.nextAttemptAt.takeIf { it > 0 }?.let { clock.now() + (it - clock.elapsed()) })
        else -> LocalSend.InFlight
    }

    /**
     * Conversation writes refused for good, for the inbox's "Needs you" ("Not sent to X"). Feedback and
     * sign-out ops have no conversation and are shown where they were made.
     */
    fun failedSends(snapshot: OutboxSnapshot = outbox.snapshot.value): List<FailedSendInfo> = snapshot.entries
        .filter { it.failed && it.op in CONVERSATION_OPS }
        .map { FailedSendInfo(it.id, it.conversation, it.error, epochMillis(it.createdAt)) }

    private fun describe(error: AppError): String = error.errorCode ?: error::class.simpleName ?: "error"

    companion object {
        const val MAX_DRAIN_ROUNDS = 20
        val CONVERSATION_OPS = setOf(OutboxOps.SEND, OutboxOps.ROOM_SEND, OutboxOps.ANSWER, OutboxOps.WITHDRAW)

        /** A new entry with a body built from [body]; [id] is its idempotency id (also inside the body). */
        fun <T> entry(id: String, conversation: String, path: String, body: T, serializer: kotlinx.serialization.SerializationStrategy<T>, type: String?, createdAt: String): OutboxEntry =
            OutboxEntry(id, conversation, path, AppJson.encodeToString(serializer, body), createdAt, type = type)
    }
}

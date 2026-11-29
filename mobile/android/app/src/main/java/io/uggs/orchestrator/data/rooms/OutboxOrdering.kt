package io.uggs.orchestrator.data.rooms

import io.uggs.orchestrator.data.outbox.OutboxRepository
import io.uggs.orchestrator.data.outbox.OutboxResult

/**
 * Attempts the unconfirmed entries of [conversation] oldest first, up to and including [target], and stops
 * at the first rejection: a send made while an older one waits for its backoff goes after it, so messages
 * keep their order (0.x: the composer retried the oldest send before a new one). Definitively failed
 * entries are skipped (they wait for Retry or Discard). Returns the attempt of [target], null when it was
 * not attempted.
 *
 * Shared by the room and transcript repositories; it belongs in `OutboxRepository` once that file is open
 * for changes.
 */
internal suspend fun OutboxRepository.deliverInOrder(conversation: String, target: String): OutboxResult? {
    val tried = mutableSetOf<String>()
    while (true) {
        val next = snapshot.value.entries(conversation).firstOrNull { !it.failed && it.id !in tried && it.id !in inFlight.value } ?: return null
        tried += next.id
        val attempt = attempt(next.id) ?: return null
        if (next.id == target) return attempt
        if (attempt is OutboxResult.Rejected) return null
    }
}

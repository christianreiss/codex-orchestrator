package io.uggs.orchestrator.data

import io.uggs.orchestrator.core.model.FeedbackRequest
import io.uggs.orchestrator.core.network.Endpoints
import io.uggs.orchestrator.core.network.Idempotency
import io.uggs.orchestrator.data.outbox.OutboxEntry
import io.uggs.orchestrator.data.outbox.OutboxOps
import io.uggs.orchestrator.data.outbox.OutboxRepository
import io.uggs.orchestrator.data.outbox.OutboxResult
import java.time.Instant

/**
 * "Report a problem" (`POST /feedback`, `feedback_protocol` 1). The report is an outbox op: its
 * `client_request_id` is created once and survives restarts, so a report sent offline arrives exactly once.
 */
class FeedbackRepository(private val outbox: OutboxRepository, private val now: () -> Long) {
    suspend fun report(type: String, title: String, description: String, component: String? = null, priority: String? = null): OutboxResult? {
        val id = Idempotency.newKey()
        val body = FeedbackRequest(id, type, title.trim(), description.trim(), component, priority)
        val entry: OutboxEntry = OutboxRepository.entry(id, CONVERSATION_PREFIX + id, Endpoints.FEEDBACK, body, FeedbackRequest.serializer(),
            OutboxOps.FEEDBACK, Instant.ofEpochMilli(now()).toString())
        return outbox.enqueue(entry)
    }

    companion object {
        /** Pseudo conversation key of a feedback op; never a real conversation, so inbox rows skip it. */
        const val CONVERSATION_PREFIX = "feedback:"
    }
}

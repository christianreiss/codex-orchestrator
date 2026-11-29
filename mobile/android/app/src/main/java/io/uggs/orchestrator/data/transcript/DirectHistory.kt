package io.uggs.orchestrator.data.transcript

import io.uggs.orchestrator.core.model.EventsPage
import io.uggs.orchestrator.core.model.MessageDelivery
import io.uggs.orchestrator.core.model.TranscriptEvent
import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.network.Endpoints
import io.uggs.orchestrator.core.network.getOrThrow

/** The server's page size of `/agents/:id/events`; a full page means more may follow. */
const val EVENTS_PAGE_SIZE = 250

/** Loaded transcript events (by cursor), the cursor they are current to, and the S6 deliveries seen. */
data class LoadedHistory(val events: List<TranscriptEvent>, val cursor: Long, val deliveries: List<MessageDelivery>)

/**
 * Loads a direct (Portal) transcript on top of what is already shown (carried from 0.x `loadDirectHistory`):
 * [loaded] with [loadedCursor], tail-first when nothing was loaded yet. [expectedReply] is the agent's
 * `reply_cursor` (null while the agent card is unknown: neither check runs): a reply the overview advertises
 * is always fetched, even when progress filled the tail, and cached replies past it mean the server lost
 * history (retention, restore), so the transcript reloads from its tail.
 * Throws [io.uggs.orchestrator.core.network.AppException] on a failed request.
 */
suspend fun loadDirectHistory(client: ApiClient, id: String, expectedReply: Long?, loaded: List<TranscriptEvent>, loadedCursor: Long, eventsLoaded: Boolean): LoadedHistory {
    var result = loaded
    var cursor = maxOf(loadedCursor, result.maxOfOrNull { it.cursor } ?: 0)
    var tail = !eventsLoaded
    val deliveries = mutableListOf<MessageDelivery>()
    // Retention or a restored server may have removed previously cached replies.
    if (expectedReply != null && expectedReply < (result.filter { it.type == "assistant_message" }.maxOfOrNull { it.cursor } ?: 0)) {
        result = emptyList(); cursor = 0; tail = true
    }
    do {
        val page = client.get(Endpoints.events(id, after = cursor, tail = tail), EventsPage.serializer()).getOrThrow()
        result = mergeChatEvents(result, page.events)
        page.deliveries?.let(deliveries::addAll)
        val next = page.nextCursor ?: cursor
        val advanced = next > cursor
        cursor = maxOf(cursor, next, page.events.maxOfOrNull { it.cursor } ?: 0)
        if (!advanced || page.events.size < EVENTS_PAGE_SIZE) break
        tail = false
    } while (true)
    // Progress can fill the tail without any visible chat message. Load the exact last reply advertised
    // by the authorized overview in that case, rather than acknowledging a cursor whose text was never seen.
    if (expectedReply != null && expectedReply > 0 && result.none { it.type == "assistant_message" && it.cursor >= expectedReply }) {
        val page = client.get(Endpoints.events(id, after = expectedReply - 1), EventsPage.serializer()).getOrThrow()
        result = mergeChatEvents(result, page.events)
        page.deliveries?.let(deliveries::addAll)
        cursor = maxOf(cursor, page.nextCursor ?: 0, result.maxOfOrNull { it.cursor } ?: 0)
    }
    return LoadedHistory(result, cursor, deliveries)
}

package io.uggs.orchestrator.data.outbox

import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.TranscriptEvent
import io.uggs.orchestrator.domain.DeliveryKind
import io.uggs.orchestrator.domain.LocalSend
import io.uggs.orchestrator.domain.deliveryIndex
import io.uggs.orchestrator.domain.mergeDelivery
import io.uggs.orchestrator.domain.receiptIndex
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 0.x PendingChat kept local send feedback apart from server cursors and receipts. In 1.0 the pending
 * bubble is the outbox entry itself; these are the same two rules against the new pieces.
 */
class PendingChatTest {
    private fun event(json: String) = AppJson.decodeFromString(TranscriptEvent.serializer(), json)

    @Test fun outgoingMessageExistsBeforeAnyServerResponse() = runBlocking {
        OutboxHarness().use { h ->
            h.repository.restore(h.owner)
            h.repository.enqueue(h.send("c-1", text = "Hello"), attempt = false)
            val entry = h.repository.snapshot.value.entries.single()
            assertEquals("Hello", (AppJson.parseToJsonElement(entry.body) as kotlinx.serialization.json.JsonObject)["content"].toString().trim('"'))
            fun shown(linkLive: Boolean) = mergeDelivery(null, entry.id, emptyMap(), h.repository.localSend(entry), emptyMap(), null, false, linkLive)?.kind
            assertEquals(DeliveryKind.Sending, shown(true))
            assertEquals("sends when online", DeliveryKind.Offline, shown(false))

            h.server.enqueue(MockResponse().setResponseCode(503).setBody("{}"))
            h.repository.attempt(entry.id)
            val retrying = h.repository.snapshot.value.entries.single()
            assertTrue(h.repository.localSend(retrying) is LocalSend.Retrying)
            assertEquals("not confirmed, retrying", DeliveryKind.NotSentRetrying,
                mergeDelivery(null, retrying.id, emptyMap(), h.repository.localSend(retrying), emptyMap(), null, false, true)?.kind)
            h.server.enqueue(MockResponse().setResponseCode(422).setBody("""{"status":"error","code":"validation_failed"}"""))
            h.repository.retry(entry.id)
            val failed = h.repository.snapshot.value.entries.single()
            assertEquals(DeliveryKind.NotSent, mergeDelivery(null, failed.id, emptyMap(), h.repository.localSend(failed), emptyMap(), null, false, true)?.kind)
        }
    }

    @Test fun reconciliationUsesConfirmedMessageIdentityNeverTextOrReceiptAlone() {
        // Another own message with the same text is not ours: the bubble keeps its local state.
        val other = event("""{"cursor":10,"type":"user_message","payload":{"message_id":"other","client_message_id":"c-9","text":"Hello",
            "delivery":{"state":"delivered","updated_at":"2026-11-29T10:00:00Z"}}}""")
        val server = deliveryIndex(listOf(other), null)
        assertEquals(DeliveryKind.Sending, mergeDelivery(null, "c-1", server, LocalSend.InFlight, receiptIndex(listOf(other)), null, false, true)?.kind)
        // The server's message carries our client id: from now on its state is shown.
        val ours = event("""{"cursor":11,"type":"user_message","payload":{"message_id":"server","client_message_id":"c-1","text":"Hello",
            "delivery":{"state":"queued","updated_at":"2026-11-29T10:00:01Z"}}}""")
        assertEquals(DeliveryKind.Queued, mergeDelivery(null, "c-1", deliveryIndex(listOf(other, ours), null), LocalSend.InFlight, emptyMap(), null, false, true)?.kind)
        // A receipt alone (older server) confirms only by the server message id, never by our client id.
        val accepted = event("""{"type":"message_accepted","payload":{"message_id":"server"}}""")
        assertEquals(DeliveryKind.Delivered, mergeDelivery("server", "c-1", emptyMap(), null, receiptIndex(listOf(accepted)), null, false, true)?.kind)
        assertEquals(DeliveryKind.Sending, mergeDelivery(null, "c-1", emptyMap(), LocalSend.InFlight, receiptIndex(listOf(accepted)), null, false, true)?.kind)
    }
}

package io.uggs.orchestrator.domain

import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Delivery
import io.uggs.orchestrator.core.model.DeliveryState
import io.uggs.orchestrator.core.model.EventsPage
import io.uggs.orchestrator.domain.Fixtures.agent
import io.uggs.orchestrator.domain.Fixtures.at
import io.uggs.orchestrator.domain.Fixtures.event
import io.uggs.orchestrator.domain.Fixtures.now
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 0.x DeliveryTest (the receipt fallback) plus the S6 server delivery and the local outbox states. */
class DeliveryMergeTest {
    private fun receipt(type: String, id: String? = "one", extra: String = "") =
        event("""{"type":"$type","payload":{"message_id":${id?.let { "\"$it\"" } ?: "null"}$extra}}""")
    private val active = agent("""{"id":"a","presence":"working","active_turn_id":"one"}""")
    private val holding = agent("""{"id":"a","presence":"working","active_turn_id":"one","receiver":{"failure":null,"sources":[{"source":"portal"}]}}""")

    private fun kind(
        receipts: Map<String, String> = emptyMap(),
        agent: io.uggs.orchestrator.core.model.AgentSession? = active,
        fresh: Boolean = true,
        messageId: String? = "one",
    ) = mergeDelivery(messageId, null, emptyMap(), null, receipts, agent, fresh, linkLive = true)?.kind

    // ---- Carried (DeliveryTest) ----

    @Test fun acceptanceIsNotReadingAndUnrelatedRepliesDoNotFinishWork() {
        assertEquals(DeliveryKind.Queued, kind())
        // A working agent whose receiver holds messages: the message waits for the agent.
        assertEquals(DeliveryKind.Waiting, kind(agent = holding))
        val withdrawn = receipt("message_canceled", extra = ""","canceled_by":"operator"""")
        assertEquals(DeliveryKind.Withdrawn, kind(receiptIndex(listOf(withdrawn)), holding))
        val receipts = receiptIndex(listOf(receipt("message_accepted"), receipt("assistant_message", "other")))
        assertEquals(DeliveryKind.Delivered, kind(receipts))
        assertNull(kind(receipts, messageId = null))
    }

    @Test fun workingNeedsAnExplicitReceiptAndTheSameFreshTurn() {
        val receipts = receiptIndex(listOf(receipt("message_processing"), receipt("message_read"), receipt("message_accepted")))
        assertEquals(DeliveryKind.Working, kind(receipts))
        assertEquals(DeliveryKind.Read, kind(receipts, fresh = false))
        assertEquals(DeliveryKind.Read, kind(receipts, agent("""{"id":"a","presence":"working","active_turn_id":"other"}""")))
    }

    @Test fun repliesAndReadingAreDurableDespiteLateTransportEvents() {
        val receipts = receiptIndex(listOf(receipt("assistant_message"), receipt("message_processing"), receipt("message_canceled")))
        assertEquals(DeliveryKind.Replied, kind(receipts, fresh = false))
        assertEquals(DeliveryKind.Read, kind(receiptIndex(listOf(receipt("message_read"))), null, false))
        assertEquals("never picked up", DeliveryKind.Failed, kind(receiptIndex(listOf(receipt("message_canceled"))), null, true))
        assertEquals(DeliveryKind.Failed, kind(receiptIndex(listOf(receipt("failed"))), null, true))
    }

    // ---- S6 server delivery ----

    @Test fun serverDeliveryWinsAndIsFoundByMessageOrClientId() {
        val page = AppJson.decodeFromString(EventsPage.serializer(), """{"events":[
            {"cursor":1,"type":"user_message","payload":{"message_id":"m1","client_message_id":"c1","text":"hi",
              "delivery":{"state":"delivered","accepted_at":"${at(now - 5_000)}","updated_at":"${at(now - 5_000)}"}}},
            {"cursor":2,"type":"message_read","payload":{"message_id":"m1"}}],
            "next_cursor":2,
            "deliveries":[{"client_message_id":"c2","delivery":{"state":"read","read_at":"${at(now - 1_000)}","updated_at":"${at(now - 1_000)}"}}]}""")
        val server = deliveryIndex(page.events, page.deliveries)
        val receipts = receiptIndex(page.events)
        // The server state wins over the receipt that already says "read" for m1.
        val first = mergeDelivery("m1", "c1", server, null, receipts, active, true, true)!!
        assertEquals(DeliveryKind.Delivered, first.kind)
        assertEquals(now - 5_000, first.since)
        assertEquals(DeliveryKind.Delivered, mergeDelivery(null, "c1", server, null, emptyMap(), null, false, true)?.kind)
        // A bubble still in the outbox is shown by the server's state once the server has it.
        val local = mergeDelivery(null, "c2", server, LocalSend.InFlight, emptyMap(), null, false, false)!!
        assertEquals(DeliveryKind.Read, local.kind)
        assertEquals(now - 1_000, local.since)
    }

    @Test fun theNewestUpdateWinsBetweenEmbeddedAndPageDeliveries() {
        fun embedded(state: String, updated: Long) =
            event("""{"type":"user_message","payload":{"message_id":"m","delivery":{"state":"$state","updated_at":"${at(updated)}"}}}""")
        fun listed(state: String, updated: Long) = AppJson.decodeFromString(EventsPage.serializer(),
            """{"deliveries":[{"message_id":"m","delivery":{"state":"$state","updated_at":"${at(updated)}","replied_at":"${at(updated)}"}}]}""").deliveries!!
        assertEquals(DeliveryState.Replied, deliveryIndex(listOf(embedded("queued", now - 9_000)), listed("replied", now))["m"]?.state)
        assertEquals(DeliveryState.Working, deliveryIndex(listOf(embedded("working", now)), listed("queued", now - 9_000))["m"]?.state)
        assertEquals("ties go to the page's list", DeliveryState.Replied, deliveryIndex(listOf(embedded("working", now)), listed("replied", now))["m"]?.state)
        // A state this app does not know is never shown; the next source decides.
        val unknown = deliveryIndex(listOf(embedded("teleported", now)), null)
        assertTrue(unknown.isEmpty())
        assertEquals(DeliveryKind.Sending, mergeDelivery("m", null, unknown, LocalSend.InFlight, emptyMap(), null, false, true)?.kind)
        assertNull(serverDelivery(Delivery(state = DeliveryState.Unknown)))
    }

    @Test fun serverReasonsAttemptsAndRetryTimesAreKept() {
        val retrying = serverDelivery(AppJson.decodeFromString(Delivery.serializer(),
            """{"state":"retrying","reason":"busy","attempts":2,"max_attempts":5,"retry_at":"${at(now + 30_000)}","updated_at":"${at(now)}"}"""))!!
        assertEquals(DeliveryStatus(DeliveryKind.Retrying, "busy", 2, now + 30_000, now), retrying)
        val waiting = serverDelivery(Delivery(state = DeliveryState.Waiting, reason = "receiver_not_ready"))!!
        assertEquals(DeliveryKind.Waiting, waiting.kind)
        assertEquals("receiver_not_ready", waiting.reason)
        val failed = serverDelivery(Delivery(state = DeliveryState.Failed, reason = "attempts_exhausted"))!!
        assertTrue(failed.kind.alwaysLabelled && failed.kind.terminal && !failed.kind.withdrawable)
        assertEquals(now, serverDelivery(Delivery(state = DeliveryState.Working, processingAt = at(now)))!!.since)
        assertEquals(now, serverDelivery(Delivery(state = DeliveryState.Replied, repliedAt = at(now)))!!.since)
    }

    // ---- Local outbox states ----

    @Test fun localStatesCoverWhatTheServerHasNotConfirmed() {
        fun local(state: LocalSend, linkLive: Boolean = true) =
            mergeDelivery(null, "c", emptyMap(), state, receiptIndex(listOf(receipt("message_read", "c"))), active, true, linkLive)!!
        assertEquals(DeliveryKind.Sending, local(LocalSend.InFlight).kind)
        assertEquals("sends when online", DeliveryKind.Offline, local(LocalSend.InFlight, linkLive = false).kind)
        val retrying = local(LocalSend.Retrying(2, now + 60_000))
        assertEquals(DeliveryStatus(DeliveryKind.NotSentRetrying, attempts = 2, retryAt = now + 60_000), retrying)
        assertEquals(DeliveryKind.Offline, local(LocalSend.Retrying(2, null), linkLive = false).kind)
        val rejected = local(LocalSend.Rejected("agent_offline"))
        assertEquals(DeliveryStatus(DeliveryKind.NotSent, reason = "agent_offline"), rejected)
        assertTrue(rejected.kind.locallyFailed && rejected.kind.alwaysLabelled)
        assertTrue(DeliveryKind.NotSentRetrying.locallyFailed)
        assertFalse(DeliveryKind.Sending.locallyFailed)
    }

    @Test fun withdrawIsOfferedOnlyWhileTheServerStillHoldsTheMessage() {
        assertEquals(setOf(DeliveryKind.Queued, DeliveryKind.Waiting, DeliveryKind.Retrying), DeliveryKind.entries.filter { it.withdrawable }.toSet())
        assertEquals(setOf(DeliveryKind.Withdrawn, DeliveryKind.Expired, DeliveryKind.Failed, DeliveryKind.NotSent), DeliveryKind.entries.filter { it.alwaysLabelled }.toSet())
    }
}

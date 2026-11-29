package io.uggs.orchestrator.data.outbox

import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.network.FailureKind
import io.uggs.orchestrator.domain.LocalSend
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.TimeUnit

class OutboxRepositoryTest {
    private fun accepted(id: String = "m1") = MockResponse().setResponseCode(202).setBody("""{"status":"ok","data":{"message_id":"$id","status":"queued"}}""")
    private fun error(status: Int, code: String) = MockResponse().setResponseCode(status).setBody("""{"status":"error","message":"no","code":"$code"}""")

    @Test fun anAcceptedWriteIsPersistedFirstThenRemovedAndAnnounced() = runBlocking {
        OutboxHarness().use { h ->
            h.repository.restore(h.owner)
            var fileExistedAtRequest = false
            h.server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse { fileExistedAtRequest = h.file.exists(); return accepted() }
            }
            val announced = async(start = CoroutineStart.UNDISPATCHED) { withTimeout(5_000) { h.repository.delivered.first() } }
            val entry = h.send("u-1")
            val result = h.repository.enqueue(entry)
            assertTrue(result is OutboxResult.Accepted)
            assertEquals("the data object of the envelope", "m1", (result as OutboxResult.Accepted).response.str("message_id"))
            assertTrue("sealed on disk before the first request", fileExistedAtRequest)
            val request = h.request()
            assertEquals("/companion/v1/agents/agent/messages", request.path)
            assertEquals("u-1", request.getHeader("Idempotency-Key"))
            assertEquals("Bearer device-token", request.getHeader("Authorization"))
            assertEquals(entry.body, request.body.readUtf8())
            assertTrue(h.repository.snapshot.value.entries.isEmpty())
            assertEquals(entry, announced.await().entry)
            h.repository.flush()
            assertFalse("an empty outbox deletes its file", h.file.exists())
            assertTrue(h.repository.inFlight.value.isEmpty())
        }
    }

    @Test fun aDefinitiveRejectionWaitsForTheOperator() = runBlocking {
        OutboxHarness().use { h ->
            h.repository.restore(h.owner)
            h.server.enqueue(error(409, "agent_offline"))
            val result = h.repository.enqueue(h.send("u-1")) as OutboxResult.Rejected
            assertEquals(FailureKind.Definitive, result.kind)
            val entry = h.repository.snapshot.value.entries.single()
            assertTrue(entry.failed)
            assertEquals("agent_offline", entry.error)
            assertEquals(LocalSend.Rejected("agent_offline"), h.repository.localSend(entry))
            assertEquals(listOf("u-1"), h.repository.failedSends().map { it.sendId })
            assertNull("never retried automatically", h.repository.pump())
            assertEquals(1, h.server.requestCount)
            // "Retry now" resends the same id and body; "Discard" hands the entry back for the composer.
            h.server.enqueue(error(409, "agent_offline"))
            assertTrue(h.repository.retry("u-1") is OutboxResult.Rejected)
            assertEquals(2, h.server.requestCount)
            assertEquals(listOf(entry.body, entry.body), (1..2).map { h.request().body.readUtf8() })
            assertEquals("u-1", h.repository.discard("u-1")?.id)
            assertTrue(h.repository.snapshot.value.isEmpty)
            assertNull(h.repository.discard("u-1"))
        }
    }

    @Test fun transientFailuresBackOffAndHonourRetryAfter() = runBlocking {
        OutboxHarness().use { h ->
            h.repository.restore(h.owner)
            h.server.enqueue(MockResponse().setResponseCode(429).setHeader("Retry-After", "120").setBody("{}"))
            val start = h.clock.elapsed()
            val result = h.repository.enqueue(h.send("u-1")) as OutboxResult.Rejected
            assertEquals(FailureKind.Transient, result.kind)
            val entry = h.repository.snapshot.value.entries.single()
            assertFalse(entry.failed)
            assertEquals(1, entry.attempts)
            assertEquals(start + 120_000, entry.nextAttemptAt)
            assertTrue("a retry is scheduled for the worker", h.scheduled > 0)
            assertEquals(LocalSend.Retrying(1, h.clock.now() + 120_000), h.repository.localSend(entry))
            // Not due yet: nothing is sent, and the next due time is reported.
            assertEquals(start + 120_000, h.repository.pump())
            assertEquals(1, h.server.requestCount)
            h.clock.advance(119_999)
            h.repository.pump()
            assertEquals(1, h.server.requestCount)
            h.clock.advance(1)
            h.server.enqueue(MockResponse().setResponseCode(503).setBody("{}"))
            h.repository.pump()
            assertEquals(2, h.server.requestCount)
            val second = h.repository.snapshot.value.entries.single()
            assertEquals(2, second.attempts)
            assertEquals("the second backoff step", h.clock.elapsed() + 60_000, second.nextAttemptAt)
            // Connectivity returned: everything is due at once.
            h.repository.retryNow()
            h.server.enqueue(accepted())
            assertNull(h.repository.pump())
            assertTrue(h.repository.snapshot.value.entries.isEmpty())
        }
    }

    @Test fun aLostAcknowledgementResendsTheSameKeyAndBody() = runBlocking {
        OutboxHarness().use { h ->
            h.repository.restore(h.owner)
            h.server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
            h.server.enqueue(accepted())
            assertEquals(FailureKind.Transient, (h.repository.enqueue(h.send("u-1")) as OutboxResult.Rejected).kind)
            h.repository.retryNow()
            h.repository.pump()
            val (first, second) = h.request() to h.request()
            assertEquals(first.getHeader("Idempotency-Key"), second.getHeader("Idempotency-Key"))
            assertEquals(first.body.readUtf8(), second.body.readUtf8())
            assertTrue(h.repository.snapshot.value.entries.isEmpty())
        }
    }

    @Test fun anUnauthorizedAnswerHoldsTheOutboxUntilTheSessionIsResolved() = runBlocking {
        OutboxHarness().use { h ->
            h.repository.restore(h.owner)
            h.server.enqueue(error(401, "device_revoked"))
            assertEquals(FailureKind.HoldForSession, (h.repository.enqueue(h.send("u-1")) as OutboxResult.Rejected).kind)
            assertTrue(h.repository.heldForSession.value)
            val entry = h.repository.snapshot.value.entries.single()
            assertFalse("not the operator's failure", entry.failed)
            assertEquals(0L, entry.nextAttemptAt)
            assertNull(h.repository.pump())
            assertNull(h.repository.attempt("u-1"))
            assertNull(h.repository.enqueue(h.send("u-2", conversation = "other")))
            assertEquals(1, h.server.requestCount)
            assertEquals(DrainOutcome.HeldForSession, h.repository.drain())
            h.repository.resumeAfterSession()
            h.server.enqueue(accepted("m1")); h.server.enqueue(accepted("m2"))
            h.repository.pump()
            assertEquals(3, h.server.requestCount)
            assertTrue(h.repository.snapshot.value.entries.isEmpty())
        }
    }

    @Test fun pumpSendsOnlyTheOldestEntryPerConversation() = runBlocking {
        OutboxHarness().use { h ->
            h.repository.restore(h.owner)
            h.server.dispatcher = object : Dispatcher() { override fun dispatch(request: RecordedRequest) = accepted() }
            for ((id, conversation) in listOf("a1" to "a", "a2" to "a", "b1" to "b", "c1" to "c")) h.repository.enqueue(h.send(id, conversation), attempt = false)
            assertEquals(0, h.server.requestCount)
            // An offline agent's messages wait; the others go, one per conversation and in order.
            h.repository.pump { it.conversation != "c" }
            val first = (1..2).map { h.request().getHeader("Idempotency-Key") }.toSet()
            assertEquals(setOf("a1", "b1"), first)
            assertEquals(listOf("a2", "c1"), h.repository.snapshot.value.entries.map { it.id })
            h.repository.pump { it.conversation != "c" }
            assertEquals("a2", h.request().getHeader("Idempotency-Key"))
            assertEquals(listOf("c1"), h.repository.snapshot.value.entries.map { it.id })
            assertNull(h.server.takeRequest(200, TimeUnit.MILLISECONDS))
        }
    }

    @Test fun drainReportsWhatTheWorkerShouldDoNext() = runBlocking {
        OutboxHarness().use { h ->
            h.repository.restore(h.owner)
            assertEquals(DrainOutcome.Done, h.repository.drain())
            h.server.enqueue(MockResponse().setResponseCode(503).setBody("{}"))
            h.repository.enqueue(h.send("u-1"), attempt = false)
            assertEquals(DrainOutcome.Retry, h.repository.drain())
            // drain() makes waiting entries due again: a later run sends at once.
            h.server.enqueue(accepted())
            assertEquals(DrainOutcome.Done, h.repository.drain())
            assertEquals(2, h.server.requestCount)
            // Only definitive failures left: nothing for the worker to do.
            h.server.enqueue(error(422, "validation_failed"))
            h.repository.enqueue(h.send("u-2"))
            assertEquals(DrainOutcome.Done, h.repository.drain())
            // Unpaired (no session): retry later instead of dropping anything.
            h.session = null
            h.repository.enqueue(h.send("u-3"), attempt = false)
            assertEquals(DrainOutcome.Retry, h.repository.drain())
            assertEquals(listOf("u-2", "u-3"), h.repository.snapshot.value.entries.map { it.id })
        }
    }

    @Test fun restoreMergesTheSavedFileOnceAndNeverAnotherPairingsData() = runBlocking {
        val saved = OutboxHarness(start = false).use { first ->
            first.repository.restore(first.owner)
            first.repository.enqueue(first.send("u-1"), attempt = false)
            first.repository.setDraft("agent", "draft", null)
            first.repository.flush()
            assertTrue(first.file.exists())
            first.store.read()
        }
        OutboxHarness(start = false).use { h ->
            h.store.write(saved)
            h.repository.restore(h.owner)
            assertEquals(listOf("u-1"), h.repository.snapshot.value.entries.map { it.id })
            assertEquals("draft", h.repository.draft("agent")?.text)
            assertTrue("unsent entries ask the worker to run", h.scheduled > 0)
            h.repository.restore(h.owner)
            assertEquals("restored once", 1, h.repository.snapshot.value.entries.size)
        }
        OutboxHarness(owner = "owner-2", start = false).use { h ->
            h.store.write(saved)
            h.repository.restore(h.owner)
            assertTrue("another pairing's blob is ignored", h.repository.snapshot.value.isEmpty)
        }
        OutboxHarness(start = false).use { h ->
            h.store.write(saved)
            h.repository.restore(h.owner)
            h.repository.clear()
            h.repository.flush()
            assertFalse("sign-out deletes the file", h.file.exists())
            assertTrue(h.repository.snapshot.value.isEmpty)
            h.repository.restore(h.owner)
            assertTrue(h.repository.snapshot.value.isEmpty)
            assertNotNull(h.repository.snapshot.value)
        }
    }
}

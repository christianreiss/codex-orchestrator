package io.uggs.orchestrator.data.outbox

import io.uggs.orchestrator.core.model.parseObject
import io.uggs.orchestrator.core.model.str
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.TimeUnit

/** A newer message of a conversation never overtakes an older unconfirmed one. */
class OutboxOrderingTest {
    private fun ok() = MockResponse().setBody("""{"status":"ok","data":{"message_id":"m"}}""")
    private fun OutboxHarness.sentIds(count: Int) = (1..count).map { parseObject(request().body.readUtf8())!!.str("client_message_id") }

    @Test fun aSecondSendWaitsWhileTheFirstIsInFlightThenFollows() = runBlocking {
        OutboxHarness().use { h ->
            h.server.enqueue(ok().setBodyDelay(300, TimeUnit.MILLISECONDS))
            h.server.enqueue(ok())
            val first = async { h.repository.enqueue(h.send("a-1")) }
            delay(100)
            assertNull(h.repository.enqueue(h.send("a-2")))
            assertTrue(first.await() is OutboxResult.Accepted)
            assertEquals(listOf("a-1", "a-2"), h.sentIds(2))
            assertTrue(h.repository.snapshot.value.entries.isEmpty())
        }
    }

    @Test fun aSecondSendWaitsWhileTheFirstBacksOff() = runBlocking {
        OutboxHarness().use { h ->
            h.server.enqueue(MockResponse().setResponseCode(503))
            assertTrue(h.repository.enqueue(h.send("a-1")) is OutboxResult.Rejected)
            assertNull(h.repository.enqueue(h.send("a-2")))
            assertNull(h.repository.retry("a-2"))
            assertEquals(1, h.server.requestCount)
            h.server.enqueue(ok()); h.server.enqueue(ok())
            h.clock.advance(OUTBOX_MAX_RETRY_MS)
            h.repository.pump() // the head only; the next pass re-checks sendability for the follower
            h.repository.pump()
            assertEquals(listOf("a-1", "a-1", "a-2"), h.sentIds(3))
            assertTrue(h.repository.snapshot.value.entries.isEmpty())
        }
    }

    @Test fun aDefinitiveRefusalLetsTheNextOneGo() = runBlocking {
        OutboxHarness().use { h ->
            h.server.enqueue(ok().setBodyDelay(200, TimeUnit.MILLISECONDS).setResponseCode(422).setBody("""{"status":"error","code":"validation_failed"}"""))
            h.server.enqueue(ok())
            val first = async { h.repository.enqueue(h.send("a-1")) }
            delay(80)
            h.repository.enqueue(h.send("a-2"))
            first.await()
            assertEquals(listOf("a-1", "a-2"), h.sentIds(2))
            assertEquals(listOf("a-1"), h.repository.snapshot.value.entries.map { it.id })
            assertTrue(h.repository.snapshot.value.entries.single().failed)
        }
    }

    @Test fun aUserSendRetriesTheOlderOneFirstAndReportsItsOwnResult() = runBlocking {
        OutboxHarness().use { h ->
            h.server.enqueue(MockResponse().setResponseCode(503))
            h.repository.enqueue(h.send("a-1"))
            h.repository.enqueue(h.send("a-2"), attempt = false)
            h.server.enqueue(ok()); h.server.enqueue(MockResponse().setResponseCode(422).setBody("""{"status":"error","code":"validation_failed"}"""))
            val result = h.repository.sendInOrder("agent", "a-2")
            assertTrue(result is OutboxResult.Rejected)
            assertEquals(listOf("a-1", "a-1", "a-2"), h.sentIds(3))
            assertEquals(listOf("a-2"), h.repository.snapshot.value.entries.map { it.id })
        }
    }

    @Test fun otherConversationsAreNotBlocked() = runBlocking {
        OutboxHarness().use { h ->
            h.server.enqueue(MockResponse().setResponseCode(503))
            h.server.enqueue(ok())
            h.repository.enqueue(h.send("a-1", conversation = "a"))
            assertTrue(h.repository.enqueue(h.send("b-1", conversation = "b")) is OutboxResult.Accepted)
        }
    }
}

package io.uggs.orchestrator.data.outbox

import io.uggs.orchestrator.core.model.parseObject
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.data.FeedbackRepository
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class FeedbackRepositoryTest {
    @Test fun aReportCarriesOneClientRequestIdAsBodyAndKey() = runBlocking {
        OutboxHarness().use { h ->
            h.server.enqueue(MockResponse().setBody("""{"status":"ok","data":{"feedback":{"id":12,"status":"open"},"replayed":false}}"""))
            val result = FeedbackRepository(h.repository) { 0L }.report("bug", " Crash ", "When I tap", component = "android")
            assertTrue(result is OutboxResult.Accepted)
            val request = h.request()
            val body = parseObject(request.body.readUtf8())!!
            assertEquals("/feedback", request.path!!.substringAfter("/companion/v1"))
            assertEquals(body.str("client_request_id"), request.getHeader("Idempotency-Key"))
            assertEquals("Crash", body.str("title"))
            assertTrue(h.repository.snapshot.value.entries.isEmpty())
        }
    }

    @Test fun aRejectedReportIsNotAFailedConversationSend() = runBlocking {
        OutboxHarness().use { h ->
            h.server.enqueue(MockResponse().setResponseCode(422).setBody("""{"status":"error","code":"validation_failed"}"""))
            FeedbackRepository(h.repository) { 0L }.report("bug", "t", "d")
            assertTrue(h.repository.snapshot.value.entries.single().failed)
            assertTrue(h.repository.failedSends().isEmpty())
        }
    }
}

package io.uggs.orchestrator

import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.io.File

/** Response bodies follow the ones VoiceTrans 0.1.0 on cnt.eulie.de returned on 2026-11-29. */
class DictationTest {
    private lateinit var server: MockWebServer
    private val calls = mutableListOf<Pair<String, JSONObject?>>()
    private lateinit var clip: File

    @Before fun setUp() {
        server = MockWebServer(); server.start()
        clip = File.createTempFile("dictation", ".m4a").apply { writeBytes(ByteArray(64) { it.toByte() }) }
    }
    @After fun tearDown() { server.shutdown(); clip.delete() }

    private fun client() = DictationClient(server.url("").toString().trimEnd('/'), submitWaitSeconds = 1, pollMs = 10, deadlineMs = 2_000)

    private fun tool(content: JSONObject, isError: Boolean = false) = MockResponse().setHeader("Content-Type", "application/json").setBody(
        JSONObject().put("jsonrpc", "2.0").put("id", 1).put("result", JSONObject().put("isError", isError).put("structuredContent", content)
            .put("content", org.json.JSONArray().put(JSONObject().put("type", "text").put("text", content.toString())))).toString())

    private fun serve(handler: (String, JSONObject?) -> MockResponse) {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                val body = if (path == "/mcp") JSONObject(request.body.readUtf8()) else null
                val name = body?.getJSONObject("params")?.getString("name") ?: path
                synchronized(calls) { calls += name to body?.getJSONObject("params")?.getJSONObject("arguments") }
                return handler(name, body)
            }
        }
    }

    private val uploaded = MockResponse().setHeader("Content-Type", "application/json")
        .setBody("""{"upload_id":"3ab93a0be5a643a79b61dd020f3ca38c","filename":"say.m4a","size_bytes":34779,"duration_s":2.94}""")

    @Test fun submitThatFinishesReturnsItsText() = runBlocking {
        serve { name, _ -> when (name) {
            "/upload" -> uploaded
            "transcribe_submit" -> tool(JSONObject().put("job_id", "81c4").put("status", "done").put("text", " Hallo, bitte baue den Talk-Button. ").put("language", "de"))
            else -> MockResponse().setResponseCode(500)
        } }
        assertEquals("Hallo, bitte baue den Talk-Button.", client().transcribe(clip, "audio/mp4", key = "k-1"))
        val submit = calls.single { it.first == "transcribe_submit" }.second!!
        assertEquals("3ab93a0be5a643a79b61dd020f3ca38c", submit.getString("upload_id"))
        assertEquals("k-1", submit.getString("idempotency_key"))
        assertEquals(1, submit.getInt("wait_seconds"))
    }

    @Test fun slowJobIsPolledAndItsResultFetched() = runBlocking {
        var polls = 0
        serve { name, _ -> when (name) {
            "/upload" -> uploaded
            "transcribe_submit" -> tool(JSONObject().put("job_id", "0841").put("status", "processing").put("progress", 0.0))
            "transcribe_status" -> tool(JSONObject().put("job_id", "0841").put("status", if (++polls < 3) "processing" else "done").put("progress", 1.0))
            "transcribe_result" -> tool(JSONObject().put("job_id", "0841").put("status", "done").put("text", "Hallo, Orchestrator."))
            else -> MockResponse().setResponseCode(500)
        } }
        assertEquals("Hallo, Orchestrator.", client().transcribe(clip, "audio/mp4"))
        assertEquals(3, polls)
        assertEquals(false, calls.single { it.first == "transcribe_result" }.second!!.getBoolean("include_segments"))
    }

    @Test fun refusalsMapToReasons() = runBlocking {
        val cases = listOf(
            MockResponse().setResponseCode(403).setBody("Private endpoint") to DictationException.Reason.Unreachable,
            MockResponse().setResponseCode(415).setHeader("Content-Type", "application/json").setBody("""{"error_code":"invalid_audio","error":"the file is not a readable audio or video file"}""") to DictationException.Reason.NoSpeech,
            MockResponse().setResponseCode(503).setBody("starting") to DictationException.Reason.Busy,
        )
        for ((response, reason) in cases) {
            serve { _, _ -> response }
            try { client().transcribe(clip, "audio/mp4"); fail("expected $reason") }
            catch (e: DictationException) { assertEquals(reason, e.reason) }
        }
        serve { name, _ -> if (name == "/upload") uploaded else tool(JSONObject().put("error_code", "queue_full").put("error", "queue is full"), isError = true) }
        try { client().transcribe(clip, "audio/mp4"); fail("expected busy") } catch (e: DictationException) { assertEquals(DictationException.Reason.Busy, e.reason) }
        serve { name, _ -> if (name == "/upload") uploaded else tool(JSONObject().put("job_id", "x").put("status", "done").put("text", "  ")) }
        try { client().transcribe(clip, "audio/mp4"); fail("expected no speech") } catch (e: DictationException) { assertEquals(DictationException.Reason.NoSpeech, e.reason) }
    }

    @Test fun unreachableServerIsReportedAsSuch() = runBlocking {
        val port = server.port; server.shutdown()
        try { DictationClient("http://127.0.0.1:$port").transcribe(clip, "audio/mp4"); fail("expected unreachable") }
        catch (e: DictationException) { assertEquals(DictationException.Reason.Unreachable, e.reason) }
    }

    @Test fun cancellingStopsTheJobOnTheServer() = runBlocking {
        serve { name, _ -> when (name) {
            "/upload" -> uploaded
            "transcribe_submit", "transcribe_status" -> tool(JSONObject().put("job_id", "c1").put("status", "queued"))
            "transcribe_cancel" -> tool(JSONObject().put("job_id", "c1").put("status", "cancelled"))
            else -> MockResponse().setResponseCode(500)
        } }
        val running = async { client().transcribe(clip, "audio/mp4") }
        while (synchronized(calls) { calls.none { it.first == "transcribe_status" } }) delay(5)
        running.cancel(); runCatching { running.await() }
        assertTrue(synchronized(calls) { calls.any { it.first == "transcribe_cancel" && it.second?.getString("job_id") == "c1" } })
    }

    @Test fun defaultSubmitWaitKeepsCancelResponsive() = runBlocking {
        serve { name, _ -> if (name == "/upload") uploaded else tool(JSONObject().put("job_id", "d1").put("status", "done").put("text", "ok")) }
        DictationClient(server.url("").toString().trimEnd('/')).transcribe(clip, "audio/mp4")
        assertTrue(calls.single { it.first == "transcribe_submit" }.second!!.getInt("wait_seconds") <= 2)
    }

    @Test fun dictationIsAppendedWithOneSpace() {
        assertEquals("Hallo", appendDictation("", " Hallo "))
        assertEquals("Erst das. Dann das.", appendDictation("Erst das.  ", "Dann das."))
        assertEquals("Entwurf", appendDictation("Entwurf", "   "))
    }
}

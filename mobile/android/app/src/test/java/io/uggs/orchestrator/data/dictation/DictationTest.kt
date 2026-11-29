package io.uggs.orchestrator.data.dictation

import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.bool
import io.uggs.orchestrator.core.model.int
import io.uggs.orchestrator.core.model.obj
import io.uggs.orchestrator.core.model.str
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files

/** Response bodies follow the ones VoiceTrans 0.1.0 on cnt.eulie.de returned on 2026-11-29 (ported from 0.x DictationTest). */
class DictationTest {
    private lateinit var server: MockWebServer
    private val calls = mutableListOf<Pair<String, JsonObject?>>()
    private lateinit var dir: File
    private lateinit var clip: File

    @Before fun setUp() {
        server = MockWebServer(); server.start()
        dir = Files.createTempDirectory("dictation").toFile()
        clip = File(dir, "say.m4a").apply { writeBytes(ByteArray(64) { it.toByte() }) }
    }
    @After fun tearDown() { server.shutdown(); dir.deleteRecursively() }

    private fun client() = DictationClient(server.url("").toString().trimEnd('/'), submitWaitSeconds = 1, pollMs = 10, deadlineMs = 2_000)
    private fun json(text: String) = AppJson.parseToJsonElement(text) as JsonObject

    private fun tool(content: JsonObject, isError: Boolean = false) = MockResponse().setHeader("Content-Type", "application/json").setBody(buildJsonObject {
        put("jsonrpc", "2.0"); put("id", 1)
        put("result", buildJsonObject {
            put("isError", isError); put("structuredContent", content)
            put("content", JsonArray(listOf(buildJsonObject { put("type", "text"); put("text", content.toString()) })))
        })
    }.toString())

    private fun serve(handler: (String, JsonObject?) -> MockResponse) {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                val body = if (path == "/mcp") json(request.body.readUtf8()) else null
                val name = body?.obj("params")?.str("name") ?: path
                synchronized(calls) { calls += name to body?.obj("params")?.obj("arguments") }
                return handler(name, body)
            }
        }
    }

    private val uploaded = MockResponse().setHeader("Content-Type", "application/json")
        .setBody("""{"upload_id":"3ab93a0be5a643a79b61dd020f3ca38c","filename":"say.m4a","size_bytes":34779,"duration_s":2.94}""")

    private suspend fun reason(block: suspend () -> Unit): DictationException.Reason? =
        try { block(); null } catch (e: DictationException) { e.reason }

    @Test fun submitThatFinishesReturnsItsText() = runBlocking {
        serve { name, _ -> when (name) {
            "/upload" -> uploaded
            "transcribe_submit" -> tool(json("""{"job_id":"81c4","status":"done","text":" Hallo, bitte baue den Talk-Button. ","language":"de"}"""))
            else -> MockResponse().setResponseCode(500)
        } }
        assertEquals("Hallo, bitte baue den Talk-Button.", client().transcribe(clip, "audio/mp4", key = "k-1"))
        val submit = calls.single { it.first == "transcribe_submit" }.second!!
        assertEquals("3ab93a0be5a643a79b61dd020f3ca38c", submit.str("upload_id"))
        assertEquals("k-1", submit.str("idempotency_key"))
        assertEquals(1, submit.int("wait_seconds"))
        assertEquals("say.m4a", submit.str("filename"))
    }

    @Test fun slowJobIsPolledAndItsResultFetched() = runBlocking {
        var polls = 0
        serve { name, _ -> when (name) {
            "/upload" -> uploaded
            "transcribe_submit" -> tool(json("""{"job_id":"0841","status":"processing","progress":0.0}"""))
            "transcribe_status" -> tool(json("""{"job_id":"0841","status":"${if (++polls < 3) "processing" else "done"}","progress":1.0}"""))
            "transcribe_result" -> tool(json("""{"job_id":"0841","status":"done","text":"Hallo, Orchestrator."}"""))
            else -> MockResponse().setResponseCode(500)
        } }
        assertEquals("Hallo, Orchestrator.", client().transcribe(clip, "audio/mp4"))
        assertEquals(3, polls)
        assertEquals(false, calls.single { it.first == "transcribe_result" }.second!!.bool("include_segments"))
    }

    @Test fun refusalsMapToReasons() = runBlocking {
        val cases = listOf(
            MockResponse().setResponseCode(403).setBody("Private endpoint") to DictationException.Reason.Unreachable,
            MockResponse().setResponseCode(415).setHeader("Content-Type", "application/json").setBody("""{"error_code":"invalid_audio","error":"the file is not a readable audio or video file"}""") to DictationException.Reason.NoSpeech,
            MockResponse().setResponseCode(503).setBody("starting") to DictationException.Reason.Busy,
            MockResponse().setResponseCode(500).setBody("oops") to DictationException.Reason.Failed,
        )
        for ((response, expected) in cases) {
            serve { _, _ -> response }
            assertEquals(expected, reason { client().transcribe(clip, "audio/mp4") })
        }
        serve { name, _ -> if (name == "/upload") uploaded else tool(json("""{"error_code":"queue_full","error":"queue is full"}"""), isError = true) }
        assertEquals(DictationException.Reason.Busy, reason { client().transcribe(clip, "audio/mp4") })
        serve { name, _ -> if (name == "/upload") uploaded else tool(json("""{"job_id":"x","status":"done","text":"  "}""")) }
        assertEquals(DictationException.Reason.NoSpeech, reason { client().transcribe(clip, "audio/mp4") })
        serve { name, _ -> if (name == "/upload") uploaded else tool(json("""{"job_id":"x","status":"failed","error_code":"model_crashed","error":"boom"}""")) }
        assertEquals(DictationException.Reason.Failed, reason { client().transcribe(clip, "audio/mp4") })
    }

    @Test fun unreachableServerIsReportedAsSuch() = runBlocking {
        val port = server.port; server.shutdown()
        assertEquals(DictationException.Reason.Unreachable, reason { DictationClient("http://127.0.0.1:$port").transcribe(clip, "audio/mp4") })
    }

    @Test fun cancellingStopsTheJobOnTheServer() = runBlocking {
        serve { name, _ -> when (name) {
            "/upload" -> uploaded
            "transcribe_submit", "transcribe_status" -> tool(json("""{"job_id":"c1","status":"queued"}"""))
            "transcribe_cancel" -> tool(json("""{"job_id":"c1","status":"cancelled"}"""))
            else -> MockResponse().setResponseCode(500)
        } }
        val running = async { client().transcribe(clip, "audio/mp4") }
        while (synchronized(calls) { calls.none { it.first == "transcribe_status" } }) delay(5)
        running.cancel(); runCatching { running.await() }
        assertTrue(synchronized(calls) { calls.any { it.first == "transcribe_cancel" && it.second?.str("job_id") == "c1" } })
    }

    @Test fun defaultSubmitWaitKeepsCancelResponsive() = runBlocking {
        serve { name, _ -> if (name == "/upload") uploaded else tool(json("""{"job_id":"d1","status":"done","text":"ok"}""")) }
        DictationClient(server.url("").toString().trimEnd('/')).transcribe(clip, "audio/mp4")
        assertTrue(calls.single { it.first == "transcribe_submit" }.second!!.int("wait_seconds")!! <= 2)
    }

    @Test fun dictationIsAppendedWithOneSpace() {
        assertEquals("Hallo", appendDictation("", " Hallo "))
        assertEquals("Erst das. Dann das.", appendDictation("Erst das.  ", "Dann das."))
        assertEquals("Entwurf", appendDictation("Entwurf", "   "))
        assertEquals("Neu", appendDictation("   ", "Neu"))
    }

    @Test fun serverSentEventAnswersAreRead() = runBlocking {
        serve { name, _ -> when (name) {
            "/upload" -> uploaded
            else -> MockResponse().setHeader("Content-Type", "text/event-stream").setBody(
                "event: message\ndata: " + tool(json("""{"job_id":"s1","status":"done","text":"Per SSE."}""")).getBody()!!.readUtf8() + "\n\n")
        } }
        assertEquals("Per SSE.", client().transcribe(clip, "audio/mp4"))
    }
}

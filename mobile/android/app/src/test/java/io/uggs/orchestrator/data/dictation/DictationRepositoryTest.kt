package io.uggs.orchestrator.data.dictation

import io.uggs.orchestrator.core.time.FakeClock
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import java.io.File
import java.io.IOException
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import javax.net.ssl.SSLHandshakeException

/** The availability probe, its cache, and clip retention around transcription. */
class DictationRepositoryTest {
    private val server = MockWebServer()
    private val clock = FakeClock()
    private lateinit var dir: File
    private val paths = CopyOnWriteArrayList<String>()
    private val keys = CopyOnWriteArrayList<String>()
    @Volatile private var probeStatus = 405
    @Volatile private var upload: MockResponse? = null
    @Volatile private var text = "Hallo"
    /** While set, a probe is held at the server until the test releases it. */
    @Volatile private var probeGate: CountDownLatch? = null
    private val probeArrived = Semaphore(0)

    @Before fun start() {
        dir = Files.createTempDirectory("clips").toFile()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                paths.add("${request.method} ${request.path}")
                if (request.method == "GET") {
                    val status = probeStatus
                    // The gate is read before the test hears of the probe, which then clears it for the next one.
                    val gate = probeGate
                    probeArrived.release()
                    gate?.await(5, TimeUnit.SECONDS)
                    return MockResponse().setResponseCode(status).setBody("{}")
                }
                if (request.path == "/upload") return upload ?: MockResponse().setHeader("Content-Type", "application/json").setBody("""{"upload_id":"u1"}""")
                val body = request.body.readUtf8()
                Regex("\"idempotency_key\":\"([^\"]+)\"").find(body)?.let { keys.add(it.groupValues[1]) }
                return MockResponse().setHeader("Content-Type", "application/json")
                    .setBody("""{"jsonrpc":"2.0","id":1,"result":{"isError":false,"structuredContent":{"job_id":"j","status":"done","text":"$text"}}}""")
            }
        }
        server.start()
    }
    @After fun stop() { server.shutdown(); dir.deleteRecursively() }

    private val base get() = server.url("").toString().trimEnd('/')
    private fun probe(url: String = base) = DictationProbe(url, OkHttpClient())
    private fun repository(url: String = base): DictationRepository {
        val endpoint = DictationEndpoint(url)
        return DictationRepository(DictationClient(endpoint, OkHttpClient(), submitWaitSeconds = 1, pollMs = 10, deadlineMs = 2_000), DictationProbe(endpoint, OkHttpClient()), DictationClips(File(dir, "clips"), clock), clock, endpoint)
    }
    private fun recording(name: String = "rec.m4a") = File(dir, name).apply { writeBytes(ByteArray(32) { 1 }) }
    private fun probes() = paths.count { it == "GET /upload" }

    @Test fun probeClassifiesAnswersAndFailures() = runBlocking {
        assertEquals(DictationAvailability.HomeNetworkOnly, DictationProbe.classify(403))
        assertEquals(DictationAvailability.Busy, DictationProbe.classify(503))
        for (code in listOf(200, 400, 404, 405, 500)) assertEquals("$code", DictationAvailability.Available, DictationProbe.classify(code))
        for (e in listOf<IOException>(ConnectException("refused"), UnknownHostException("voice.example.org"), SSLHandshakeException("untrusted"), SocketTimeoutException("connect timed out")))
            assertEquals(e.toString(), DictationAvailability.HomeNetworkOnly, DictationProbe.classify(e))
        assertEquals("a read timeout after connecting proves nothing", DictationAvailability.Unknown, DictationProbe.classify(SocketTimeoutException("timeout")))
        assertEquals(DictationAvailability.Available, probe().probe())
        probeStatus = 403; assertEquals(DictationAvailability.HomeNetworkOnly, probe().probe())
        probeStatus = 503; assertEquals(DictationAvailability.Busy, probe().probe())
        val port = server.port; server.shutdown()
        assertEquals(DictationAvailability.HomeNetworkOnly, probe("http://127.0.0.1:$port").probe())
    }

    @Test fun withoutAnAddressFromTheServerThereIsNoDictationAndNothingIsSent() = runBlocking {
        val endpoint = DictationEndpoint()
        val repo = DictationRepository(DictationClient(endpoint, OkHttpClient()), DictationProbe(endpoint, OkHttpClient()), DictationClips(File(dir, "clips"), clock), clock, endpoint)
        assertEquals(DictationAvailability.NotConfigured, repo.availability.value)
        assertEquals(DictationAvailability.NotConfigured, repo.check(force = true))
        assertEquals(0, paths.size)
        // A plain-text address is not used even when the server names it.
        repo.configure("http://127.0.0.1:${server.port}", userCaTrusted = false)
        assertEquals(DictationAvailability.NotConfigured, repo.check(force = true))
        assertEquals(0, paths.size)
        repo.configure(null, userCaTrusted = false)
        assertEquals(DictationAvailability.NotConfigured, repo.availability.value)
    }

    @Test fun anHttpsAddressFromTheServerMakesDictationCheckable() {
        val endpoint = DictationEndpoint()
        val repo = DictationRepository(DictationClient(endpoint, OkHttpClient()), DictationProbe(endpoint, OkHttpClient()), DictationClips(File(dir, "clips"), clock), clock, endpoint)
        repo.configure("https://voice.example.org/", userCaTrusted = false)
        assertEquals(DictationAvailability.Unknown, repo.availability.value)
        assertEquals("https://voice.example.org", endpoint.url)
        repo.invalidate()
        assertEquals(DictationAvailability.Unknown, repo.availability.value)
    }

    @Test fun theProbeIsCachedForAMinuteAndInvalidatedByANetworkChange() = runBlocking {
        val repo = repository()
        assertEquals(DictationAvailability.Unknown, repo.availability.value)
        assertEquals(DictationAvailability.Available, repo.check())
        assertEquals(DictationAvailability.Available, repo.check())
        assertEquals(1, probes())
        clock.advance(DictationRepository.CACHE_MS)
        probeStatus = 403
        assertEquals(DictationAvailability.HomeNetworkOnly, repo.check())
        assertEquals(2, probes())
        repo.invalidate()
        assertEquals(DictationAvailability.Unknown, repo.availability.value)
        probeStatus = 405
        assertEquals(DictationAvailability.Available, repo.check())
        probeStatus = 503
        assertEquals("forced: the cache is skipped", DictationAvailability.Busy, repo.check(force = true))
        assertEquals(4, probes())
    }

    /** Holds the next probe at the server, runs [during] once it arrived, then lets the probe answer. */
    private suspend fun raceAProbe(repo: DictationRepository, during: () -> Unit): DictationAvailability = kotlinx.coroutines.coroutineScope {
        val gate = CountDownLatch(1).also { probeGate = it }
        val check = async(Dispatchers.IO) { repo.check() }
        assertTrue(probeArrived.tryAcquire(5, TimeUnit.SECONDS))
        probeGate = null
        during()
        gate.countDown()
        check.await()
    }

    @Test fun aProbeThatANetworkChangeOvertookIsNotCached() = runBlocking {
        val repo = repository()
        // The answer in flight was measured on the old network; the network change makes it stale.
        val answer = raceAProbe(repo) { probeStatus = 503; repo.invalidate() }
        assertEquals("the stale answer is not reported", DictationAvailability.Busy, answer)
        assertEquals(DictationAvailability.Busy, repo.availability.value)
        assertEquals("probed again on the new network", 2, probes())
    }

    @Test fun aProbeOfAnAddressTheServerNoLongerNamesIsNotCached() = runBlocking {
        val repo = repository()
        val answer = raceAProbe(repo) { repo.configure(null, userCaTrusted = false) }
        assertEquals(DictationAvailability.NotConfigured, answer)
        assertEquals(DictationAvailability.NotConfigured, repo.availability.value)
        assertEquals(DictationAvailability.NotConfigured, repo.check())
    }

    @Test fun aSuccessfulTranscriptionDeletesTheClip() = runBlocking {
        val repo = repository()
        val source = recording()
        assertEquals(DictationResult.Text("Hallo"), repo.transcribe(source))
        assertFalse(source.exists())
        assertTrue(repo.pendingClips().isEmpty())
        assertEquals("a transcription proves reachability", DictationAvailability.Available, repo.availability.value)
        text = "  "
        assertEquals("nothing said: nothing to retry", DictationResult.NoSpeech, repo.transcribe(recording()))
        assertTrue(repo.pendingClips().isEmpty())
    }

    @Test fun aFailedTranscriptionKeepsTheClipAndRetriesWithTheSameKey() = runBlocking {
        val repo = repository()
        upload = MockResponse().setResponseCode(503).setBody("starting")
        val kept = repo.transcribe(recording()) as DictationResult.Kept
        assertEquals(DictationException.Reason.Busy, kept.clip.failure)
        assertEquals(DictationAvailability.Busy, repo.availability.value)
        assertTrue(kept.clip.file.exists())
        assertEquals(listOf(kept.clip.key), repo.pendingClips().map { it.key })
        upload = null
        assertEquals(DictationResult.Text("Hallo"), repo.retry(repo.pendingClips().single()))
        assertEquals("the retry repeats the job's idempotency key", listOf(kept.clip.key), keys)
        assertTrue(repo.pendingClips().isEmpty())
    }

    @Test fun anUnreachableServiceKeepsTheClipAndSaysHomeNetworkOnly() = runBlocking {
        val port = server.port; server.shutdown()
        val repo = repository("http://127.0.0.1:$port")
        val kept = repo.transcribe(recording()) as DictationResult.Kept
        assertEquals(DictationException.Reason.Unreachable, kept.clip.failure)
        assertEquals(DictationAvailability.HomeNetworkOnly, repo.availability.value)
        assertEquals("the cached answer avoids a second probe", DictationAvailability.HomeNetworkOnly, repo.check())
        repo.discard(kept.clip)
        assertTrue(repo.pendingClips().isEmpty())
    }

    @Test fun clipsSurviveARestartAndExpireAfterADay() {
        val clips = DictationClips(File(dir, "clips"), clock)
        val first = clips.keep(recording("a.m4a"))
        clock.advance(60_000)
        val second = clips.keep(recording("b.m4a"))
        File(dir, "clips/notes.m4a").writeText("not a clip")
        val restarted = DictationClips(File(dir, "clips"), clock)
        assertEquals("oldest first, keys from the file names", listOf(first.key, second.key), restarted.pending().map { it.key })
        clock.advance(DictationClips.MAX_AGE_MS - 30_000)
        assertEquals(listOf(second.key), restarted.pending().map { it.key })
        assertFalse(first.file.exists())
        clock.advance(60_000)
        assertTrue(restarted.pending().isEmpty())
        assertFalse(second.file.exists())
    }
}

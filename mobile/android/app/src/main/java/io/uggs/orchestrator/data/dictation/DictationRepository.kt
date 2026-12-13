package io.uggs.orchestrator.data.dictation

import io.uggs.orchestrator.core.time.Clock
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.TimeUnit

/** Whether dictation can work from this network right now . */
enum class DictationAvailability {
    /** Not probed yet, or the cached answer expired: probe on the mic tap, then proceed. */
    Unknown,
    /** The paired server names no dictation service: the mic is hidden. */
    NotConfigured,
    Available,
    /** The service is out of reach (outside the home network / VPN): the mic is disabled with a reason. */
    HomeNetworkOnly,
    /** Reachable but not ready (503): try again shortly. */
    Busy,
}

/**
 * Reachability of the dictation service: `GET $server/upload` with a short connect timeout. Any HTTP
 * answer except Caddy's 403 means reachable (the upload route answers a GET with an error); 503 is
 * [DictationAvailability.Busy]; a connect, DNS or TLS failure or a 403 is
 * [DictationAvailability.HomeNetworkOnly]. A read timeout after connecting proves nothing: Unknown.
 */
class DictationProbe(
    private val endpoint: DictationEndpoint,
    private val baseHttp: OkHttpClient = probeClient,
) {
    /** A probe of a fixed [server] address (tests, tools). */
    constructor(server: String, http: OkHttpClient = probeClient) : this(DictationEndpoint(server), http)

    companion object {
        const val CONNECT_TIMEOUT_MS = 1_500L
        val probeClient: OkHttpClient by lazy {
            DictationClient.defaultClient.newBuilder().connectTimeout(CONNECT_TIMEOUT_MS, TimeUnit.MILLISECONDS)
                .readTimeout(3, TimeUnit.SECONDS).callTimeout(5, TimeUnit.SECONDS).build()
        }

        fun classify(status: Int): DictationAvailability = when (status) {
            403 -> DictationAvailability.HomeNetworkOnly
            503 -> DictationAvailability.Busy
            else -> DictationAvailability.Available
        }

        fun classify(failure: IOException): DictationAvailability =
            if (isUnreachable(failure)) DictationAvailability.HomeNetworkOnly else DictationAvailability.Unknown
    }

    suspend fun probe(): DictationAvailability = withContext(Dispatchers.IO) {
        val server = endpoint.url ?: return@withContext DictationAvailability.NotConfigured
        try {
            endpoint.client(baseHttp).newCall(Request.Builder().url("$server/upload").get().build()).execute().use { classify(it.code) }
        } catch (e: IOException) { classify(e) }
    }
}

/**
 * A recording that was not transcribed yet. [key] is the job's idempotency key, kept with the clip so a
 * retry repeats the same job; [failure] is why the last attempt failed.
 */
data class DictationClip(val file: File, val key: String, val recordedAt: Long, val failure: DictationException.Reason? = null)

/**
 * Clips kept for "Retry" in the app's cache directory: one file per clip, named `<key>.m4a`, so the key
 * survives a restart. A clip is deleted only on success, on Discard, or after [MAX_AGE_MS].
 */
class DictationClips(private val dir: File, private val clock: Clock) {
    companion object {
        const val MAX_AGE_MS = 24 * 60 * 60 * 1000L
        private const val SUFFIX = ".m4a"
        private val KEY = Regex("[0-9a-fA-F-]{36}")
    }

    /** Moves a fresh [recording] into the clip store under a new key. */
    fun keep(recording: File): DictationClip {
        dir.mkdirs()
        val key = UUID.randomUUID().toString()
        val target = File(dir, key + SUFFIX)
        if (!recording.renameTo(target)) { recording.copyTo(target, overwrite = true); recording.delete() }
        target.setLastModified(clock.now())
        return DictationClip(target, key, clock.now())
    }

    /** Clips waiting for Retry or Discard, oldest first; expired ones are deleted on the way. */
    fun pending(): List<DictationClip> {
        prune()
        return dir.listFiles { f -> f.isFile && f.name.endsWith(SUFFIX) && KEY.matches(f.name.removeSuffix(SUFFIX)) }.orEmpty()
            .map { DictationClip(it, it.name.removeSuffix(SUFFIX), it.lastModified()) }.sortedBy { it.recordedAt }
    }

    fun discard(clip: DictationClip) { clip.file.delete() }

    /** Deletes clips older than [MAX_AGE_MS]. */
    fun prune() {
        val cutoff = clock.now() - MAX_AGE_MS
        dir.listFiles { f -> f.isFile && f.name.endsWith(SUFFIX) }.orEmpty().filter { it.lastModified() < cutoff }.forEach { it.delete() }
    }
}

/** The outcome of one transcription. */
sealed interface DictationResult {
    data class Text(val text: String) : DictationResult
    /** Transcribed, but nothing was said: the clip is gone, there is nothing to retry. */
    data object NoSpeech : DictationResult
    /** Not transcribed (unreachable, busy or failed): the clip is kept for Retry or Discard. */
    data class Kept(val clip: DictationClip) : DictationResult
}

/**
 * Dictation for the composer : the availability probe, cached for [CACHE_MS] and invalidated
 * on a network change ([invalidate]); transcription with clip retention, so a recording is never lost.
 */
class DictationRepository(
    private val client: DictationClient,
    private val probe: DictationProbe,
    private val clips: DictationClips,
    private val clock: Clock,
    /** The address [client] and [probe] share, when the server names it ([configure]). */
    private val endpoint: DictationEndpoint = DictationEndpoint(),
) {
    companion object {
        const val CACHE_MS = 60_000L
        /** Probes per [check] when the address or network changes while one runs. */
        private const val PROBE_TRIES = 2
    }

    private val state = MutableStateFlow(if (endpoint.url == null) DictationAvailability.NotConfigured else DictationAvailability.Unknown)
    val availability: StateFlow<DictationAvailability> = state.asStateFlow()
    private var checkedAt: Long? = null
    private val probeLock = Mutex()
    /**
     * Bumped by [configure] and [invalidate] (under [this]): an answer measured before the bump belongs to another
     * address or network and is neither cached nor shown.
     */
    private var generation = 0L

    /** The cached answer, or a fresh probe when it is older than [CACHE_MS] (or [force]). */
    suspend fun check(force: Boolean = false): DictationAvailability = probeLock.withLock {
        val at = checkedAt
        if (!force && at != null && clock.elapsed() - at < CACHE_MS && state.value != DictationAvailability.Unknown) return@withLock state.value
        repeat(PROBE_TRIES) {
            val started = synchronized(this) { generation }
            val result = probe.probe()
            val current = synchronized(this) { (generation == started).also { if (it) record(result) } }
            if (current) return@withLock result
        }
        // The address or network kept changing under the probe: nothing measured applies.
        state.value
    }

    /** Stores [result] as the cached answer; the caller holds [this] and checked [generation]. */
    private fun record(result: DictationAvailability) {
        state.value = result
        checkedAt = if (result == DictationAvailability.Unknown) null else clock.elapsed()
    }

    /** The paired server's dictation address (`/me.dictation_url`, null when it names none) and its pairing's CA trust. */
    fun configure(url: String?, userCaTrusted: Boolean): Unit = synchronized(this) {
        endpoint.set(url, userCaTrusted)
        reset()
    }

    /** The network changed (`ConnectivityManager` callback): the next mic tap probes again. */
    fun invalidate(): Unit = synchronized(this) { reset() }

    private fun reset() {
        generation++
        checkedAt = null
        state.value = if (endpoint.url == null) DictationAvailability.NotConfigured else DictationAvailability.Unknown
    }

    /** Clips waiting for Retry or Discard (expired ones pruned). */
    fun pendingClips(): List<DictationClip> = clips.pending()

    /** Transcribes a fresh recording; on failure the clip is kept under its own idempotency key. */
    suspend fun transcribe(recording: File, mime: String = "audio/mp4"): DictationResult = attempt(clips.keep(recording), mime)

    /** Retries a kept clip with the same idempotency key. */
    suspend fun retry(clip: DictationClip, mime: String = "audio/mp4"): DictationResult = attempt(clip, mime)

    fun discard(clip: DictationClip) = clips.discard(clip)

    private suspend fun attempt(clip: DictationClip, mime: String): DictationResult {
        val started = synchronized(this) { generation }
        // What a transcription proves about reachability holds only for the address and network it ran on.
        val learn = { result: DictationAvailability -> synchronized(this) { if (generation == started) record(result) } }
        return try {
            val text = client.transcribe(clip.file, mime, clip.key)
            clips.discard(clip)
            learn(DictationAvailability.Available)
            DictationResult.Text(text)
        } catch (e: CancellationException) { throw e }
        catch (e: DictationException) {
            when (e.reason) {
                DictationException.Reason.NoSpeech -> { clips.discard(clip); DictationResult.NoSpeech }
                else -> {
                    if (e.reason == DictationException.Reason.Unreachable) learn(DictationAvailability.HomeNetworkOnly)
                    if (e.reason == DictationException.Reason.Busy) learn(DictationAvailability.Busy)
                    DictationResult.Kept(clip.copy(failure = e.reason))
                }
            }
        }
    }
}

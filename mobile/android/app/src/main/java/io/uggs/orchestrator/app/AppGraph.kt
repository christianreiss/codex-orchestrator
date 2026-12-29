package io.uggs.orchestrator.app

import android.content.Context
import io.uggs.orchestrator.call.AndroidCallPlatform
import io.uggs.orchestrator.call.CallController
import io.uggs.orchestrator.call.CallPlatform
import io.uggs.orchestrator.call.CallSound
import io.uggs.orchestrator.call.DeviceCallSound
import io.uggs.orchestrator.call.SoundUse
import io.uggs.orchestrator.chat.ChatNotifications
import io.uggs.orchestrator.chat.SharedToChat
import io.uggs.orchestrator.chat.data.ChatDrafts
import io.uggs.orchestrator.chat.data.ChatRepository
import io.uggs.orchestrator.chat.voice.AndroidVoicePlatform
import io.uggs.orchestrator.chat.voice.SessionVoice
import io.uggs.orchestrator.chat.voice.VoiceController
import io.uggs.orchestrator.chat.voice.VoiceMode
import io.uggs.orchestrator.core.live.ConnectivityNetworkMonitor
import io.uggs.orchestrator.core.live.NetworkMonitor
import io.uggs.orchestrator.core.network.HttpClientFactory
import io.uggs.orchestrator.core.network.ServerTrust
import io.uggs.orchestrator.core.network.UserCaTrust
import io.uggs.orchestrator.core.store.Connection
import io.uggs.orchestrator.core.store.ConnectionStore
import io.uggs.orchestrator.core.store.KeystoreCipher
import io.uggs.orchestrator.core.store.LegacyUserCaTrust
import io.uggs.orchestrator.core.store.PrefsStore
import io.uggs.orchestrator.core.store.SecretCipher
import io.uggs.orchestrator.core.store.SessionFiles
import io.uggs.orchestrator.core.store.StoredConnection
import io.uggs.orchestrator.core.time.Clock
import io.uggs.orchestrator.data.DeviceRevoker
import io.uggs.orchestrator.data.PairingRepository
import io.uggs.orchestrator.data.ReadCursorSync
import io.uggs.orchestrator.data.RevokeOutcome
import io.uggs.orchestrator.data.UnreadLedger
import io.uggs.orchestrator.data.dictation.AudioRecorder
import io.uggs.orchestrator.data.dictation.DictationClient
import io.uggs.orchestrator.data.dictation.DictationClips
import io.uggs.orchestrator.data.dictation.DictationEndpoint
import io.uggs.orchestrator.data.dictation.DictationProbe
import io.uggs.orchestrator.data.dictation.DictationRepository
import io.uggs.orchestrator.data.dictation.MediaAudioRecorder
import io.uggs.orchestrator.data.outbox.OutboxScheduler
import io.uggs.orchestrator.push.NotificationPresenter
import io.uggs.orchestrator.push.PushJournal
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.OkHttpClient

/**
 * The process graph (manual DI), built once in `OrchestratorApp.onCreate`. It owns process
 * singletons and the current [SessionGraph].
 *
 * Tests swap the HTTP stack through [networkFactory], and dictation through [dictationFactory] and
 * [recorderFactory], before the graph is first used.
 */
class AppGraph(
    context: Context,
    val clock: Clock = Clock.System,
    val outboxScheduler: OutboxScheduler = OutboxScheduler.None,
) {
    private val app = context.applicationContext

    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    val http by lazy { networkFactory.create() }
    private val networkMonitor = lazy { ConnectivityNetworkMonitor(app) }
    val network: NetworkMonitor by networkMonitor
    val cipher: SecretCipher by lazy { KeystoreCipher() }
    val connectionStore by lazy { ConnectionStore(PrefsStore(app, ConnectionStore.PREFERENCES), cipher) }
    val flags by lazy { PrefsStore(app, FLAGS) }
    val pairing by lazy { PairingRepository(http, connectionStore) }
    val revoker by lazy { DeviceRevoker(connectionStore, http) { connection -> UserCaTrust.inspect(http, connection.server) } }
    val preferences by lazy { AppPreferences(flags) }
    /**
     * Dictation: probe and transcription against the speech-to-text service the paired server names in
     * `/me.dictation_url`; without one there is no dictation. Clips wait in `cacheDir/dictation` for Retry.
     */
    val dictation by lazy {
        val endpoint = DictationEndpoint()
        (dictationFactory?.invoke(app) ?: DictationRepository(DictationClient(endpoint), DictationProbe(endpoint), DictationClips(File(app.cacheDir, DICTATION_CLIPS), clock), clock, endpoint)).also { repo ->
            // A network change invalidates the cached availability (the next mic tap probes again).
            scope.launch { network.available.drop(1).collect { repo.invalidate() } }
            // The address follows the paired server's `/me`; a refresh that changes nothing keeps the cached probe.
            // A test-supplied repository is configured by the test.
            if (dictationFactory == null) scope.launch {
                @OptIn(ExperimentalCoroutinesApi::class)
                session.flatMapLatest { s ->
                    if (s == null) flowOf<Pair<String?, Boolean>>(null to false)
                    else s.me.me.mapNotNull { it.data }.map { it.dictationUrl to s.connection.trustUserCa }
                }.distinctUntilChanged().collect { (url, userCa) -> repo.configure(url, userCa) }
            }
        }
    }
    /** The client for [connection]: the shared one, or that plus the user's own CAs when the pairing confirmed them. */
    fun httpFor(connection: Connection): OkHttpClient = if (connection.trustUserCa) UserCaTrust.clientWithUserCas(http) else http
    /** The certificate [server] presents, inspected without sending a request ([UserCaTrust.inspect]). */
    suspend fun inspectTrust(server: String): ServerTrust? = UserCaTrust.inspect(http, server)
    /** A new microphone recorder for one dictation clip. */
    fun recorder(): AudioRecorder = recorderFactory?.invoke(app) ?: MediaAudioRecorder(app)
    private val main = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    /** The call of an agent, if one rings or runs (docs/calls.md). One per device, whatever page is open. */
    val calls: CallController by lazy {
        CallController(main, clock, { session.value?.api }, { callSoundFactory?.invoke() ?: DeviceCallSound() }, callPlatformFactory?.invoke(app) ?: AndroidCallPlatform(app) { calls })
    }
    /** The one microphone and loudspeaker of Iris Chat (`chat/voice/`): a talk outlives the page it was started on. An agent's call ends it, and so does the end of the pairing. */
    val voice: VoiceController by lazy {
        VoiceController(main, { session.value?.let(::SessionVoice) }, { mode -> callSoundFactory?.invoke() ?: DeviceCallSound(soundUse(mode)) }, AndroidVoicePlatform(app) { voice }, calls.state)
            .also { voice -> main.launch { session.drop(1).collect { voice.stop() } } }
    }
    private fun soundUse(mode: VoiceMode) = when (mode) { VoiceMode.Talk -> SoundUse.Talk; VoiceMode.Dictate -> SoundUse.Dictation; VoiceMode.Read -> SoundUse.Reading }
    /** The process-wide unread ledger (pushes and the agents read share it), in the 0.10.2 `unread-replies` file. */
    val unread by lazy { UnreadLedger(PrefsStore(app, UnreadLedger.PREFERENCES)) { sessionState.value?.connection?.unreadScope } }

    private val sessionState = MutableStateFlow<SessionGraph?>(null)
    /** The current pairing's graph; null while unpaired. */
    val session: StateFlow<SessionGraph?> = sessionState.asStateFlow()

    private val endState = MutableStateFlow<SessionEnd?>(null)
    /** Why the previous pairing ended (shown once on the pairing screen); cleared by a new pairing. */
    val sessionEnd: StateFlow<SessionEnd?> = endState.asStateFlow()

    /**
     * Opens the stored pairing, if any, after the one-time [LegacyUserCaTrust] upgrade. A pairing that cannot be
     * decrypted is quarantined (never wiped) and the app shows pairing again. A sign-out revoke that did not get
     * through is sent again. (The 0.x transcript caches are deleted by the session's transcript repository.)
     */
    @Synchronized fun restore(): StoredConnection {
        // Before anything reads the pairing: one that the old configuration let trust installed authorities keeps that.
        runCatching { LegacyUserCaTrust.migrate(connectionStore, flags) }
        scope.launch { revokeNoting { revoker.revokePending() } }
        // An app that was ended in the middle of an upload does not go on with it, and nobody else removes the copy.
        scope.launch(Dispatchers.IO) { File(app.cacheDir, UPLOADS).listFiles().orEmpty().filter { it.lastModified() < System.currentTimeMillis() - UPLOAD_KEPT_MS }.forEach { it.delete() } }
        val stored = connectionStore.load()
        if (stored is StoredConnection.Quarantined) endState.value = SessionEnd.Unreadable
        if (stored is StoredConnection.Paired && sessionState.value?.connection != stored.connection) open(stored.connection)
        return stored
    }

    /** A new pairing (after [PairingRepository.pair]) or a restored one. */
    @Synchronized fun open(connection: Connection): SessionGraph {
        sessionState.value?.close()
        endState.value = null
        unread.activate(connection)
        val graph = SessionGraph(connection, SessionDeps(
            http = httpFor(connection),
            dir = app.noBackupFilesDir,
            downloads = File(File(app.cacheDir, DOWNLOADS), connection.owner.take(16)),
            cipher = cipher,
            network = network.available,
            clock = clock,
            flags = flags,
            legacyStart = { connectionStore.loadLegacyPendingStart(connection.deviceId) },
            clearLegacyStart = connectionStore::clearLegacyPendingStart,
            onFirebaseChanged = { firebase -> saveFirebase(connection, firebase) },
            reads = unread.asReadCursorSync(),
            outboxScheduler = outboxScheduler,
            inspectTrust = { server -> UserCaTrust.inspect(http, server) },
        ))
        sessionState.value = graph
        return graph
    }

    /**
     * A changed `/me.firebase` block, saved with [connection]'s pairing only while that pairing's graph is the current
     * one: a late `/me` of a signed-out (or reopened) session must not write its pairing back. False when not saved.
     */
    internal fun saveFirebase(connection: Connection, firebase: kotlinx.serialization.json.JsonObject?): Boolean =
        saveFirebaseIfCurrent(this, { sessionState.value?.connection }, connectionStore, connection, firebase)

    /**
     * The user confirmed on a paired device what pairing asks: certificates installed on the phone may vouch for this
     * server. Offered only while [SessionGraph.untrusted] says that would help. The choice is saved with the pairing
     * first; the session is then reopened with that pairing's client (the old one's writers reach the disk before the
     * new one reads the same files). False when nothing was changed.
     */
    suspend fun trustInstalledCertificates(): Boolean {
        val graph = sessionState.value?.takeIf { it.untrusted.value != null && !it.connection.trustUserCa } ?: return false
        val confirmed = graph.connection.copy(trustUserCa = true)
        // Under the graph's lock, so a sign-out in between cannot be undone by this save.
        val saved = synchronized(this) { sessionState.value === graph && runCatching { connectionStore.save(confirmed) }.isSuccess }
        if (!saved) return false
        graph.flush()
        synchronized(this) { if (sessionState.value === graph) open(confirmed) }
        return true
    }

    /**
     * Sign-out, local first (Settings): the pairing, outbox, pending starts, caches, dictation clips and the push
     * journal go at once.
     * The server revoke is queued in the store before the pairing is removed and sent now, bounded; when it
     * does not get through it is retried on the next [restore] (see [DeviceRevoker]).
     */
    fun signOut() {
        val graph = synchronized(this) { sessionState.value.also { sessionState.value = null } } ?: run { connectionStore.clear(); return }
        val queued = revoker.queue(graph.connection)
        connectionStore.clear()
        scope.launch {
            wipe(graph)
            graph.close()
            revokeNoting { revoker.revokePending(fallback = graph.connection.takeUnless { queued }) }
        }
    }

    /**
     * Sends the pending revoke, bounded. When it is given up on the server's certificate, the pairing screen says the
     * sign-out finished on this phone only (shown while nothing is paired; a new pairing clears it).
     */
    private suspend fun revokeNoting(revoke: suspend () -> RevokeOutcome) {
        if (withTimeoutOrNull(REVOKE_TIMEOUT_MS) { revoke() } != RevokeOutcome.Abandoned) return
        synchronized(this) { if (sessionState.value == null) endState.value = SessionEnd.RevokeNotDelivered }
    }

    /** The device was revoked on the server: like [signOut], without the revoke call. */
    fun revoked() {
        val graph = synchronized(this) { sessionState.value.also { sessionState.value = null } } ?: return
        endState.value = SessionEnd.Revoked
        connectionStore.clear()
        scope.launch { wipe(graph); graph.close() }
    }

    /** Tests replace the whole graph (a new HTTP stack per test server): the session stops, nothing is wiped. */
    fun close() {
        synchronized(this) { sessionState.value.also { sessionState.value = null } }?.close()
        scope.cancel()
        main.cancel()
        if (networkMonitor.isInitialized()) networkMonitor.value.close()
    }

    /**
     * Removes everything of the pairing: each repository discards its own state and files ([SessionGraph.wipe]);
     * the files are then deleted by name as well, in case a writer could not finish.
     */
    private suspend fun wipe(graph: SessionGraph) {
        unread.clear()
        runCatching { graph.wipe() }
        (SESSION_FILES + SessionFiles.OUTBOX).forEach { File(app.noBackupFilesDir, it).delete() }
        wipeDeviceCaches(app.cacheDir, NotificationPresenter.journal(app))
        ChatNotifications.clear(app)
    }

    /** What another app shared to Iris Chat, until the shell has taken it. */
    val shared = MutableStateFlow<SharedToChat?>(null)

    companion object {
        /** Swapped by instrumentation tests (MockWebServer + okhttp-tls) before the graph is created. */
        @Volatile var networkFactory: HttpClientFactory = HttpClientFactory.Default
        /** Swapped by instrumentation tests before the graph's [dictation] is first used (a local voice service). */
        @Volatile var dictationFactory: ((Context) -> DictationRepository)? = null
        /** Swapped by instrumentation tests: record without a microphone. */
        @Volatile var recorderFactory: ((Context) -> AudioRecorder)? = null
        /** Swapped by instrumentation tests: a call without a microphone, a loudspeaker or Telecom. Iris Chat speaks through the same sound. */
        @Volatile var callSoundFactory: (() -> CallSound)? = null
        @Volatile var callPlatformFactory: ((Context) -> CallPlatform)? = null
        const val FLAGS = "app-flags"
        const val DOWNLOADS = "chat-downloads"
        const val REVOKE_TIMEOUT_MS = 10_000L
        const val DICTATION_CLIPS = "dictation"
        /** A recording in progress, in `cacheDir`, before it becomes a clip. */
        const val DICTATION_RECORDING_PREFIX = "dictation-recording-"
        /** The per-pairing caches besides the outbox (owned by the transcript and room repositories). */
        val SESSION_FILES = listOf(SessionFiles.TRANSCRIPTS, SessionFiles.ROOMS, io.uggs.orchestrator.data.StartRepository.FILE, ChatRepository.FILE, ChatDrafts.FILE)
        /** Copies of picked files on their way to the server, in `cacheDir`. */
        const val UPLOADS = "chat-uploads"
        private const val UPLOAD_KEPT_MS = 24 * 60 * 60 * 1000L
    }
}

/**
 * What a sign-out removes outside the session graph: chat downloads, copies of files that were being sent, dictation clips kept for Retry (Retry would
 * upload them to the next paired server) and unfinished recordings in [cacheDir], and the push [journal].
 */
internal fun wipeDeviceCaches(cacheDir: File, journal: PushJournal) {
    File(cacheDir, AppGraph.DOWNLOADS).deleteRecursively()
    File(cacheDir, AppGraph.UPLOADS).deleteRecursively()
    File(cacheDir, AppGraph.DICTATION_CLIPS).deleteRecursively()
    cacheDir.listFiles { f -> f.isFile && f.name.startsWith(AppGraph.DICTATION_RECORDING_PREFIX) }.orEmpty().forEach { it.delete() }
    journal.clear()
}

/**
 * [AppGraph.saveFirebase]: under [lock] (the graph's), saves [firebase] with [connection]'s pairing only while
 * [current] is that very connection, so neither a signed-out session nor a replaced one writes its pairing back.
 */
internal fun saveFirebaseIfCurrent(
    lock: Any,
    current: () -> Connection?,
    store: ConnectionStore,
    connection: Connection,
    firebase: kotlinx.serialization.json.JsonObject?,
): Boolean = synchronized(lock) { current() === connection && runCatching { store.save(connection.copy(firebase = firebase)) }.isSuccess }

/** The ledger as the agents read sees it ([io.uggs.orchestrator.data.AgentsRepository]). */
fun UnreadLedger.asReadCursorSync(): ReadCursorSync = object : ReadCursorSync {
    override fun revision() = this@asReadCursorSync.revision()
    override fun readCursors(pendingOnly: Boolean) = this@asReadCursorSync.readCursors(pendingOnly)
    override fun observe(agents: List<io.uggs.orchestrator.core.model.AgentSession>, expectedRevision: Long, processed: Map<String, Long>?) =
        observeReplies(agents, expectedRevision, processed)
    override fun hasPendingReads() = this@asReadCursorSync.hasPendingReads()
}

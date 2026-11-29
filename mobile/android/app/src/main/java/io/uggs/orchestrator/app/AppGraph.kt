package io.uggs.orchestrator.app

import android.content.Context
import io.uggs.orchestrator.core.live.ConnectivityNetworkMonitor
import io.uggs.orchestrator.core.live.NetworkMonitor
import io.uggs.orchestrator.core.network.HttpClientFactory
import io.uggs.orchestrator.core.store.Connection
import io.uggs.orchestrator.core.store.ConnectionStore
import io.uggs.orchestrator.core.store.KeystoreCipher
import io.uggs.orchestrator.core.store.PrefsStore
import io.uggs.orchestrator.core.store.SecretCipher
import io.uggs.orchestrator.core.store.SessionFiles
import io.uggs.orchestrator.core.store.StoredConnection
import io.uggs.orchestrator.core.time.Clock
import io.uggs.orchestrator.data.DeviceRevoker
import io.uggs.orchestrator.data.PairingRepository
import io.uggs.orchestrator.data.ReadCursorSync
import io.uggs.orchestrator.data.UnreadLedger
import io.uggs.orchestrator.data.outbox.OutboxScheduler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.io.File

/**
 * The process graph (manual DI, PLAN §2.2), built once in `Application.onCreate` (AN0b wires it; the 0.x
 * app does not use it yet). It owns process singletons and the current [SessionGraph].
 *
 * Tests swap the HTTP stack through [networkFactory] before the graph is first used.
 */
class AppGraph(
    context: Context,
    val clock: Clock = Clock.System,
    val outboxScheduler: OutboxScheduler = OutboxScheduler.None,
) {
    private val app = context.applicationContext

    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    val http by lazy { networkFactory.create() }
    val network: NetworkMonitor by lazy { ConnectivityNetworkMonitor(app) }
    val cipher: SecretCipher by lazy { KeystoreCipher() }
    val connectionStore by lazy { ConnectionStore(PrefsStore(app, ConnectionStore.PREFERENCES), cipher) }
    val flags by lazy { PrefsStore(app, FLAGS) }
    val pairing by lazy { PairingRepository(http, connectionStore) }
    val revoker by lazy { DeviceRevoker(connectionStore, http) }
    /** The process-wide unread ledger (pushes and the agents read share it), in the 0.10.2 `unread-replies` file. */
    val unread by lazy { UnreadLedger(PrefsStore(app, UnreadLedger.PREFERENCES)) { sessionState.value?.connection?.unreadScope } }

    private val sessionState = MutableStateFlow<SessionGraph?>(null)
    /** The current pairing's graph; null while unpaired. */
    val session: StateFlow<SessionGraph?> = sessionState.asStateFlow()

    /**
     * Opens the stored pairing, if any. A pairing that cannot be decrypted is quarantined (never wiped) and the
     * app shows pairing again. The 0.x transcript cache is deleted once.
     */
    @Synchronized fun restore(): StoredConnection {
        deleteLegacyCaches()
        scope.launch { withTimeoutOrNull(REVOKE_TIMEOUT_MS) { revoker.revokePending() } }
        val stored = connectionStore.load()
        if (stored is StoredConnection.Paired && sessionState.value?.connection != stored.connection) open(stored.connection)
        return stored
    }

    /** A new pairing (after [PairingRepository.pair]) or a restored one. */
    @Synchronized fun open(connection: Connection): SessionGraph {
        sessionState.value?.close()
        unread.activate(connection)
        val graph = SessionGraph(connection, SessionDeps(
            http = http,
            dir = app.noBackupFilesDir,
            cipher = cipher,
            network = network.available,
            clock = clock,
            flags = flags,
            legacyStart = { connectionStore.loadLegacyPendingStart(connection.deviceId) },
            clearLegacyStart = connectionStore::clearLegacyPendingStart,
            onFirebaseChanged = { firebase -> runCatching { connectionStore.save(connection.copy(firebase = firebase)) } },
            reads = unread.asReadCursorSync(),
            outboxScheduler = outboxScheduler,
        ))
        sessionState.value = graph
        return graph
    }

    /**
     * Sign-out, local first (PLAN §1.4 Settings): the pairing, outbox, pending starts and caches go at once.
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
            withTimeoutOrNull(REVOKE_TIMEOUT_MS) { revoker.revokePending(fallback = graph.connection.takeUnless { queued }) }
        }
    }

    /** The device was revoked on the server: like [signOut], without the revoke call. */
    fun revoked() {
        val graph = synchronized(this) { sessionState.value.also { sessionState.value = null } } ?: return
        connectionStore.clear()
        scope.launch { wipe(graph); graph.close() }
    }

    /** Removes every per-pairing file: the outbox and pending starts through their owners, then the caches. */
    private suspend fun wipe(graph: SessionGraph) {
        graph.background()
        unread.clear()
        graph.outbox.clear(); graph.outbox.flush()
        graph.starts.clear()
        (SESSION_FILES + SessionFiles.OUTBOX).forEach { File(app.noBackupFilesDir, it).delete() }
    }

    private fun deleteLegacyCaches() {
        if (flags.getBoolean(LEGACY_CACHES_DELETED, false)) return
        SessionFiles.LEGACY_CACHES.forEach { File(app.noBackupFilesDir, it).delete() }
        flags.edit { putBoolean(LEGACY_CACHES_DELETED, true) }
    }

    companion object {
        /** Swapped by instrumentation tests (MockWebServer + okhttp-tls) before the graph is created. */
        @Volatile var networkFactory: HttpClientFactory = HttpClientFactory.Default
        const val FLAGS = "app-flags"
        const val LEGACY_CACHES_DELETED = "legacy_caches_deleted"
        const val REVOKE_TIMEOUT_MS = 10_000L
        /** The per-pairing caches besides the outbox (owned by the transcript and room repositories). */
        val SESSION_FILES = listOf(SessionFiles.TRANSCRIPTS, SessionFiles.ROOMS, io.uggs.orchestrator.data.StartRepository.FILE)
    }
}

/** The ledger as the agents read sees it ([io.uggs.orchestrator.data.AgentsRepository]). */
fun UnreadLedger.asReadCursorSync(): ReadCursorSync = object : ReadCursorSync {
    override fun revision() = this@asReadCursorSync.revision()
    override fun readCursors(pendingOnly: Boolean) = this@asReadCursorSync.readCursors(pendingOnly)
    override fun observe(agents: List<io.uggs.orchestrator.core.model.AgentSession>, expectedRevision: Long, processed: Map<String, Long>?) =
        observeReplies(agents, expectedRevision, processed)
    override fun hasPendingReads() = this@asReadCursorSync.hasPendingReads()
}

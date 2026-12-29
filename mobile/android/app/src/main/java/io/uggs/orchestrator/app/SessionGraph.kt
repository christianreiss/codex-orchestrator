package io.uggs.orchestrator.app

import io.uggs.orchestrator.chat.data.ChatApi
import io.uggs.orchestrator.chat.data.ChatDrafts
import io.uggs.orchestrator.chat.data.ChatFileStore
import io.uggs.orchestrator.chat.data.ChatPrefs
import io.uggs.orchestrator.chat.data.ChatRepository
import io.uggs.orchestrator.chat.data.files
import io.uggs.orchestrator.core.live.AuthVerdict
import io.uggs.orchestrator.core.live.LinkState
import io.uggs.orchestrator.core.live.LiveConnection
import io.uggs.orchestrator.core.live.LiveEvent
import io.uggs.orchestrator.core.live.LiveScopes
import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.ServerTrust
import io.uggs.orchestrator.core.store.BlobWriter
import io.uggs.orchestrator.core.store.Connection
import io.uggs.orchestrator.core.store.EncryptedFileStore
import io.uggs.orchestrator.core.store.KeyValueStore
import io.uggs.orchestrator.core.store.SecretCipher
import io.uggs.orchestrator.core.store.SessionFiles
import io.uggs.orchestrator.core.sync.ScopeHandler
import io.uggs.orchestrator.core.sync.SyncCoordinator
import io.uggs.orchestrator.core.sync.SyncReason
import io.uggs.orchestrator.core.time.Clock
import io.uggs.orchestrator.data.AccountsRepository
import io.uggs.orchestrator.data.AgentsRepository
import io.uggs.orchestrator.data.ApprovalsRepository
import io.uggs.orchestrator.data.FeedbackRepository
import io.uggs.orchestrator.data.HostsRepository
import io.uggs.orchestrator.data.MeRepository
import io.uggs.orchestrator.data.ReadCursorSync
import io.uggs.orchestrator.data.RefreshReason
import io.uggs.orchestrator.data.Resource
import io.uggs.orchestrator.data.SearchRepository
import io.uggs.orchestrator.data.SessionHealth
import io.uggs.orchestrator.data.StartRepository
import io.uggs.orchestrator.data.attachments.AttachmentRepository
import io.uggs.orchestrator.data.outbox.ConversationKeys
import io.uggs.orchestrator.data.rooms.RoomsRepository
import io.uggs.orchestrator.data.transcript.TranscriptRepository
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.data.outbox.ChatOutbox
import io.uggs.orchestrator.data.outbox.OutboxRepository
import io.uggs.orchestrator.data.outbox.OutboxScheduler
import io.uggs.orchestrator.domain.Sendability
import io.uggs.orchestrator.domain.sendability
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.filterIsInstance
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.merge
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import java.io.File

/** What a [SessionGraph] needs from the process, without Android types (so it is built in JVM tests too). */
class SessionDeps(
    val http: OkHttpClient,
    /** The no-backup directory holding the per-pairing encrypted files. */
    val dir: File,
    val cipher: SecretCipher,
    val network: StateFlow<Boolean>,
    val clock: Clock,
    /** Device-scoped flags (one-time upgrades). */
    val flags: KeyValueStore,
    /** The 0.x pending start of this device, moved into [StartRepository] once. */
    val legacyStart: () -> kotlinx.serialization.json.JsonObject? = { null },
    val clearLegacyStart: () -> Unit = {},
    /** Re-saves the pairing when the server's Firebase configuration changes. */
    val onFirebaseChanged: (kotlinx.serialization.json.JsonObject?) -> Unit = {},
    /** The read-marker ledger (`UnreadLedger`). */
    val reads: ReadCursorSync = ReadCursorSync.None,
    /** Background delivery of outbox ops (AN5's `OutboxWorker`). */
    val outboxScheduler: OutboxScheduler = OutboxScheduler.None,
    /** This pairing's attachment download cache (`cacheDir/chat-downloads/…`); deleted at sign-out. */
    val downloads: File = File(dir, "chat-downloads"),
    val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
    /** Inspects the certificate [Connection.server] presents, without sending a request ([UserCaTrust.inspect]). */
    val inspectTrust: suspend (server: String) -> ServerTrust? = { null },
)

/**
 * Everything that belongs to one pairing: the API client, the repositories, the live link and
 * the sync coordinator. Created on pairing (or restore) by [AppGraph], closed on sign-out or revoke. Not
 * wired into the running 0.x app yet (AN0b does that).
 */
class SessionGraph(val connection: Connection, private val deps: SessionDeps) {
    val scope: CoroutineScope = deps.scope
    private val clock = deps.clock
    private val now: () -> Long = clock::now

    val api = ApiClient(connection.server, connection.token, deps.http)

    val me = MeRepository(api, now, deps.flags, deps.onFirebaseChanged)
    private val current = { me.current }

    private val outboxWriter = BlobWriter(EncryptedFileStore(File(deps.dir, SessionFiles.OUTBOX), deps.cipher, SessionFiles.OUTBOX_MAX_BYTES))
    val outbox = OutboxRepository(ChatOutbox(), outboxWriter, { api }, clock, deps.outboxScheduler)

    val agents = AgentsRepository(api, current, deps.reads, now)
    val approvals = ApprovalsRepository(api, current, now)
    val hosts = HostsRepository(api, current, now)
    val accounts = AccountsRepository(api, current, now)
    val search = SearchRepository(api, current)
    val starts = StartRepository(api, EncryptedFileStore(File(deps.dir, StartRepository.FILE), deps.cipher, StartRepository.MAX_BYTES), connection.owner, clock,
        EncryptedFileStore(File(deps.dir, StartRepository.PREFS_FILE), deps.cipher, StartRepository.PREFS_MAX_BYTES))
    val feedback = FeedbackRepository(outbox, now)

    private val roomsWriter = BlobWriter(EncryptedFileStore(File(deps.dir, SessionFiles.ROOMS), deps.cipher, SessionFiles.ROOMS_MAX_BYTES))
    private val transcriptsWriter = BlobWriter(EncryptedFileStore(File(deps.dir, SessionFiles.TRANSCRIPTS), deps.cipher, SessionFiles.TRANSCRIPTS_MAX_BYTES))
    val rooms = RoomsRepository(scope, { api }, outbox, roomsWriter, clock, connection.owner)
    /** Also deletes the 0.x transcript caches (and their `.bak`) at each cache restore. */
    val transcripts = TranscriptRepository(scope, { api }, outbox, transcriptsWriter, clock, connection.owner, agents::agent, { listOf(deps.dir) })
    val attachments = AttachmentRepository(api, scope, deps.downloads)

    private val chatWriter = BlobWriter(EncryptedFileStore(File(deps.dir, ChatRepository.FILE), deps.cipher, ChatRepository.MAX_BYTES))
    private val chatDraftsWriter = BlobWriter(EncryptedFileStore(File(deps.dir, ChatDrafts.FILE), deps.cipher, ChatDrafts.MAX_BYTES))
    /** Iris Chat (`chat/`): conversations with a model, as on the console's chat page. */
    val chat: ChatRepository = ChatRepository(scope, ChatApi(api), chatWriter, connection.owner, now, onGone = { gone -> scope.launch(Dispatchers.IO) { chatFileStore.forget(gone.files()) } })
    val chatDrafts = ChatDrafts(scope, chat.api, chatDraftsWriter, connection.owner, chat::temporary)
    /** Choices of this device in the chat: web search, the voice. */
    val chatPrefs = ChatPrefs(deps.flags)
    /** Files of the chat in the cache; deleted at sign-out. */
    val chatFileStore: ChatFileStore = ChatFileStore(chat.api, File(deps.downloads.parentFile ?: deps.dir, deps.downloads.name + "-iris"))

    /** The `/me` the content repositories were last told about; null until the first `/me` (their reads wait for it). */
    @Volatile private var appliedMe: Me? = null

    /** A server that is too old holds the link until a later `/me` says otherwise. */
    private val hold: StateFlow<LinkState?> = me.health
        .map { if (it == SessionHealth.ServerTooOld) LinkState.ServerTooOld else null }
        .stateIn(scope, SharingStarted.Eagerly, null)

    val live = LiveConnection({ api.webSocket(it) }, scope, deps.network, me::verify, clock, hold)

    val sync = SyncCoordinator(scope, mapOf(
        LiveScopes.ME to listOf(handler { me.refresh(it); me.current?.let { current -> applyMe(current) } }),
        LiveScopes.AGENTS to listOf(handler { agents.refresh(it) }, ScopeHandler { trigger -> if (appliedMe != null) transcripts.onInvalidation(trigger.sessions) }),
        LiveScopes.ROOMS to listOf(ScopeHandler { trigger -> if (appliedMe != null) rooms.refresh(reasonOf(trigger.reason), trigger.rooms) }),
        LiveScopes.APPROVALS to listOf(handler { approvals.refresh(it) }),
        LiveScopes.HOSTS to listOf(handler { hosts.refresh(it) }),
        LiveScopes.QUOTAS to listOf(handler { accounts.refresh(it) }),
        LiveScopes.CHAT to listOf(ScopeHandler { trigger -> if (me.current?.canChat == true) chat.onChanged(trigger.chats, reasonOf(trigger.reason)) }),
    ), now)

    private fun reasonOf(reason: SyncReason) = when (reason) { SyncReason.Live -> RefreshReason.Live; SyncReason.Resync -> RefreshReason.Resync; SyncReason.Backstop -> RefreshReason.Backstop }
    private fun handler(refresh: suspend (RefreshReason) -> Unit) = ScopeHandler { trigger -> refresh(reasonOf(trigger.reason)) }

    /**
     * Hands `/me` to the content repositories before any of their reads: rooms and transcripts drop what a
     * lost capability no longer allows (their own rules); uploads go with the right to send them.
     */
    private suspend fun applyMe(current: Me) {
        rooms.applyMe(current)
        transcripts.applyMe(current)
        if (!current.can(Capability.PORTAL_MANAGE)) attachments.clearWhere { !ConversationKeys.isRoom(it) }
        if (!current.can(Capability.MESSAGING_MANAGE)) attachments.clearWhere(ConversationKeys::isRoom)
        if (!current.can(Capability.CHAT)) { chat.clear(); chatDrafts.clear() }
        else if (current.canChat && appliedMe?.canChat == false) scope.launch { chat.onChanged(null) }
        appliedMe = current
    }

    private val untrustedState = MutableStateFlow<ServerTrust?>(null)
    /**
     * Set while `/me` fails on the server's certificate, the system store refuses it, an authority installed on the
     * phone vouches for it, and this pairing never confirmed such trust (a pairing made before the app asked). The
     * shell then offers the pairing's confirmation; [AppGraph.trustInstalledCertificates] applies it.
     */
    val untrusted: StateFlow<ServerTrust?> = untrustedState.asStateFlow()

    /** The session ended on the server (confirmed revoke): the app signs out locally. */
    val revoked = me.health.map { it == SessionHealth.Revoked }.distinctUntilChanged().stateIn(scope, SharingStarted.Eagerly, false)

    init {
        scope.launch { outboxWriter.drain() }
        scope.launch { roomsWriter.drain() }
        scope.launch { transcriptsWriter.drain() }
        scope.launch { chatWriter.drain() }
        scope.launch { chatDraftsWriter.drain() }
        scope.launch {
            outbox.restore(connection.owner)
            starts.migrateLegacy(deps.legacyStart(), deps.clearLegacyStart)
        }
        // Offline content renders before the server answers; live data loaded meanwhile wins.
        scope.launch { rooms.restoreCache() }
        scope.launch { transcripts.restoreCache() }
        scope.launch { chat.restoreCache(); chatDrafts.restore() }
        // Connectivity returned: retries are due now and the link tries at once.
        scope.launch {
            deps.network.drop(1).filter { it }.collect { outbox.retryNow(); live.reconnectNow(); pumpOutbox() }
        }
        scope.launch { live.events.filterIsInstance<LiveEvent.Connected>().collect { pumpOutbox() } }
        // After each agents read, sends to agents that can take them again go out.
        // An authoritative agents read also evicts cached chats that ended or vanished.
        scope.launch {
            agents.snapshot.mapNotNull { it.data }.distinctUntilChanged().collect { snapshot ->
                if (appliedMe != null && !agents.portalDisabled.value) transcripts.reconcile(snapshot.agents)
                pumpOutbox()
            }
        }
        scope.launch { live.events.filterIsInstance<LiveEvent.RoomActivity>().collect { rooms.onActivity(it.frame) } }
        // Capabilities changed: every other scope re-reads under the new permissions.
        scope.launch {
            me.me.mapNotNull { it.data?.capabilities?.toSet() }.distinctUntilChanged().drop(1).collect { sync.refreshAll(SyncReason.Resync) }
        }
        // A send answered 401: the outbox holds until /me settles the session.
        scope.launch { outbox.heldForSession.filter { it }.collect { releaseOutboxHold() } }
        if (!connection.trustUserCa) scope.launch {
            // The server's certificate is looked at after a settled `/me` that failed on it, and after every failed link
            // attempt while no `/me` got through (on a cold start `/me` waits for the link's hello). Any other settled
            // `/me` clears the offer. Each failure looks again: an authority may have been installed meanwhile.
            val suspect = { r: Resource<Me> -> r.data == null || r.error == AppError.Tls }
            merge(
                me.me.filter { !it.isLoading }.map { it.error == AppError.Tls },
                live.state.filterIsInstance<LinkState.Reconnecting>().filter { suspect(me.me.value) }.map { true },
            ).collectLatest { tls ->
                untrustedState.value = if (tls) deps.inspectTrust(connection.server)?.takeIf { it.confirmable } else null
            }
        }
        sync.attach(live.events)
    }

    /** The writers reach the disk (before this graph is replaced by one over the same files). */
    suspend fun flush() { chatDrafts.saveNow(); chat.saveNow(); outbox.flush(); roomsWriter.flush(); transcriptsWriter.flush(); chatWriter.flush(); chatDraftsWriter.flush() }

    private var lastHoldReleaseAt = Long.MIN_VALUE / 2

    /**
     * Valid → the held sends go again. Unverified (the confirming `/me` did not get through) → wait until a
     * later `/me` reads Ok. Revoked → nothing here: [revoked] ends the pairing and the outbox is wiped.
     * A hold that comes back right after a release (a route answering 401 while `/me` is fine) waits
     * [HOLD_RECHECK_MS] first, so it never spins.
     */
    private suspend fun releaseOutboxHold() {
        val sinceLast = clock.elapsed() - lastHoldReleaseAt
        if (sinceLast < HOLD_RECHECK_MS) delay(HOLD_RECHECK_MS - sinceLast)
        when (me.verify()) {
            AuthVerdict.Revoked -> return
            AuthVerdict.Unverified -> me.health.first { it == SessionHealth.Ok }
            AuthVerdict.Valid -> Unit
        }
        lastHoldReleaseAt = clock.elapsed()
        outbox.resumeAfterSession()
        pumpOutbox()
    }

    /**
     * Sends due outbox entries; a direct send waits while its agent cannot take messages (offline). Each
     * pass sends one head per conversation; passes repeat while one settled an entry (accepted or refused for
     * good), so queued followers go out too, each re-checked against [sendability].
     */
    suspend fun pumpOutbox() {
        repeat(MAX_PUMP_PASSES) {
            val before = outbox.snapshot.value.entries.count { !it.failed }
            outbox.pump { entry ->
                val agent = if (entry.room) null else agents.agent(entry.conversation)
                agent == null || sendability(agent) != Sendability.No
            }
            if (outbox.snapshot.value.entries.count { !it.failed } >= before) return
        }
    }

    /**
     * The app came to the foreground: the link runs and every scope is read. A server that was too old is
     * asked again (it may have been updated meanwhile); the link waits for that answer.
     */
    fun foreground() {
        if (me.health.value == SessionHealth.ServerTooOld) scope.launch { me.refresh(RefreshReason.Action) }
        live.start()
    }

    /** "Try again" on an offline, too-old or disabled banner: re-reads `/me`, reconnects and sends what is due. */
    fun retry() {
        scope.launch {
            me.refresh(RefreshReason.Action)
            live.reconnectNow()
            outbox.retryNow()
            pumpOutbox()
        }
    }

    /** The app went to the background: the link stops (pushes take over). */
    fun background() { live.stop(); chatDrafts.saveNow(); scope.launch { chat.saveNow() } }

    /**
     * Sign-out or revoke: every repository discards its own state and files (outbox entries and drafts,
     * pending starts, room and transcript caches, uploads and downloads), and the writers reach the disk.
     */
    suspend fun wipe() {
        // Not background(): what it saves could reach the disk after it was cleared here.
        live.stop()
        attachments.clear()
        rooms.clear()
        transcripts.clear()
        chat.clear()
        chatDrafts.clear()
        chatFileStore.dir.deleteRecursively()
        outbox.clear()
        starts.clear()
        flush()
    }

    /** Sign-out or revoke: the link stops and nothing of this pairing keeps running. */
    fun close() {
        live.stop()
        sync.close()
        outboxWriter.close(); roomsWriter.close(); transcriptsWriter.close(); chatWriter.close(); chatDraftsWriter.close()
        scope.cancel()
    }

    companion object {
        const val HOLD_RECHECK_MS = 30_000L
        /** Bounds one pump (the outbox holds at most a few hundred entries; a later trigger continues). */
        const val MAX_PUMP_PASSES = 50
    }
}

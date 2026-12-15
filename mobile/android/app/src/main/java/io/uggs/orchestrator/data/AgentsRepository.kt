package io.uggs.orchestrator.data

import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.AgentsRequest
import io.uggs.orchestrator.core.model.AgentsSnapshot
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.network.ApiClient
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.AppException
import io.uggs.orchestrator.core.network.Endpoints
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

/**
 * The device-local read markers the agents read carries (0.x `UnreadStore`), as a port so the ledger
 * implementation stays separate: `UnreadLedger` implements it.
 */
interface ReadCursorSync {
    /** A counter that moves whenever a local read is recorded; a snapshot read across a change is re-observed. */
    fun revision(): Long
    /** Read markers to submit; [pendingOnly] (server read sync) sends only the ones the server has not confirmed. */
    fun readCursors(pendingOnly: Boolean): Map<String, Long>
    /**
     * Folds the snapshot's reply cursors into the ledger. False when a local read happened meanwhile
     * ([expectedRevision] moved): the snapshot is then read once more.
     */
    fun observe(agents: List<AgentSession>, expectedRevision: Long, processed: Map<String, Long>?): Boolean
    /** Reads recorded locally that the server has not acknowledged yet. */
    fun hasPendingReads(): Boolean

    object None : ReadCursorSync {
        override fun revision() = 0L
        override fun readCursors(pendingOnly: Boolean) = emptyMap<String, Long>()
        override fun observe(agents: List<AgentSession>, expectedRevision: Long, processed: Map<String, Long>?) = true
        override fun hasPendingReads() = false
    }
}

@Serializable
data class FollowRequest(val followed: Boolean)

@Serializable
data class FollowResponse(val followed: Boolean = false)

@Serializable
data class AcknowledgeImportantRequest(@kotlinx.serialization.SerialName("event_cursor") val eventCursor: Long)

@Serializable
data class ResolveNoticeRequest(@kotlinx.serialization.SerialName("notice_id") val noticeId: String, @kotlinx.serialization.SerialName("client_event_id") val clientEventId: String)

/**
 * The conversation cards (`POST /agents` with the device's read markers). Needs `agent_portal.read`;
 * without it, or while the Portal is switched off (503 `agent_portal_disabled`, [portalDisabled]), the
 * list is empty. A 403 (permission lost) empties the list as well instead of keeping stale private data.
 */
class AgentsRepository(
    private val api: ApiClient,
    private val me: () -> Me?,
    private val reads: ReadCursorSync,
    clock: () -> Long,
) {
    private val disabled = MutableStateFlow(false)
    val portalDisabled: StateFlow<Boolean> = disabled.asStateFlow()

    private val resource = RefreshingResource(clock) { load() }
    val snapshot: StateFlow<Resource<AgentsSnapshot>> = resource.flow

    val agents: List<AgentSession> get() = snapshot.value.data?.agents.orEmpty()
    fun agent(id: String): AgentSession? = agents.firstOrNull { it.id == id }

    suspend fun refresh(reason: RefreshReason) = resource.refresh(reason)

    private suspend fun load(): Result<AgentsSnapshot> {
        val me = me() ?: return Result.failure(AppException(AppError.Local(IllegalStateException("no /me yet"))))
        if (!me.can(Capability.PORTAL_READ)) { disabled.value = false; return Result.success(AgentsSnapshot()) }
        val serverReadSync = me.readSyncProtocol >= 1
        val ledger = me.can(Capability.PORTAL_TRANSCRIPT)
        var last: AgentsSnapshot? = null
        repeat(MAX_READ_ROUNDS) {
            val revision = reads.revision()
            val body = AgentsRequest(reads.readCursors(pendingOnly = serverReadSync), syncReads = if (serverReadSync) true else null)
            when (val answer = api.post<AgentsRequest, AgentsSnapshot>(Endpoints.AGENTS, body)) {
                is ApiResult.Err -> return when {
                    answer.error.httpStatus == 503 && answer.error.errorCode == "agent_portal_disabled" -> { disabled.value = true; Result.success(AgentsSnapshot()) }
                    answer.error is AppError.Forbidden -> Result.success(AgentsSnapshot())
                    else -> Result.failure(AppException(answer.error))
                }
                is ApiResult.Ok -> {
                    disabled.value = false
                    val snapshot = answer.value
                    last = snapshot
                    if (!ledger) return Result.success(snapshot)
                    val consistent = reads.observe(snapshot.agents, revision, snapshot.processedReadCursors)
                    if (consistent && !(serverReadSync && reads.hasPendingReads())) return Result.success(snapshot)
                }
            }
        }
        // Reads kept moving; the last snapshot is still the freshest view.
        return Result.success(last ?: AgentsSnapshot())
    }

    /** Push for every reply of [session] (`PUT /agents/{id}/follow`); the server wakes `me` with the new `follows`. */
    suspend fun follow(session: String, followed: Boolean): ApiResult<FollowResponse> =
        api.send("PUT", Endpoints.follow(session), FollowRequest(followed), FollowRequest.serializer(), FollowResponse.serializer())

    /** Marks a needs-operator notice handled; [clientEventId] is created once per tap and reused on a retry. */
    suspend fun resolveNotice(session: String, noticeId: String, clientEventId: String): ApiResult<JsonObject> =
        api.send("POST", Endpoints.resolveNotice(session), ResolveNoticeRequest(noticeId, clientEventId), ResolveNoticeRequest.serializer(),
            JsonObject.serializer(), idempotencyKey = clientEventId)

    /** "Got it" on an important message; the server keeps one receipt per message, whoever sends it how often. */
    suspend fun acknowledgeImportant(session: String, eventCursor: Long, idempotencyKey: String): ApiResult<JsonObject> =
        api.send("POST", Endpoints.acknowledgeImportant(session), AcknowledgeImportantRequest(eventCursor), AcknowledgeImportantRequest.serializer(),
            JsonObject.serializer(), idempotencyKey = idempotencyKey)

    /** Permission loss or sign-out. */
    fun reset() { resource.reset(); disabled.value = false }

    companion object {
        /** 0.x re-read the snapshot while reads moved; bounded so a busy reader cannot loop forever. */
        const val MAX_READ_ROUNDS = 3
    }
}

package io.uggs.orchestrator.push

import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.RemoteInput
import io.uggs.orchestrator.app.OrchestratorApp
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.core.network.Endpoints
import io.uggs.orchestrator.data.outbox.OutboxEntry
import io.uggs.orchestrator.data.outbox.OutboxOps
import io.uggs.orchestrator.domain.NotificationActionRequest
import io.uggs.orchestrator.domain.NotificationWriteKind
import io.uggs.orchestrator.domain.PushActionKind
import io.uggs.orchestrator.domain.PushTarget
import io.uggs.orchestrator.domain.notificationAnswerWrite
import io.uggs.orchestrator.domain.notificationReplyWrite
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.time.Instant
import java.util.UUID

/**
 * Reply, answer, mark read and deny from a notification (PLAN §2.5): each writes an outbox op (persisted
 * with a stable id before anything is sent) and schedules the [io.uggs.orchestrator.data.outbox.OutboxWorker];
 * no network work happens here. The notification goes at once (a typed reply must not leave Android's reply
 * field spinning); a write the server refuses for good comes back as a "Not sent" notification.
 */
class NotificationActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val extras = intent.extras ?: return
        val values = extras.keySet().associateWith { extras.getString(it) }
        // Android < 12 ignores setAuthenticationRequired: refuse steering actions on a locked device (PLAN §1.3 #29).
        val locked = context.getSystemService(KeyguardManager::class.java)?.isDeviceLocked ?: true
        if (!actionAllowedNow(Build.VERSION.SDK_INT, locked, values[NotificationActions.EXTRA_ACTION])) return
        val text = RemoteInput.getResultsFromIntent(intent)?.getCharSequence(NotificationActions.REMOTE_INPUT)?.toString()
        val app = context.applicationContext
        val result = goAsync()
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            try { withTimeoutOrNull(BUDGET_MS) { NotificationActionHandler.handle(app, values, text) } }
            catch (_: Exception) { /* The op is either persisted (the worker sends it) or nothing happened. */ }
            finally { result.finish() }
        }
    }

    companion object { const val BUDGET_MS = 8_000L }
}

/** The receiver's work, callable from tests. */
object NotificationActionHandler {
    suspend fun handle(context: Context, extras: Map<String, String?>, text: String?) {
        val graph = OrchestratorApp.from(context).graph
        val session = graph.session.value
        val scope = extras[NotificationActions.EXTRA_SCOPE]
        val tag = extras[NotificationActions.EXTRA_TAG]
        val id = extras[NotificationActions.EXTRA_ID]?.toIntOrNull() ?: 0
        // Another pairing (or none) since the notification was posted: it only goes away.
        if (session == null || scope == null || session.connection.unreadScope != scope) {
            NotificationPresenter.dismiss(context, tag, id); return
        }
        // A cold process: the saved outbox must be merged before anything is added to it.
        session.outbox.restore(session.connection.owner)
        if (extras[NotificationActions.EXTRA_ACTION] == NotificationActions.DENY) {
            val request = extras[NotificationActions.EXTRA_REQUEST]?.toLongOrNull()?.takeIf { it > 0 } ?: return
            deny(context, session, scope, request)
            NotificationPresenter.dismiss(context, tag, id)
            return
        }
        val action = NotificationActionRequest.parse(extras) ?: run { NotificationPresenter.dismiss(context, tag, id); return }
        when (action.action) {
            PushActionKind.MarkRead -> markRead(context, session, scope, action)
            PushActionKind.Reply, PushActionKind.Answer -> {
                val write = if (action.action == PushActionKind.Reply) notificationReplyWrite(action.push, text.orEmpty())
                    else action.option?.let { notificationAnswerWrite(action.push, it) }
                if (write != null) {
                    val type = when (write.kind) { NotificationWriteKind.Message -> OutboxOps.SEND; NotificationWriteKind.Answer -> OutboxOps.ANSWER; NotificationWriteKind.RoomSend -> OutboxOps.ROOM_SEND }
                    queue(context, session, scope, OutboxEntry(write.id, write.conversation, write.path, write.body.toString(), now(), type = type),
                        action.push.title ?: action.push.sender ?: "")
                    // Answering is reading: like a messenger, the conversation counts as read.
                    markRead(context, session, scope, action)
                    if (action.push.promptId != null && write.kind == NotificationWriteKind.Answer && action.option != null)
                        NotificationPresenter.journal(context).resolve(scope, ItemKeys.prompt(action.push.promptId!!))
                }
            }
        }
        NotificationPresenter.dismiss(context, action.tag, action.id)
    }

    /** Deny is queued with an id derived from the request, so a repeated tap is the same write. */
    private suspend fun deny(context: Context, session: SessionGraph, scope: String, request: Long) {
        val id = UUID.nameUUIDFromBytes("notification:deny:$scope:$request".toByteArray(Charsets.UTF_8)).toString()
        queue(context, session, scope, OutboxEntry(id, DENY_PREFIX + request, Endpoints.deny(request), "{}", now(), type = OP_DENY), "")
        NotificationPresenter.journal(context).resolve(scope, ItemKeys.approval(request))
    }

    /** Direct chats: the local read ledger (synced with the next agents read). Rooms: `/rooms/seen` through the newest notified event. */
    private suspend fun markRead(context: Context, session: SessionGraph, scope: String, action: NotificationActionRequest) {
        when (val target = action.push.target) {
            is PushTarget.Direct -> action.push.eventCursor?.let { OrchestratorApp.from(context).graph.unread.markRead(target.agentId, it) }
            is PushTarget.Room -> {
                val through = action.push.ts ?: return
                val body = buildJsonObject { put("room_id", target.roomId); put("through", through) }
                val id = UUID.nameUUIDFromBytes("notification:seen:${target.roomId}:$through".toByteArray(Charsets.UTF_8)).toString()
                queue(context, session, scope, OutboxEntry(id, SEEN_PREFIX + target.roomId, Endpoints.ROOMS_SEEN, body.toString(), now(), type = OP_ROOM_SEEN), action.push.title ?: "")
                session.rooms.readElsewhere(target.roomId, through)
            }
        }
    }

    private suspend fun queue(context: Context, session: SessionGraph, scope: String, entry: OutboxEntry, title: String) {
        if (session.outbox.snapshot.value.entries.none { it.id == entry.id }) session.outbox.enqueue(entry, attempt = false)
        NotificationPresenter.journal(context).trackOp(scope, entry.id, title)
    }

    private fun now() = Instant.now().toString()

    /** Outbox op types of notification actions that no screen shows (their failures are told by notification). */
    const val OP_DENY = "deny"
    const val OP_ROOM_SEEN = "room_seen"
    /** Pseudo conversation keys: they must never block a room's or chat's sends. */
    const val DENY_PREFIX = "approval:"
    const val SEEN_PREFIX = "seen:"
}

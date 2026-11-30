package io.uggs.orchestrator.data.outbox

import android.content.Context
import androidx.core.app.NotificationCompat
import androidx.work.CoroutineWorker
import androidx.work.ForegroundInfo
import androidx.work.WorkerParameters
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.OrchestratorApp
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.push.NotificationActionHandler
import io.uggs.orchestrator.push.NotificationChannels
import io.uggs.orchestrator.push.NotificationIds
import io.uggs.orchestrator.push.NotificationPresenter

/**
 * Background delivery of outbox ops (PLAN §2.5): a unique, network-constrained, expedited (where quota
 * allows) [CoroutineWorker] scheduled by [io.uggs.orchestrator.app.WorkOutboxScheduler] whenever an op
 * waits: after a transient failure, at start with ops pending, and for every notification action.
 *
 * In a cold process the saved outbox is merged first ([OutboxRepository.restore] is idempotent), so a
 * worker that starts before the session finished restoring never mistakes a full outbox for an empty one.
 * Ops that notification actions created and that the server refused for good are told by a "Not sent"
 * notification; deny and room-seen ops, which no screen shows, are then dropped.
 */
class OutboxWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val session = OrchestratorApp.from(applicationContext).graph.session.value ?: return Result.success()
        session.outbox.restore(session.connection.owner)
        val outcome = session.outbox.drain()
        reportNotificationOps(applicationContext, session)
        return when (outcome) {
            DrainOutcome.Done -> Result.success()
            DrainOutcome.Retry -> Result.retry()
            // Held until the session is re-verified; the foreground resumes it.
            DrainOutcome.HeldForSession -> Result.success()
        }
    }

    /** Android < 12 runs expedited work as a foreground service, which needs a (silent) notification. */
    override suspend fun getForegroundInfo(): ForegroundInfo {
        NotificationChannels.ensure(applicationContext)
        val notification = NotificationCompat.Builder(applicationContext, NotificationChannels.BACKGROUND)
            .setSmallIcon(NotificationChannels.icon(NotificationChannels.BACKGROUND))
            .setContentTitle(applicationContext.getString(R.string.push_outbox_sending))
            .setSilent(true).setOngoing(true).setPriority(NotificationCompat.PRIORITY_MIN)
            .build()
        // Only called below Android 12, where no foreground service type is needed for WorkManager's service.
        return ForegroundInfo(NotificationIds.OUTBOX_WORK, notification)
    }

    companion object {
        /** Settles the ops notification actions queued: confirmed ones are forgotten, refused ones are told. */
        suspend fun reportNotificationOps(context: Context, session: SessionGraph) {
            val scope = session.connection.unreadScope
            val journal = NotificationPresenter.journal(context)
            val tracked = journal.trackedOps(scope)
            if (tracked.isEmpty()) return
            val entries = session.outbox.snapshot.value.entries.associateBy { it.id }
            val settled = mutableListOf<String>()
            for ((id, title) in tracked) {
                val entry = entries[id]
                if (entry == null) { settled += id; continue }
                if (!entry.failed) continue
                settled += id
                when (entry.op) {
                    NotificationActionHandler.OP_DENY -> {
                        session.outbox.discard(id)
                        NotificationPresenter.notSent(context, id, entry.conversation, title, entry.conversation.removePrefix(NotificationActionHandler.DENY_PREFIX).toLongOrNull(), entry.error)
                    }
                    NotificationActionHandler.OP_ROOM_SEEN -> session.outbox.discard(id)
                    // Sends and answers stay in the outbox: the conversation shows them as "Not sent" with Retry.
                    else -> NotificationPresenter.notSent(context, id, entry.conversation, title, null, entry.error)
                }
            }
            journal.forgetOps(scope, settled)
        }
    }
}

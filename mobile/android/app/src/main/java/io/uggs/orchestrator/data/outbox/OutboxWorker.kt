package io.uggs.orchestrator.data.outbox

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import io.uggs.orchestrator.app.OrchestratorApp

/**
 * Background delivery of outbox ops (PLAN §2.5). AN0b wires the scheduler ([io.uggs.orchestrator.app.WorkOutboxScheduler])
 * and this minimal drain so queued sends are not stranded; AN5 owns the file (expedited policy, tests
 * with `WorkManagerTestInitHelper`, notification actions).
 */
class OutboxWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val session = OrchestratorApp.from(applicationContext).graph.session.value ?: return Result.success()
        return when (session.outbox.drain()) {
            DrainOutcome.Done -> Result.success()
            DrainOutcome.Retry -> Result.retry()
            // Held until the session is re-verified; the foreground resumes it.
            DrainOutcome.HeldForSession -> Result.success()
        }
    }
}

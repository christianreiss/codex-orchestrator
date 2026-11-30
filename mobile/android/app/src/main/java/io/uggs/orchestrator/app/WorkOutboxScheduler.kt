package io.uggs.orchestrator.app

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import io.uggs.orchestrator.data.outbox.OutboxScheduler
import io.uggs.orchestrator.data.outbox.OutboxWorker
import java.util.concurrent.TimeUnit

/**
 * The outbox's background scheduler (PLAN §2.5): one unique [OutboxWorker] with a network constraint,
 * expedited when the app's quota allows (otherwise it runs as ordinary work; below Android 12 the worker
 * shows a silent `background` notification while it runs) and backoff 10 s exponential. Re-enqueued when ops
 * are pending at restore and by every notification action.
 */
class WorkOutboxScheduler(context: Context) : OutboxScheduler {
    private val app = context.applicationContext

    override fun schedule() {
        val request = OneTimeWorkRequestBuilder<OutboxWorker>()
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, BACKOFF_SECONDS, TimeUnit.SECONDS)
            .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            .build()
        runCatching { WorkManager.getInstance(app).enqueueUniqueWork(WORK_NAME, ExistingWorkPolicy.KEEP, request) }
    }

    companion object {
        const val WORK_NAME = "outbox"
        const val BACKOFF_SECONDS = 10L
    }
}

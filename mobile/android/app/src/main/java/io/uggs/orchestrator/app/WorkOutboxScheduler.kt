package io.uggs.orchestrator.app

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import io.uggs.orchestrator.data.outbox.OutboxScheduler
import io.uggs.orchestrator.data.outbox.OutboxWorker
import java.util.concurrent.TimeUnit

/**
 * The outbox's background scheduler (PLAN §2.5): one unique [OutboxWorker] with a network constraint and
 * backoff 10 s exponential. Re-enqueued when ops are pending at restore. Not expedited yet: on API < 31 an
 * expedited CoroutineWorker needs `getForegroundInfo()` with a notification channel, which AN5 adds.
 */
class WorkOutboxScheduler(context: Context) : OutboxScheduler {
    private val app = context.applicationContext

    override fun schedule() {
        val request = OneTimeWorkRequestBuilder<OutboxWorker>()
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, BACKOFF_SECONDS, TimeUnit.SECONDS)
            .build()
        runCatching { WorkManager.getInstance(app).enqueueUniqueWork(WORK_NAME, ExistingWorkPolicy.KEEP, request) }
    }

    companion object {
        const val WORK_NAME = "outbox"
        const val BACKOFF_SECONDS = 10L
    }
}

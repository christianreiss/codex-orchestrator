package io.uggs.orchestrator.push

import android.content.Context

/**
 * Where every FCM data message goes (PLAN §2.6): [FirebaseService] and the test harness's `push(data)` call
 * [handle]. The payload is parsed into a [PushEvent] ([PushEvent.Unknown] posts nothing) and handed to the
 * [NotificationPresenter], which records it (unread ledger, journal) and reconciles the notifications.
 * Synchronous: it runs on FCM's worker thread, well inside its time budget.
 */
object PushHandler {
    fun handle(context: Context, data: Map<String, String>) {
        runCatching { NotificationPresenter.handle(context.applicationContext, data) }
    }
}

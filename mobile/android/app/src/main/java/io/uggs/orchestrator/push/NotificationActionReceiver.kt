package io.uggs.orchestrator.push

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Notification actions (reply, answer, mark read, deny; manifest `<receiver>`). AN0b placeholder: AN5
 * writes each action as an outbox op and enqueues the worker (no network work in the receiver, PLAN §2.5).
 */
class NotificationActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) = Unit
}

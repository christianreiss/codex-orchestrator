package io.uggs.orchestrator.push

import android.content.Context

/**
 * Where every FCM data message goes (PLAN §2.6). AN0b placeholder with the fixed entry point: the
 * [FirebaseService] and the test harness's `push(data)` both call [handle]; AN5 parses the payload into a
 * `PushEvent` and reconciles the notifications here.
 */
object PushHandler {
    fun handle(context: Context, data: Map<String, String>) {
        // AN5. Nothing is posted until then.
    }
}

package io.uggs.orchestrator.push

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.app.NotificationCompat
import androidx.core.app.RemoteInput
import io.uggs.orchestrator.R
import io.uggs.orchestrator.domain.ConversationPush
import io.uggs.orchestrator.domain.NotificationActionRequest
import io.uggs.orchestrator.domain.PushAction
import io.uggs.orchestrator.domain.PushActionKind
import io.uggs.orchestrator.domain.pushActions
import io.uggs.orchestrator.navigation.DeepLinks

/**
 * The buttons of the app's notifications (PLAN §1.3 #5 and #29, §2.6). Every action but "Mark read" needs
 * the device unlocked (`setAuthenticationRequired`, from Android 12; below it [NotificationActionReceiver] refuses
 * them while the device is locked): an answer, a typed reply or a deny can steer work.
 * Approvals offer Deny and Review only; allowing access always goes through the approval sheet, which
 * shows the host and address. Actions reach [NotificationActionReceiver], which only writes an outbox op.
 */
object NotificationActions {
    const val REMOTE_INPUT = "io.uggs.orchestrator.reply_text"
    const val EXTRA_ACTION = "action"
    const val EXTRA_SCOPE = "scope"
    const val EXTRA_TAG = "tag"
    const val EXTRA_ID = "notification_id_int"
    const val EXTRA_REQUEST = "request_id"
    const val DENY = "Deny"

    /** Whether an action of [kind] needs the device unlocked (everything except Mark read). */
    fun requiresUnlock(kind: PushActionKind): Boolean = kind != PushActionKind.MarkRead

    /** Reply/answer buttons of a reply, room or attention notification posted as [tag]/[id]. */
    fun addConversationActions(context: Context, builder: NotificationCompat.Builder, scope: String, tag: String, id: Int, push: ConversationPush, markRead: Boolean = true) {
        pushActions(push).filter { markRead || it.kind != PushActionKind.MarkRead }
            .forEachIndexed { index, action -> builder.addAction(conversationAction(context, scope, tag, id, push, action, index, answerHint = false)) }
    }

    /** A question's [buttons] ([questionButtons]): all choices and a typed answer, or "Answer in chat" when they do not fit. */
    fun addQuestionActions(context: Context, builder: NotificationCompat.Builder, scope: String, tag: String, event: PushEvent.Question, buttons: QuestionButtons) {
        val push = event.push.copy(options = event.choices)
        val actions = buttons.choices.map { PushAction(PushActionKind.Answer, it) } + listOfNotNull(PushAction(PushActionKind.Reply).takeIf { buttons.reply })
        if (buttons.openChat) {
            builder.addAction(NotificationCompat.Action.Builder(R.drawable.ic_notification_message, context.getString(R.string.push_action_answer_in_chat),
                NotificationPresenter.openIntent(context, DeepLinks.chat(event.sessionId))).setAuthenticationRequired(true).setShowsUserInterface(true).build())
        }
        actions.forEachIndexed { index, action ->
            builder.addAction(conversationAction(context, scope, tag, NotificationIds.QUESTION, push, action, index, answerHint = true))
        }
    }

    /** Deny (a broadcast, queued like any write) and Review (opens the approval sheet). */
    fun addApprovalActions(context: Context, builder: NotificationCompat.Builder, scope: String, tag: String, request: Long, link: String) {
        val intent = Intent(context, NotificationActionReceiver::class.java).setAction(ACTION_DENY)
            .addFlags(Intent.FLAG_RECEIVER_FOREGROUND)
            .setData(Uri.Builder().scheme("orchestrator-action").authority("deny").appendPath(scope.take(16)).appendPath(request.toString()).build())
            .putExtra(EXTRA_ACTION, DENY).putExtra(EXTRA_SCOPE, scope).putExtra(EXTRA_TAG, tag)
            .putExtra(EXTRA_ID, NotificationIds.APPROVAL.toString()).putExtra(EXTRA_REQUEST, request.toString())
        val deny = PendingIntent.getBroadcast(context, "$tag:deny".hashCode(), intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        builder.addAction(NotificationCompat.Action.Builder(R.drawable.ic_notification_shield, context.getString(R.string.push_action_deny), deny)
            .setAuthenticationRequired(true).setShowsUserInterface(false).build())
        builder.addAction(NotificationCompat.Action.Builder(R.drawable.ic_notification_shield, context.getString(R.string.push_action_review), NotificationPresenter.openIntent(context, link))
            .setAuthenticationRequired(true).setShowsUserInterface(true).build())
    }

    private fun conversationAction(context: Context, scope: String, tag: String, id: Int, push: ConversationPush, action: PushAction, index: Int, answerHint: Boolean): NotificationCompat.Action {
        val request = NotificationActionRequest(action.kind, scope, tag, id, push, action.option)
        val identity = Uri.Builder().scheme("orchestrator-action").authority(action.kind.name.lowercase()).appendPath(tag).appendPath(index.toString()).build()
        val intent = Intent(context, NotificationActionReceiver::class.java).setAction(ACTION_PREFIX + action.kind.name.uppercase())
            .addFlags(Intent.FLAG_RECEIVER_FOREGROUND).setData(identity)
        request.extras().forEach { (key, value) -> intent.putExtra(key, value) }
        // RemoteInput writes the typed text into the intent, so only Reply is mutable (explicit component).
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or if (action.kind == PushActionKind.Reply) PendingIntent.FLAG_MUTABLE else PendingIntent.FLAG_IMMUTABLE
        val pending = PendingIntent.getBroadcast(context, identity.toString().hashCode(), intent, flags)
        val builder = when (action.kind) {
            PushActionKind.Reply -> NotificationCompat.Action.Builder(R.drawable.ic_notification_message, context.getString(R.string.push_action_reply), pending)
                .addRemoteInput(RemoteInput.Builder(REMOTE_INPUT).setLabel(context.getString(if (answerHint) R.string.push_action_answer_hint else R.string.push_action_reply_hint)).build())
                .setAllowGeneratedReplies(false).setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_REPLY)
            PushActionKind.MarkRead -> NotificationCompat.Action.Builder(R.drawable.ic_notification_message, context.getString(R.string.push_action_mark_read), pending)
                .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_MARK_AS_READ)
            PushActionKind.Answer -> NotificationCompat.Action.Builder(R.drawable.ic_notification_message, action.option!!.label, pending)
        }
        return builder.setShowsUserInterface(false).setAuthenticationRequired(requiresUnlock(action.kind)).build()
    }

    const val ACTION_PREFIX = "io.uggs.orchestrator.NOTIFICATION_"
    const val ACTION_DENY = ACTION_PREFIX + "DENY"
}

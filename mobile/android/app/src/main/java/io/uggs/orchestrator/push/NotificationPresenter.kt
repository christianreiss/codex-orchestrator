package io.uggs.orchestrator.push

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.service.notification.StatusBarNotification
import android.text.format.DateUtils
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.content.ContextCompat
import androidx.core.net.toUri
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.MainActivity
import io.uggs.orchestrator.app.OrchestratorApp
import io.uggs.orchestrator.chat.ChatNotifications
import io.uggs.orchestrator.core.store.Connection
import io.uggs.orchestrator.core.store.PrefsStore
import io.uggs.orchestrator.data.UnreadLedger
import io.uggs.orchestrator.domain.ConversationPush
import io.uggs.orchestrator.domain.NotificationLine
import io.uggs.orchestrator.domain.readableAgentTitle
import io.uggs.orchestrator.domain.PushTarget
import io.uggs.orchestrator.domain.appendNotificationLine
import io.uggs.orchestrator.navigation.DeepLinks
import io.uggs.orchestrator.ui.components.Engine
import kotlin.math.roundToInt

/**
 * Posts and cancels every notification of the app. A push is the only thing that posts an alert;
 * [reconcile] is the one function that decides, from the unread ledger, the server snapshots ([Snapshots],
 * fed by [NotificationSync]), resolution tombstones and what is on screen, which notifications stay. It also
 * keeps the silent unread counter and the per-channel group summaries.
 *
 * All entry points are serialised on this object. Android enqueues `notify()` asynchronously, so posted
 * notifications are also remembered in memory until the system lists them: a read right after a push still
 * cancels it.
 */
object NotificationPresenter {
    // Extras (0.x keys, so 0.10.2 notifications still on screen are recognised and migrated).
    const val EXTRA_KIND = "io.uggs.orchestrator.kind"
    /** An off-schedule reset notification lasts this long after detection (server `EARLY_RESET_SHOW_MS`). */
    const val QUOTA_RESET_SHOW_MS = 24 * 3_600_000L
    const val EXTRA_SCOPE = "io.uggs.orchestrator.scope"
    const val EXTRA_TARGET = "io.uggs.orchestrator.target"
    const val EXTRA_CURSOR = "io.uggs.orchestrator.cursor"
    const val EXTRA_PUSH_ID = "io.uggs.orchestrator.push_id"
    const val EXTRA_ITEM = "io.uggs.orchestrator.item"
    const val EXTRA_OPEN_TARGET = "io.uggs.orchestrator.open_target"
    const val EXTRA_ROOM_THROUGH = "io.uggs.orchestrator.room_through"
    const val EXTRA_QUOTA_SLOT = "io.uggs.orchestrator.quota_slot"
    const val EXTRA_THRESHOLD = "io.uggs.orchestrator.threshold"
    const val EXTRA_COUNT = "io.uggs.orchestrator.count"
    const val EXTRA_SUMMARY = "io.uggs.orchestrator.summary"
    /** Group keys: one per channel that bundles. */
    const val GROUP_NEEDS_YOU = NotificationChannels.NEEDS_YOU
    const val GROUP_MESSAGES = NotificationChannels.MESSAGES

    /** Shown entries posted by this process that the system may not list yet, by `tag#id`. */
    private val posted = linkedMapOf<String, Shown>()
    /** A posted notification the system does not list after this long was dismissed by the user. */
    private const val POSTED_GRACE_MS = 10_000L

    @Volatile private var snapshots = Snapshots()
    @Volatile private var journalInstance: PushJournal? = null

    fun journal(context: Context): PushJournal = journalInstance ?: synchronized(this) {
        journalInstance ?: PushJournal(PrefsStore(context, PushJournal.PREFERENCES)).also { journalInstance = it }
    }

    private class Env(val context: Context, val manager: NotificationManager, val connection: Connection?, val ledger: UnreadLedger) {
        val scope: String? get() = connection?.unreadScope
    }

    private fun env(context: Context): Env {
        val app = OrchestratorApp.from(context)
        val graph = app.graph
        NotificationChannels.ensure(app)
        return Env(app, app.getSystemService(NotificationManager::class.java), graph.session.value?.connection, graph.unread)
    }

    // ---- Push entry ------------------------------------------------------------------------------------

    @Synchronized
    fun handle(context: Context, data: Map<String, String>) {
        val env = env(context)
        val connection = env.connection ?: return
        val scope = connection.unreadScope
        val journal = journal(context)
        when (val event = PushEvent.parse(data, connection.deviceId)) {
            is PushEvent.Unknown -> Unit
            // The device's own channel settings and "do not disturb" decide what a call may do, not the reply switch.
            is PushEvent.Call -> OrchestratorApp.from(context).graph.calls.ring(event.call)
            is PushEvent.CallEnded -> OrchestratorApp.from(context).graph.calls.over(event.callId, event.reason)
            is PushEvent.Chat -> chat(env, journal, scope, event)
            is PushEvent.Reply -> reply(env, journal, scope, event, data.containsKey("event_cursor"))
            is PushEvent.Read -> if (env.ledger.observeSharedRead(connection, event.sessionId, event.cursor)) reconcile(env)
            is PushEvent.Room -> room(env, journal, scope, event)
            is PushEvent.RoomRead -> {
                cancel(env, Tags.room(event.roomId), NotificationIds.ROOM)
                OrchestratorApp.from(context).graph.session.value?.rooms?.readElsewhere(event.roomId, event.readAt)
                reconcile(env)
            }
            is PushEvent.Approval -> approval(env, journal, scope, event)
            is PushEvent.Question -> question(env, journal, scope, event)
            is PushEvent.Attention -> attention(env, journal, scope, event)
            is PushEvent.Quota -> quota(env, journal, scope, event)
            is PushEvent.BankedReset -> banked(env, journal, scope, event)
            is PushEvent.QuotaReset -> quotaReset(env, journal, scope, event)
            is PushEvent.AccountLogin -> accountLogin(env, journal, scope, event)
            is PushEvent.Resolved -> {
                journal.resolve(scope, ItemKeys.of(event.ref, event.itemId))
                reconcile(env)
            }
        }
    }

    /** 0.x reply rules: a cursor counts once, a cursorless push is provisional, a late or repeated one never alerts again. */
    private fun reply(env: Env, journal: PushJournal, scope: String, event: PushEvent.Reply, hadCursorField: Boolean) {
        val target = event.sessionId
        val cursor = event.push.eventCursor
        if (hadCursorField && cursor == null) return
        val previous = env.ledger.latestCursor(target) ?: 0
        val delivered = journal.deliveredCursor(scope, target)
        val unseen = !journal.seen(scope, event.notificationId)
        if (cursor == null && !unseen) { reconcile(env); return }
        val unread = env.ledger.observePush(target, cursor, event.notificationId)
        val advanced = if (cursor == null) unseen else unseen && cursor >= previous && cursor > delivered
        journal.remember(scope, event.notificationId, target, cursor?.takeIf { advanced })
        if (unread && advanced && journal.repliesEnabled(scope) && canPost(env, NotificationChannels.MESSAGES)) {
            postReply(env, scope, event.push, alert = !VisibleConversation.isVisible(target))
        }
        reconcile(env)
    }

    private fun room(env: Env, journal: PushJournal, scope: String, event: PushEvent.Room) {
        if (journal.seen(scope, event.notificationId)) return
        journal.remember(scope, event.notificationId)
        if (VisibleConversation.isVisible(event.roomId) || !journal.repliesEnabled(scope) || !canPost(env, NotificationChannels.MESSAGES)) return
        postRoom(env, scope, event.push)
        reconcile(env)
    }

    /** An answer of Iris Chat: about the conversation, so it does not count as a message of an agent. */
    private fun chat(env: Env, journal: PushJournal, scope: String, event: PushEvent.Chat) {
        if (journal.seen(scope, event.notificationId)) return
        journal.remember(scope, event.notificationId)
        val chat = OrchestratorApp.from(env.context).graph.session.value?.chat
        chat?.changedElsewhere(event.conversation)
        if (chat?.watched(event.conversation) == true || !canPost(env, NotificationChannels.CHAT)) return
        ChatNotifications.post(env.context, event)
    }

    private fun approval(env: Env, journal: PushJournal, scope: String, event: PushEvent.Approval) {
        if (journal.seen(scope, event.notificationId)) return
        journal.remember(scope, event.notificationId)
        if (journal.isResolved(scope, ItemKeys.approval(event.requestId))) return
        if (event.expiresAt != null && event.expiresAt <= System.currentTimeMillis()) return
        if (!canPost(env, NotificationChannels.NEEDS_YOU)) return
        postApproval(env, scope, event)
        reconcile(env)
    }

    private fun question(env: Env, journal: PushJournal, scope: String, event: PushEvent.Question) {
        if (journal.seen(scope, event.notificationId)) return
        journal.remember(scope, event.notificationId)
        if (journal.isResolved(scope, ItemKeys.prompt(event.promptId)) || !canPost(env, NotificationChannels.NEEDS_YOU)) return
        postQuestion(env, scope, event, alert = !VisibleConversation.isVisible(event.sessionId))
        reconcile(env)
    }

    private fun attention(env: Env, journal: PushJournal, scope: String, event: PushEvent.Attention) {
        if (journal.seen(scope, event.notificationId)) return
        journal.remember(scope, event.notificationId)
        if (event.noticeId?.let { journal.isResolved(scope, ItemKeys.notice(it)) } == true || !canPost(env, NotificationChannels.NEEDS_YOU)) return
        postAttention(env, scope, event, alert = !VisibleConversation.isVisible(event.sessionId))
        reconcile(env)
    }

    private fun quota(env: Env, journal: PushJournal, scope: String, event: PushEvent.Quota) {
        if (journal.seen(scope, event.notificationId)) return
        journal.remember(scope, event.notificationId)
        if (event.resetsAt != null && event.resetsAt <= System.currentTimeMillis()) return
        if (!canPost(env, NotificationChannels.QUOTA)) return
        postQuota(env, scope, event)
        reconcile(env)
    }

    private fun banked(env: Env, journal: PushJournal, scope: String, event: PushEvent.BankedReset) {
        if (journal.seen(scope, event.notificationId)) return
        journal.remember(scope, event.notificationId)
        if (event.endsAt != null && event.endsAt <= System.currentTimeMillis()) return
        if (!canPost(env, NotificationChannels.QUOTA)) return
        postBanked(env, scope, event)
        reconcile(env)
    }

    private fun quotaReset(env: Env, journal: PushJournal, scope: String, event: PushEvent.QuotaReset) {
        if (journal.seen(scope, event.notificationId)) return
        journal.remember(scope, event.notificationId)
        if (event.detectedAt != null && event.detectedAt + QUOTA_RESET_SHOW_MS <= System.currentTimeMillis()) return
        if (!canPost(env, NotificationChannels.QUOTA)) return
        postQuotaReset(env, scope, event)
        reconcile(env)
    }

    private fun accountLogin(env: Env, journal: PushJournal, scope: String, event: PushEvent.AccountLogin) {
        if (journal.seen(scope, event.notificationId)) return
        journal.remember(scope, event.notificationId)
        if (!canPost(env, NotificationChannels.NEEDS_YOU)) return
        postAccountLogin(env, scope, event)
        reconcile(env)
    }

    // ---- Reconcile -------------------------------------------------------------------------------------

    /** The server snapshots changed ([NotificationSync]). */
    fun updateSnapshots(context: Context, value: Snapshots) {
        snapshots = value
        reconcile(context)
    }

    /** Re-applies the ledger, snapshots and tombstones to what is shown (after a read, a policy change, a pairing change). */
    @Synchronized
    fun reconcile(context: Context) = reconcile(env(context))

    @Synchronized
    private fun reconcile(env: Env) {
        val scope = env.scope
        val journal = journal(env.context)
        val input = ReconcileInput(
            scope = scope,
            repliesEnabled = scope != null && journal.repliesEnabled(scope),
            unread = if (scope == null) emptySet() else env.ledger.unreadIds(),
            snapshots = snapshots,
            resolved = if (scope == null) emptySet() else journal.resolved(scope),
        )
        val active = env.manager.activeNotifications.toList()
        val shown = shown(active)
        val plan = planReconcile(shown, input)
        plan.cancel.forEach { cancel(env, it.tag, it.id) }
        if (scope == null) { cancelSummaries(env, active); return }
        badge(env, scope, plan.badge, active)
        for (group in listOf(GROUP_NEEDS_YOU, GROUP_MESSAGES)) groupSummary(env, scope, group, plan.groups[group].orEmpty(), active)
    }

    /** What is on screen: the system's list plus what this process posted moments ago. */
    private fun shown(active: List<StatusBarNotification>): List<Shown> {
        val now = System.currentTimeMillis()
        val listed = active.map { it.toShown() }
        val keys = listed.map { key(it.tag, it.id) }.toSet()
        posted.entries.removeIf { (k, v) -> k in keys || now - v.postedAt > POSTED_GRACE_MS }
        return listed + posted.values
    }

    private fun StatusBarNotification.toShown(): Shown {
        val extras = notification.extras
        return Shown(
            tag = tag, id = id, kind = extras.getString(EXTRA_KIND), scope = extras.getString(EXTRA_SCOPE),
            target = extras.getString(EXTRA_TARGET), pushId = extras.getString(EXTRA_PUSH_ID), item = extras.getString(EXTRA_ITEM),
            postedAt = postTime, groupSummary = notification.flags and Notification.FLAG_GROUP_SUMMARY != 0, group = notification.group,
            quotaSlot = extras.getString(EXTRA_QUOTA_SLOT), threshold = extras.getDouble(EXTRA_THRESHOLD, Double.NaN).takeIf { !it.isNaN() },
            number = notification.number, openTarget = extras.getString(EXTRA_OPEN_TARGET),
        )
    }

    private fun badge(env: Env, scope: String, badge: Badge?, active: List<StatusBarNotification>) {
        val existing = active.firstOrNull { it.tag == Tags.UNREAD && it.id == NotificationIds.UNREAD }
        if (badge == null) { if (existing != null || posted.containsKey(key(Tags.UNREAD, NotificationIds.UNREAD))) cancel(env, Tags.UNREAD, NotificationIds.UNREAD); return }
        if (!canPost(env, NotificationChannels.BACKGROUND)) return
        if (existing != null && existing.notification.number == badge.count && existing.notification.extras.getString(EXTRA_OPEN_TARGET) == badge.openTarget &&
            existing.notification.extras.getString(EXTRA_SCOPE) == scope) return
        val c = env.context
        val text = c.resources.getQuantityString(R.plurals.push_unread_text, badge.count, badge.count)
        val link = badge.openTarget?.let(DeepLinks::chat) ?: INBOX_LINK
        val notification = NotificationChannels.builder(c, NotificationChannels.BACKGROUND)
            .setContentTitle(c.getString(R.string.push_unread_title)).setContentText(text)
            .setContentIntent(openIntent(c, link))
            .setNumber(badge.count).setAutoCancel(false)
            .setOnlyAlertOnce(true).setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .addExtras(meta(ShownKind.UNREAD, scope).apply { badge.openTarget?.let { putString(EXTRA_OPEN_TARGET, it) } })
            .build()
        post(env, Tags.UNREAD, NotificationIds.UNREAD, notification, Shown(Tags.UNREAD, NotificationIds.UNREAD, ShownKind.UNREAD, scope, number = badge.count, openTarget = badge.openTarget))
    }

    /**
     * A bundle summary for a channel once it has two notifications (Android groups them under it). It stays
     * while any child is left and goes with the last one: cancelling a summary also cancels its children.
     */
    private fun groupSummary(env: Env, scope: String, group: String, children: List<Shown>, active: List<StatusBarNotification>) {
        val tag = Tags.group(group)
        val existing = active.firstOrNull { it.tag == tag && it.id == NotificationIds.GROUP }
        val shown = existing != null || posted.containsKey(key(tag, NotificationIds.GROUP))
        if (children.isEmpty()) {
            if (shown) cancel(env, tag, NotificationIds.GROUP)
            return
        }
        if (children.size < 2 && !shown) return
        val c = env.context
        val text = if (group == GROUP_NEEDS_YOU) needsYouText(c, needsYouCounts(children))
            else c.resources.getQuantityString(R.plurals.push_group_messages, children.size, children.size)
        if (existing?.notification?.extras?.getString(EXTRA_SUMMARY) == text && existing.notification.extras.getString(EXTRA_SCOPE) == scope) return
        // Counts by kind are not sensitive: the lock screen shows them instead of a blank "Iris".
        val public = NotificationChannels.builder(c, group).setContentTitle(text).build()
        val notification = NotificationChannels.builder(c, group)
            .setContentTitle(text).setPublicVersion(public)
            .setContentIntent(openIntent(c, if (group == GROUP_NEEDS_YOU) OVERVIEW_LINK else INBOX_LINK))
            .setGroup(group).setGroupSummary(true).setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
            .setOnlyAlertOnce(true).setSilent(true).setAutoCancel(false)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .addExtras(meta(ShownKind.GROUP, scope).apply { putInt(EXTRA_COUNT, children.size); putString(EXTRA_SUMMARY, text) })
            .build()
        post(env, tag, NotificationIds.GROUP, notification, Shown(tag, NotificationIds.GROUP, ShownKind.GROUP, scope, groupSummary = true, group = group))
    }

    /** "1 access request · 2 questions": what needs the operator, by kind, without host, agent or text. */
    private fun needsYouText(c: Context, counts: NeedsYouCounts): String = listOfNotNull(
        counts.approvals.takeIf { it > 0 }?.let { c.resources.getQuantityString(R.plurals.push_count_approvals, it, it) },
        counts.questions.takeIf { it > 0 }?.let { c.resources.getQuantityString(R.plurals.push_count_questions, it, it) },
        counts.alerts.takeIf { it > 0 }?.let { c.resources.getQuantityString(R.plurals.push_count_alerts, it, it) },
        counts.other.takeIf { it > 0 }?.let { c.resources.getQuantityString(R.plurals.push_group_needs_you, it, it) },
    ).joinToString(" · ")

    private fun cancelSummaries(env: Env, active: List<StatusBarNotification>) {
        active.filter { it.notification.extras.getString(EXTRA_KIND) in setOf(ShownKind.UNREAD, ShownKind.GROUP) }.forEach { cancel(env, it.tag, it.id) }
        posted.values.filter { it.kind in setOf(ShownKind.UNREAD, ShownKind.GROUP) }.toList().forEach { cancel(env, it.tag, it.id) }
    }

    // ---- Posting ---------------------------------------------------------------------------------------

    private fun postReply(env: Env, scope: String, push: ConversationPush, alert: Boolean) {
        val c = env.context
        val target = push.targetId
        val tag = Tags.chat(target)
        val sender = agentName(c, push)
        val text = push.summary ?: c.getString(R.string.push_new_reply)
        val lines = appendNotificationLine(history(env, tag, NotificationIds.REPLY), NotificationLine(sender, text, push.time ?: System.currentTimeMillis()))
        val public = NotificationChannels.builder(c, NotificationChannels.MESSAGES)
            .setContentTitle(c.getString(R.string.push_replied_public, sender)).build()
        val builder = NotificationChannels.builder(c, NotificationChannels.MESSAGES)
            .setContentTitle(sender).setContentText(text)
            .setStyle(conversationStyle(c, null, lines))
            .setContentIntent(openIntent(c, DeepLinks.chat(target)))
            .setGroup(GROUP_MESSAGES).setNumber(0).setAutoCancel(false)
            .setOnlyAlertOnce(!alert).setSilent(!alert)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setPublicVersion(public)
            .addExtras(meta(ShownKind.REPLY, scope, target, push.notificationId).apply { env.ledger.latestCursor(target)?.let { putLong(EXTRA_CURSOR, it) } })
        NotificationActions.addConversationActions(c, builder, scope, tag, NotificationIds.REPLY, push)
        post(env, tag, NotificationIds.REPLY, builder.build(), Shown(tag, NotificationIds.REPLY, ShownKind.REPLY, scope, target, push.notificationId, group = GROUP_MESSAGES))
    }

    /** One conversation notification per room (MessagingStyle, the newest six pushes); "Mark read" covers the newest. */
    private fun postRoom(env: Env, scope: String, push: ConversationPush) {
        val c = env.context
        val roomId = push.targetId
        val tag = Tags.room(roomId)
        val existing = env.manager.activeNotifications.firstOrNull { it.tag == tag && it.id == NotificationIds.ROOM }?.notification
        val sender = readableAgentTitle(push.sender) ?: c.getString(R.string.push_agent)
        val title = push.title ?: c.getString(R.string.push_group_chat)
        // The notification already names the room and the sender: the line says what happened (or the excerpt the server sent).
        val line = roomExcerpt(push.summary, push.title) ?: c.getString(when (push.reason) {
            "mention" -> R.string.push_room_mention
            "reply" -> R.string.push_room_reply
            "request" -> R.string.push_room_request
            else -> R.string.push_room_message
        })
        val lines = appendNotificationLine(history(env, tag, NotificationIds.ROOM), NotificationLine(sender, line, push.time ?: System.currentTimeMillis()))
        val through = listOfNotNull(existing?.extras?.getString(EXTRA_ROOM_THROUGH), push.ts).maxOrNull()
        val public = NotificationChannels.builder(c, NotificationChannels.MESSAGES)
            .setContentTitle(c.getString(R.string.push_room_public, title)).build()
        val builder = NotificationChannels.builder(c, NotificationChannels.MESSAGES)
            .setContentTitle(title).setContentText(lines.last().text)
            .setStyle(conversationStyle(c, title, lines))
            .setContentIntent(openIntent(c, DeepLinks.chat(PushTarget.Room(roomId).storageKey)))
            .setGroup(GROUP_MESSAGES).setCategory(NotificationCompat.CATEGORY_MESSAGE).setAutoCancel(true)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setPublicVersion(public)
            .addExtras(meta(ShownKind.ROOM, scope, roomId, push.notificationId).apply { through?.let { putString(EXTRA_ROOM_THROUGH, it) } })
        NotificationActions.addConversationActions(c, builder, scope, tag, NotificationIds.ROOM, push.copy(ts = through))
        post(env, tag, NotificationIds.ROOM, builder.build(), Shown(tag, NotificationIds.ROOM, ShownKind.ROOM, scope, roomId, push.notificationId, group = GROUP_MESSAGES))
    }

    private fun postApproval(env: Env, scope: String, event: PushEvent.Approval) {
        val c = env.context
        val tag = Tags.approval(event.requestId)
        // Collapsed, the row already says who asks, from where and until when; the hint only comes expanded.
        val title = event.fqdn?.let { c.getString(R.string.push_approval_host, it) } ?: c.getString(R.string.push_approval_unknown_host)
        val expires = event.expiresAt?.let { c.getString(R.string.push_approval_expires, time(c, it)) }
        val details = listOfNotNull(
            event.requestIp?.let { c.getString(R.string.push_approval_from, it) },
            Engine.of(event.engine).label.takeIf { it.isNotEmpty() },
            expires,
        ).joinToString(" · ")
        val body = listOf(details, c.getString(R.string.push_approval_hint)).filter { it.isNotBlank() }.joinToString("\n")
        val link = DeepLinks.approval(event.requestId)
        // Public: no host or address, but the deadline is not sensitive.
        val public = NotificationChannels.builder(c, NotificationChannels.NEEDS_YOU)
            .setContentTitle(c.getString(R.string.push_approval_unknown_host)).apply { expires?.let { setContentText(it) } }.build()
        val builder = NotificationChannels.builder(c, NotificationChannels.NEEDS_YOU)
            .setContentTitle(title).setContentText(details.ifEmpty { null })
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setCategory(NEEDS_YOU_CATEGORY)
            .setContentIntent(openIntent(c, link))
            .setGroup(GROUP_NEEDS_YOU).setAutoCancel(false)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setPublicVersion(public)
            .addExtras(meta(ShownKind.APPROVAL, scope, event.requestId.toString(), event.notificationId).apply { putString(EXTRA_ITEM, event.requestId.toString()) })
        event.expiresAt?.let { builder.setTimeoutAfter((it - System.currentTimeMillis()).coerceAtLeast(1)) }
        event.requestedAt?.let { builder.setWhen(it).setShowWhen(true) }
        NotificationActions.addApprovalActions(c, builder, scope, tag, event.requestId, link)
        post(env, tag, NotificationIds.APPROVAL, builder.build(),
            Shown(tag, NotificationIds.APPROVAL, ShownKind.APPROVAL, scope, event.requestId.toString(), event.notificationId, event.requestId.toString(), group = GROUP_NEEDS_YOU))
    }

    private fun postQuestion(env: Env, scope: String, event: PushEvent.Question, alert: Boolean) {
        val c = env.context
        val push = event.push
        val tag = Tags.prompt(event.sessionId, event.promptId)
        val agent = agentName(c, push)
        val summary = push.summary ?: c.getString(R.string.push_question_fallback)
        val buttons = questionButtons(event.choices, event.allowsText, event.choicesOverflow)
        val text = if (buttons.moreInChat) summary + "\n" + c.getString(R.string.push_question_more_in_chat) else summary
        val public = NotificationChannels.builder(c, NotificationChannels.NEEDS_YOU)
            .setContentTitle(c.getString(R.string.push_question_public, agent)).build()
        val builder = NotificationChannels.builder(c, NotificationChannels.NEEDS_YOU)
            .setContentTitle(c.getString(R.string.push_question_title, agent)).setContentText(summary)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(openIntent(c, DeepLinks.chat(event.sessionId)))
            .setGroup(GROUP_NEEDS_YOU).setAutoCancel(false)
            .setOnlyAlertOnce(!alert).setSilent(!alert)
            .setCategory(NEEDS_YOU_CATEGORY)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setPublicVersion(public)
            .addExtras(meta(ShownKind.QUESTION, scope, event.sessionId, event.notificationId).apply { putString(EXTRA_ITEM, event.promptId) })
        push.time?.let { builder.setWhen(it).setShowWhen(true) }
        NotificationActions.addQuestionActions(c, builder, scope, tag, event, buttons)
        post(env, tag, NotificationIds.QUESTION, builder.build(),
            Shown(tag, NotificationIds.QUESTION, ShownKind.QUESTION, scope, event.sessionId, event.notificationId, event.promptId, group = GROUP_NEEDS_YOU))
    }

    private fun postAttention(env: Env, scope: String, event: PushEvent.Attention, alert: Boolean) {
        val c = env.context
        val push = event.push
        val tag = event.noticeId?.let { Tags.notice(event.sessionId, it) } ?: Tags.attention(event.sessionId)
        val agent = agentName(c, push)
        val severity = when (push.severity) {
            "important" -> R.string.push_severity_important
            "critical" -> R.string.push_severity_critical
            "blocker" -> R.string.push_severity_blocker
            else -> null
        }
        val title = severity?.let { c.getString(R.string.push_attention_title_severity, agent, c.getString(it)) } ?: c.getString(R.string.push_attention_title, agent)
        val text = push.summary ?: c.getString(R.string.push_attention_fallback)
        val public = NotificationChannels.builder(c, NotificationChannels.NEEDS_YOU)
            .setContentTitle(title).build()
        val builder = NotificationChannels.builder(c, NotificationChannels.NEEDS_YOU)
            .setContentTitle(title).setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(openIntent(c, DeepLinks.chat(event.sessionId)))
            .setGroup(GROUP_NEEDS_YOU).setAutoCancel(true)
            .setOnlyAlertOnce(!alert).setSilent(!alert)
            .setCategory(NEEDS_YOU_CATEGORY)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setPublicVersion(public)
            .addExtras(meta(ShownKind.ATTENTION, scope, event.sessionId, event.notificationId).apply { event.noticeId?.let { putString(EXTRA_ITEM, it) } })
        NotificationActions.addConversationActions(c, builder, scope, tag, NotificationIds.ATTENTION, push, markRead = false)
        post(env, tag, NotificationIds.ATTENTION, builder.build(),
            Shown(tag, NotificationIds.ATTENTION, ShownKind.ATTENTION, scope, event.sessionId, event.notificationId, event.noticeId, group = GROUP_NEEDS_YOU))
    }

    /** One warning per account; it times out at the window's reset and goes when a refetch shows it below the threshold. */
    private fun postBanked(env: Env, scope: String, event: PushEvent.BankedReset) {
        val c = env.context
        val tag = Tags.banked(event.accountId, event.occasion)
        val title = c.getString(if (event.occasion == "use_now") R.string.push_banked_title_use else R.string.push_banked_title_expiry)
        val text = event.summary ?: event.endsAt?.let { c.getString(R.string.push_banked_expires, time(c, it)) } ?: c.getString(R.string.push_banked_public)
        val public = NotificationChannels.builder(c, NotificationChannels.QUOTA)
            .setContentTitle(title).setContentText(c.getString(R.string.push_banked_public)).build()
        val builder = NotificationChannels.builder(c, NotificationChannels.QUOTA)
            .setContentTitle(title).setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(openIntent(c, DeepLinks.quotas("claude", event.accountId)))
            .setCategory(NotificationCompat.CATEGORY_REMINDER).setAutoCancel(true)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setPublicVersion(public)
            .addExtras(meta(ShownKind.BANKED, scope, event.accountId, event.notificationId))
        event.accountLabel?.let { builder.setSubText(it) }
        event.endsAt?.let { builder.setTimeoutAfter((it - System.currentTimeMillis()).coerceAtLeast(1)) }
        post(env, tag, NotificationIds.BANKED, builder.build(),
            Shown(tag, NotificationIds.BANKED, ShownKind.BANKED, scope, event.accountId, event.notificationId))
    }

    /** Good news, once per detected reset; it times out a day after detection. */
    private fun postQuotaReset(env: Env, scope: String, event: PushEvent.QuotaReset) {
        val c = env.context
        val tag = Tags.quotaReset(event.accountId)
        val title = c.getString(R.string.push_quota_reset_title)
        val text = event.summary ?: c.getString(R.string.push_quota_reset_public)
        val public = NotificationChannels.builder(c, NotificationChannels.QUOTA)
            .setContentTitle(title).setContentText(c.getString(R.string.push_quota_reset_public)).build()
        val builder = NotificationChannels.builder(c, NotificationChannels.QUOTA)
            .setContentTitle(title).setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(openIntent(c, DeepLinks.quotas(event.engine, event.accountId)))
            .setCategory(NotificationCompat.CATEGORY_STATUS).setAutoCancel(true)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setPublicVersion(public)
            .addExtras(meta(ShownKind.QUOTA_RESET, scope, event.accountId, event.notificationId))
        event.accountLabel?.let { builder.setSubText(it) }
        val until = (event.detectedAt ?: System.currentTimeMillis()) + QUOTA_RESET_SHOW_MS
        builder.setTimeoutAfter((until - System.currentTimeMillis()).coerceAtLeast(1))
        post(env, tag, NotificationIds.QUOTA_RESET, builder.build(),
            Shown(tag, NotificationIds.QUOTA_RESET, ShownKind.QUOTA_RESET, scope, event.accountId, event.notificationId))
    }

    /** A sign-in only the operator can repair; a tap opens the account. */
    private fun postAccountLogin(env: Env, scope: String, event: PushEvent.AccountLogin) {
        val c = env.context
        val tag = Tags.accountLogin(event.accountId)
        val title = c.getString(R.string.push_account_login_title)
        val text = event.accountLabel?.let { c.getString(R.string.push_account_login_text, it) } ?: event.summary ?: c.getString(R.string.push_account_login_public)
        val public = NotificationChannels.builder(c, NotificationChannels.NEEDS_YOU)
            .setContentTitle(title).setContentText(c.getString(R.string.push_account_login_public)).build()
        val builder = NotificationChannels.builder(c, NotificationChannels.NEEDS_YOU)
            .setContentTitle(title).setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(openIntent(c, DeepLinks.quotas(event.engine, event.accountId)))
            .setCategory(NEEDS_YOU_CATEGORY).setAutoCancel(true)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setPublicVersion(public)
            .addExtras(meta(ShownKind.ACCOUNT_LOGIN, scope, event.accountId, event.notificationId))
        post(env, tag, NotificationIds.ACCOUNT_LOGIN, builder.build(),
            Shown(tag, NotificationIds.ACCOUNT_LOGIN, ShownKind.ACCOUNT_LOGIN, scope, event.accountId, event.notificationId))
    }

    private fun postQuota(env: Env, scope: String, event: PushEvent.Quota) {
        val c = env.context
        val tag = Tags.quota(event.engine, event.accountId)
        val engine = Engine.of(event.engine).label.ifEmpty { event.engine.replaceFirstChar { it.uppercase() } }
        // The server names short, weekly and monthly windows; an unknown one gets no (possibly wrong) label.
        val window = when (event.window) {
            "short" -> R.string.push_quota_window_short
            "weekly" -> R.string.push_quota_window_weekly
            "monthly" -> R.string.push_quota_window_monthly
            else -> null
        }?.let(c::getString)
        val text = listOfNotNull(
            event.usedPercent?.let { used -> window?.let { c.getString(R.string.push_quota_used, it, used.roundToInt()) } ?: c.getString(R.string.push_quota_used_plain, used.roundToInt()) } ?: window,
            event.resetsAt?.let { c.getString(R.string.push_quota_resets, time(c, it)) },
        ).joinToString(" · ")
        val public = NotificationChannels.builder(c, NotificationChannels.QUOTA)
            .setContentTitle(c.getString(R.string.push_quota_title, engine)).setContentText(c.getString(R.string.push_quota_public)).build()
        val builder = NotificationChannels.builder(c, NotificationChannels.QUOTA)
            .setContentTitle(c.getString(R.string.push_quota_title, engine)).setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(openIntent(c, DeepLinks.quotas(event.engine, event.accountId)))
            .setCategory(NotificationCompat.CATEGORY_STATUS).setAutoCancel(true)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setPublicVersion(public)
            .addExtras(meta(ShownKind.QUOTA, scope, event.accountId, event.notificationId).apply {
                putString(EXTRA_QUOTA_SLOT, event.slot); event.threshold?.let { putDouble(EXTRA_THRESHOLD, it) }
            })
        event.accountLabel?.let { builder.setSubText(it) }
        event.resetsAt?.let { builder.setTimeoutAfter((it - System.currentTimeMillis()).coerceAtLeast(1)) }
        post(env, tag, NotificationIds.QUOTA, builder.build(),
            Shown(tag, NotificationIds.QUOTA, ShownKind.QUOTA, scope, event.accountId, event.notificationId, quotaSlot = event.slot, threshold = event.threshold))
    }

    /** "Not sent" for a notification action whose write the server refused for good. */
    @Synchronized
    fun notSent(context: Context, entryId: String, conversation: String, title: String, deny: Long?, error: String?) {
        val env = env(context)
        val scope = env.scope ?: return
        val channel = if (deny != null) NotificationChannels.NEEDS_YOU else NotificationChannels.MESSAGES
        if (!canPost(env, channel)) return
        val c = env.context
        val reason = notSentReason(error)
        val because = c.getString(when (reason) {
            NotSentReason.Gone -> R.string.push_not_sent_reason_gone
            NotSentReason.NotAllowed -> R.string.push_not_sent_reason_not_allowed
            NotSentReason.Settled -> R.string.push_not_sent_reason_settled
            NotSentReason.Refused -> R.string.push_not_sent_reason_refused
        })
        // A retry makes sense only when the target still waits; otherwise the next step is to look at it.
        val retry = reason == NotSentReason.Refused || reason == NotSentReason.NotAllowed
        val text = if (deny != null) {
            c.getString(R.string.push_not_sent_deny, because) + " " + c.getString(if (retry) R.string.push_not_sent_next_request_retry else R.string.push_not_sent_next_request_state)
        } else {
            (if (title.isNotBlank()) c.getString(R.string.push_not_sent_reply, title, because) else c.getString(R.string.push_not_sent_reply_unnamed, because)) +
                " " + c.getString(if (retry) R.string.push_not_sent_next_chat_retry else R.string.push_not_sent_next_chat_state)
        }
        val link = deny?.let(DeepLinks::approval) ?: DeepLinks.chat(conversation)
        val tag = Tags.notSent(entryId)
        val public = NotificationChannels.builder(c, channel)
            .setContentTitle(c.getString(R.string.push_not_sent_title))
            .setContentText(c.getString(if (deny != null) R.string.push_not_sent_public_deny else R.string.push_not_sent_public_reply)).build()
        val notification = NotificationChannels.builder(c, channel)
            .setContentTitle(c.getString(R.string.push_not_sent_title)).setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(openIntent(c, link)).setAutoCancel(true)
            .setCategory(NotificationCompat.CATEGORY_ERROR)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setPublicVersion(public)
            .addExtras(meta(ShownKind.NOT_SENT, scope, conversation, null))
            .build()
        post(env, tag, NotificationIds.NOT_SENT, notification, Shown(tag, NotificationIds.NOT_SENT, ShownKind.NOT_SENT, scope, conversation))
    }

    /** A notification action finished locally (reply queued, read, denied): its notification goes now. */
    @Synchronized
    fun dismiss(context: Context, tag: String?, id: Int) {
        val env = env(context)
        cancel(env, tag, id)
        reconcile(env)
    }

    // ---- Helpers ---------------------------------------------------------------------------------------

    private fun meta(kind: String, scope: String, target: String? = null, pushId: String? = null) = Bundle().apply {
        putString(EXTRA_KIND, kind); putString(EXTRA_SCOPE, scope)
        target?.let { putString(EXTRA_TARGET, it) }
        pushId?.let { putString(EXTRA_PUSH_ID, it) }
    }

    private fun key(tag: String?, id: Int) = "$tag#$id"

    /** The agent a direct push is about (replies, questions and alerts name it the same way). */
    private fun agentName(c: Context, push: ConversationPush): String = readableAgentTitle(push.sender) ?: readableAgentTitle(push.title) ?: c.getString(R.string.push_agent)

    /**
     * One Do Not Disturb class for everything in `needs_you` (approvals, questions, alerts): `reminder`, which
     * priority mode can let through on its own. Replies and rooms are `message`, quota `status`.
     */
    private const val NEEDS_YOU_CATEGORY = NotificationCompat.CATEGORY_REMINDER

    private fun post(env: Env, tag: String, id: Int, notification: Notification, shown: Shown): Boolean {
        if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(env.context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return false
        return try {
            NotificationManagerCompat.from(env.context).notify(tag, id, notification)
            posted.remove(key(tag, id)); posted[key(tag, id)] = shown.copy(postedAt = System.currentTimeMillis())
            true
        } catch (_: SecurityException) {
            // The permission may be revoked between the check and the Binder call.
            false
        }
    }

    private fun cancel(env: Env, tag: String?, id: Int) {
        env.manager.cancel(tag, id)
        posted.remove(key(tag, id))
    }

    private fun canPost(env: Env, channel: String): Boolean =
        NotificationManagerCompat.from(env.context).areNotificationsEnabled() && NotificationChannels.allowed(env.manager, channel) &&
            (Build.VERSION.SDK_INT < 33 || ContextCompat.checkSelfPermission(env.context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)

    /** The lines of a conversation notification still on screen (replies and room messages pile up, newest six). */
    private fun history(env: Env, tag: String, id: Int): List<NotificationLine> {
        val existing = env.manager.activeNotifications.firstOrNull { it.tag == tag && it.id == id }?.notification ?: return emptyList()
        return NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(existing)?.messages.orEmpty()
            .map { NotificationLine(it.person?.name?.toString(), it.text?.toString().orEmpty(), it.timestamp) }
    }

    /** MessagingStyle with the operator as the device user; each line names its sender. */
    private fun conversationStyle(context: Context, groupTitle: String?, lines: List<NotificationLine>): NotificationCompat.MessagingStyle {
        val self = Person.Builder().setKey("self").setName(context.getString(R.string.push_you)).build()
        val style = NotificationCompat.MessagingStyle(self).setGroupConversation(groupTitle != null)
        if (groupTitle != null) style.setConversationTitle(groupTitle)
        lines.forEach { line ->
            style.addMessage(line.text, line.time, Person.Builder().setName(line.sender ?: context.getString(R.string.push_agent)).build())
        }
        return style
    }

    /** Opens [link] in the app (`orchestrator://…`, navigation); distinct per link. */
    fun openIntent(context: Context, link: String): PendingIntent {
        val intent = Intent(Intent.ACTION_VIEW, link.toUri(), context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        return PendingIntent.getActivity(context, link.hashCode(), intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    private fun time(context: Context, at: Long): String {
        val sameDay = DateUtils.isToday(at)
        return DateUtils.formatDateTime(context, at, DateUtils.FORMAT_SHOW_TIME or if (sameDay) 0 else DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_ABBREV_MONTH)
    }

    /** Overview lists everything that waits, access requests and sign-ins too; the messages are with the agents. */
    private const val OVERVIEW_LINK = "orchestrator://overview"
    private const val INBOX_LINK = "orchestrator://inbox"

    /** Tests: forget in-memory state between cases. */
    @Synchronized
    internal fun resetForTest() { posted.clear(); snapshots = Snapshots() }
}

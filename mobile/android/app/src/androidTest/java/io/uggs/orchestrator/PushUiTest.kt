package io.uggs.orchestrator

import android.Manifest
import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationManager
import android.app.RemoteInput
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.service.notification.StatusBarNotification
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.work.Configuration
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.impl.WorkManagerImpl
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import io.uggs.orchestrator.app.MainActivity
import io.uggs.orchestrator.app.WorkOutboxScheduler
import io.uggs.orchestrator.core.network.Endpoints
import io.uggs.orchestrator.harness.CompanionTestServer
import io.uggs.orchestrator.harness.DisplayRule
import io.uggs.orchestrator.harness.Fixtures
import io.uggs.orchestrator.harness.waitForTag
import io.uggs.orchestrator.push.NotificationActions
import io.uggs.orchestrator.push.NotificationChannels
import io.uggs.orchestrator.push.NotificationIds
import io.uggs.orchestrator.push.NotificationPresenter
import io.uggs.orchestrator.push.Tags
import io.uggs.orchestrator.push.VisibleConversation
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

/**
 * Pushes end to end (AN5): the five 0.x UI cases on the 1.0 shell (notification → navigation entry
 * point; the conversation and approval sheet are AN2/AN4 stubs in this branch, so the cases stop at the
 * route), plus resolved pushes, unknown kinds, lock-screen actions and the background outbox worker.
 * FCM is never contacted: [CompanionTestServer.push] delivers the data payload the way FirebaseService does.
 */
@RunWith(AndroidJUnit4::class)
class PushUiTest {
    @get:Rule(order = 0) val server = CompanionTestServer()
    @get:Rule(order = 1) val compose = createEmptyComposeRule()
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context: Context = instrumentation.targetContext
    private val manager = context.getSystemService(NotificationManager::class.java)
    private val shade = PushShade(context)
    private var scenario: ActivityScenario<MainActivity>? = null
    private val ledger get() = server.graph.unread

    /** The session the `/agents` route lists: its reply cursor, read cursor and server unread count. */
    private val replyCursor = AtomicLong(1)
    private val readCursor = AtomicLong(0)
    @Volatile private var unreadCount: Int? = 1

    @Before fun setup() {
        shade.prepare(grant = true)
        for (method in listOf("GET", "POST")) server.on(method, "/agents") {
            val agent = JSONObject().put("id", SESSION).put("engine", "claude").put("launch_name", "Liliana").put("task_title", "Release 1.0")
                .put("presence", "idle").put("reply_cursor", replyCursor.get()).put("read_cursor", readCursor.get())
            unreadCount?.let { agent.put("unread_reply_count", it) }
            JSONObject().put("agents", JSONArray().put(agent)).put("generated_at", Instant.now().toString()).toString()
        }
        SystemClock.sleep(1_100)
    }

    @After fun close() {
        finishAll()
        shade.reset()
    }

    /**
     * Finishes every MainActivity and waits until they are gone. ActivityScenario.close() is not used: after a
     * notification's PendingIntent was sent in-process, close() waited for DESTROYED while the finishing
     * activity sat paused under the launcher (seen on API 36), although [awaitResumed] shows the open itself
     * brought exactly one MainActivity to the front.
     */
    private fun finishAll() {
        instrumentation.runOnMainSync { liveActivities().forEach { it.finish() } }
        shade.await(15_000) { activities().isEmpty() }
        scenario = null
    }

    /** A notification open must bring the app to the front: exactly one MainActivity, resumed. */
    private fun awaitResumed() {
        val deadline = SystemClock.elapsedRealtime() + 10_000
        fun resumed(): List<android.app.Activity> {
            var found = emptyList<android.app.Activity>()
            instrumentation.runOnMainSync {
                found = androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry.getInstance()
                    .getActivitiesInStage(androidx.test.runner.lifecycle.Stage.RESUMED).filterIsInstance<MainActivity>()
            }
            return found
        }
        while (SystemClock.elapsedRealtime() < deadline && !(resumed().size == 1 && activities().size == 1)) SystemClock.sleep(50)
        if (resumed().size != 1 || activities().size != 1) {
            val stack = DisplayRule.shell("dumpsys activity activities").lines().filter { "Hist" in it || "ResumedActivity" in it }.joinToString("\n")
            val blocked = DisplayRule.shell("logcat -d -t 400").lines().filter { "Background activity" in it || "BAL" in it }.takeLast(5).joinToString("\n")
            throw AssertionError("The app is not in front after a notification open: resumed=${resumed()} all=${activities()}\n$stack\n$blocked")
        }
    }

    /** Every live MainActivity instance (a notification must reuse the one on screen). */
    private fun activities(): List<android.app.Activity> {
        var found = emptyList<android.app.Activity>()
        instrumentation.runOnMainSync { found = liveActivities() }
        return found
    }

    /** On the main thread only. */
    private fun liveActivities(): List<android.app.Activity> {
        val monitor = androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry.getInstance()
        return listOf(androidx.test.runner.lifecycle.Stage.PRE_ON_CREATE, androidx.test.runner.lifecycle.Stage.CREATED, androidx.test.runner.lifecycle.Stage.STARTED,
            androidx.test.runner.lifecycle.Stage.RESUMED, androidx.test.runner.lifecycle.Stage.PAUSED, androidx.test.runner.lifecycle.Stage.STOPPED, androidx.test.runner.lifecycle.Stage.RESTARTED)
            .flatMap { monitor.getActivitiesInStage(it) }.filterIsInstance<MainActivity>().distinct()
    }

    // ---- The five mapped 0.x cases -------------------------------------------------------------------

    @Test fun unreadReplyCountDeduplicatesAndWaitsForTheRenderedReply() {
        server.seedPairing()
        launch()
        shade.await(15_000) { ledger.unreadIds() == setOf(SESSION) && ledger.unreadReplyCount(SESSION) == 1 }
        awaitBadge(1)
        assertTrue("A snapshot never creates a synthetic reply alert", shade.ofKind("reply").isEmpty())
        val counter = shade.badge()!!
        assertEquals("One unread conversation opens directly", SESSION, counter.notification.extras.getString(NotificationPresenter.EXTRA_OPEN_TARGET))
        // A repeated snapshot counts the conversation once.
        shade.await(15_000) { server.liveOpen() }
        val reads = agentReads()
        server.changed("agents")
        shade.await { agentReads() > reads }
        SystemClock.sleep(300)
        assertEquals(setOf(SESSION), ledger.unreadIds())
        assertEquals(1, ledger.unreadReplyCount(SESSION))
        assertEquals(counter.postTime, shade.badge()!!.postTime)
        // The counter opens the conversation; opening (and the transcript fetch) is not reading.
        counter.notification.contentIntent.send()
        compose.waitForTag("screen-conversation")
        awaitResumed()
        assertEquals("Opening a chat must not mark an unseen reply read", setOf(SESSION), ledger.unreadIds())
        // AN2 renders the reply and marks it read (see the AN6 notes). Here: newer replies count, one conversation stays one.
        replyCursor.set(4); unreadCount = 2
        server.changed("agents")
        shade.await(10_000) { ledger.unreadReplyCount(SESSION) == 2 }
        val again = agentReads()
        server.changed("agents")
        shade.await { agentReads() > again }
        assertEquals("Repeated delivery counts conversations once", setOf(SESSION), ledger.unreadIds())
        assertEquals(2, ledger.unreadReplyCount(SESSION))
        awaitBadge(1)
    }

    @Test fun secondPushUpdatesTheNumberWithoutChangingTheUnreadSessionSet() {
        server.seedPairing()
        launch()
        shade.await(15_000) { ledger.unreadReplyCount(SESSION) == 1 }
        awaitBadge(1)
        assertTrue("A snapshot must not create a synthetic reply alert", shade.ofKind("reply").isEmpty())
        val requests = agentReads()
        val data = payload("reply", "event_cursor" to "2", "summary" to "A second real reply in the same session.")
        server.push(data)
        shade.await { ledger.unreadReplyCount(SESSION) == 2 }
        shade.await { shade.ofKind("reply").size == 1 }
        assertEquals("Only the ledger update changes the number", requests, agentReads())
        assertEquals(setOf(SESSION), ledger.unreadIds())
        server.push(data)
        SystemClock.sleep(150)
        assertEquals(2, ledger.unreadReplyCount(SESSION))
        assertEquals(setOf(SESSION), ledger.unreadIds())
        awaitBadge(1)
    }

    @Test fun summaryNotificationIsPrivateDeduplicatedAndOpensTheConversation() {
        readCursor.set(1); unreadCount = null
        server.seedPairing()
        launch(DEEP_CHAT)
        compose.waitForTag("screen-conversation")
        shade.await(10_000) { VisibleConversation.key == SESSION }
        shade.await(10_000) { server.requests("PATCH", Endpoints.DEVICE).any { it.body.contains("\"visible_session_id\":\"$SESSION\"") } }
        shade.await(10_000) { ledger.unreadIds().isEmpty() && ledger.latestCursor(SESSION) == 1L }
        server.push(payload("reply", "event_cursor" to "2"))
        fun replies() = shade.ofKind("reply").filter { it.notification.extras.getString(NotificationPresenter.EXTRA_TARGET) == SESSION }
        shade.await { replies().singleOrNull()?.notification?.extras?.getLong(NotificationPresenter.EXTRA_CURSOR) == 2L }
        val visible = replies().single()
        assertTrue("Visible replies are recorded without another alert", visible.notification.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0)
        assertEquals(setOf(SESSION), ledger.unreadIds())
        scenario!!.moveToState(Lifecycle.State.CREATED)
        shade.await { VisibleConversation.key == null }
        shade.await(10_000) { server.requests("PATCH", Endpoints.DEVICE).any { it.body.contains("\"visible_session_id\":null") } }
        SystemClock.sleep(1_100)
        val background = payload("reply", "event_cursor" to "3", "summary" to "Restarted; all checks green.")
        server.push(background)
        shade.await { replies().singleOrNull()?.notification?.extras?.getLong(NotificationPresenter.EXTRA_CURSOR) == 3L }
        val receipt = replies().single()
        assertEquals(0, receipt.notification.flags and Notification.FLAG_ONLY_ALERT_ONCE)
        server.push(background)
        SystemClock.sleep(150)
        assertEquals("Replies in one conversation share one notification", visible.key, replies().single().key)
        assertEquals("A duplicate push does not repost the alert", receipt.postTime, replies().single().postTime)
        val shown = receipt.notification
        assertEquals(background["summary"], shade.lastText(receipt))
        assertEquals(Notification.VISIBILITY_PRIVATE, shown.visibility)
        assertEquals(context.getString(R.string.push_replied_public, "Liliana"), shown.publicVersion.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
        assertNull(shown.publicVersion.extras.getCharSequence(Notification.EXTRA_TEXT))
        scenario!!.moveToState(Lifecycle.State.RESUMED)
        shown.contentIntent.send()
        compose.waitForTag("screen-conversation")
        awaitResumed()
        shade.await { VisibleConversation.key == SESSION }
        // Reading happens in the conversation (AN2); its read clears the alert and the counter.
        ledger.markRead(SESSION, 3)
        NotificationPresenter.reconcile(context)
        shade.await { replies().isEmpty() && shade.badge() == null }
    }

    @Test fun approvalNotificationOpensTheAuthorizationsTabAndReview() {
        server.seedPairing()
        launch()
        compose.waitForTag("screen-overview")
        server.push(payload("approval"))
        shade.await { shade.find(Tags.approval(42), NotificationIds.APPROVAL) != null }
        val approval = shade.find(Tags.approval(42), NotificationIds.APPROVAL)!!.notification
        assertEquals(listOf(context.getString(R.string.push_action_deny), context.getString(R.string.push_action_review)), approval.actions.map { it.title.toString() })
        approval.actions[1].actionIntent.send()
        compose.waitForTag("sheet-approval")
        awaitResumed()
        // Again from a fresh start: tapping the notification itself opens the same sheet.
        finishAll()
        launch()
        compose.waitForTag("screen-overview")
        approval.contentIntent.send()
        compose.waitForTag("sheet-approval")
        awaitResumed()
        assertTrue("Opening never decides a request", server.requests.none { it.path.startsWith("/approvals/42/") })
    }

    @Test fun firebaseDeliversBackgroundApproval() {
        server.seedPairing()
        launch()
        compose.waitForTag("screen-overview")
        scenario!!.moveToState(Lifecycle.State.CREATED)
        val expires = Instant.now().plusSeconds(300)
        server.push(payload("approval", "expires_at" to expires.toString()))
        shade.await { shade.find(Tags.approval(42), NotificationIds.APPROVAL) != null }
        val notification = shade.find(Tags.approval(42), NotificationIds.APPROVAL)!!.notification
        assertEquals(NotificationChannels.NEEDS_YOU, notification.channelId)
        // Collapsed, the row names who asks, from where and until when (slop review P1).
        assertEquals(context.getString(R.string.push_approval_host, "jadon.example.org"), notification.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
        val collapsed = notification.extras.getCharSequence(Notification.EXTRA_TEXT).toString()
        val until = android.text.format.DateUtils.formatDateTime(context, expires.toEpochMilli(), android.text.format.DateUtils.FORMAT_SHOW_TIME)
        assertTrue(collapsed, collapsed.contains("192.0.2.42") && collapsed.contains("Claude") && collapsed.contains(context.getString(R.string.push_approval_expires, until)))
        assertTrue(notification.extras.getCharSequence(Notification.EXTRA_BIG_TEXT).toString().contains(context.getString(R.string.push_approval_hint)))
        assertEquals(NotificationCompat.CATEGORY_REMINDER, notification.category)
        assertTrue("An approval lapses with its request", notification.timeoutAfter in 280_000L..300_000L)
        val public = notification.publicVersion.extras
        assertEquals(context.getString(R.string.push_approval_unknown_host), public.getCharSequence(Notification.EXTRA_TITLE).toString())
        assertEquals("The lock screen shows the deadline but no host", context.getString(R.string.push_approval_expires, until), public.getCharSequence(Notification.EXTRA_TEXT).toString())
        assertTrue("A notification never approves", server.requests.none { it.path.startsWith("/approvals/42/") })
        scenario!!.moveToState(Lifecycle.State.RESUMED)
        notification.contentIntent.send()
        compose.waitForTag("sheet-approval")
        awaitResumed()
        assertTrue("Opening review never approves", server.requests.none { it.path.startsWith("/approvals/42/") })
    }

    // ---- New in 1.0 ----------------------------------------------------------------------------------

    @Test fun resolvedPushCancelsApprovalAndQuestion() {
        server.seedPairing()
        shade.await { server.graph.session.value != null }
        server.push(payload("approval"))
        server.push(payload("question"))
        val question = Tags.prompt(SESSION, "prompt-7")
        shade.await { shade.find(Tags.approval(42), NotificationIds.APPROVAL) != null && shade.find(question, NotificationIds.QUESTION) != null }
        assertEquals("Choices with their labels, then a typed answer", listOf("Deploy now", "Wait", context.getString(R.string.push_action_reply)),
            shade.find(question, NotificationIds.QUESTION)!!.notification.actions.map { it.title.toString() })
        shade.await { shade.groupSummary(NotificationChannels.NEEDS_YOU) != null }
        // The bundle (and its lock-screen version) says what waits, by kind (slop review P2).
        val byKind = context.resources.getQuantityString(R.plurals.push_count_approvals, 1, 1) + " · " + context.resources.getQuantityString(R.plurals.push_count_questions, 1, 1)
        val summary = shade.groupSummary(NotificationChannels.NEEDS_YOU)!!.notification
        assertEquals(byKind, summary.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
        assertEquals(byKind, summary.publicVersion.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
        shade.shot("push-needs-you")
        DisplayRule.shell("cmd statusbar collapse")
        server.push(payload("resolved"))
        shade.await { shade.find(Tags.approval(42), NotificationIds.APPROVAL) == null }
        SystemClock.sleep(300)
        assertNotNull("Another item stays (the group summary must not take it along)", shade.find(question, NotificationIds.QUESTION))
        server.push(payload("resolved", "ref" to "prompt", "target_id" to SESSION, "item_id" to "prompt-7", "resolution" to "answered"))
        shade.await { shade.find(question, NotificationIds.QUESTION) == null }
        // Out of order (FCM does not keep order): the resolution arrives first, the question never shows.
        server.push(payload("resolved", "ref" to "prompt", "target_id" to SESSION, "item_id" to "prompt-8"))
        server.push(payload("question", "prompt_id" to "prompt-8"))
        SystemClock.sleep(300)
        assertNull(shade.find(Tags.prompt(SESSION, "prompt-8"), NotificationIds.QUESTION))
        // The same for an approval whose resolution overtook it.
        server.push(payload("resolved", "item_id" to "43"))
        server.push(payload("approval", "target_id" to "43"))
        SystemClock.sleep(300)
        assertNull(shade.find(Tags.approval(43), NotificationIds.APPROVAL))
    }

    @Test fun unknownPushKindPostsNothing() {
        server.seedPairing()
        shade.await { server.graph.session.value != null }
        server.push(payload("reply", "kind" to "agent_update"))
        server.push(payload("reply", "kind" to ""))
        server.push(payload("reply", "device_id" to "another-device"))
        server.push(payload("approval", "target_id" to "not-a-number"))
        server.push(payload("resolved", "ref" to "host"))
        server.push(payload("question", "prompt_id" to ""))
        server.push(payload("reply") - "notification_id")
        server.push(emptyMap())
        SystemClock.sleep(500)
        assertTrue("Nothing was posted: ${manager.activeNotifications.map { it.tag }}", manager.activeNotifications.isEmpty())
        assertTrue(ledger.unreadIds().isEmpty())
    }

    @Test fun lockScreenActionsRequireUnlock() {
        server.seedPairing()
        shade.await { server.graph.session.value != null }
        server.push(payload("reply"))
        server.push(payload("question"))
        server.push(payload("approval"))
        server.push(payload("attention"))
        server.push(payload("room"))
        server.push(payload("quota"))
        val expected = listOf(Tags.chat(SESSION), Tags.prompt(SESSION, "prompt-7"), Tags.approval(42), Tags.notice(SESSION, "notice-3"), Tags.room(ROOM), Tags.quota("codex", "5"))
        shade.await { expected.all { tag -> manager.activeNotifications.any { it.tag == tag } } }
        val markRead = context.getString(R.string.push_action_mark_read)
        var checked = 0
        for (sbn in manager.activeNotifications.filter { it.tag in expected }) {
            val n = sbn.notification
            assertEquals(sbn.tag, Notification.VISIBILITY_PRIVATE, n.visibility)
            assertNotNull("${sbn.tag} has a lock-screen version", n.publicVersion)
            val public = listOfNotNull(n.publicVersion.extras.getCharSequence(Notification.EXTRA_TITLE), n.publicVersion.extras.getCharSequence(Notification.EXTRA_TEXT)).joinToString(" ")
            for (secret in listOf("DNS fixed", "migration", "database", "jadon", "192.0.2.42", "team@example.org")) assertFalse("${sbn.tag}: $public", public.contains(secret))
            for (action in n.actions.orEmpty()) {
                checked++
                if (Build.VERSION.SDK_INT >= 31) assertEquals("${sbn.tag} › ${action.title}", action.title.toString() != markRead, action.isAuthenticationRequired)
            }
        }
        assertTrue("Every kind with actions was checked", checked >= 9)
        assertTrue(NotificationActions.requiresUnlock(io.uggs.orchestrator.domain.PushActionKind.Reply))
        assertFalse(NotificationActions.requiresUnlock(io.uggs.orchestrator.domain.PushActionKind.MarkRead))
        if (InstrumentationRegistry.getArguments().getString("lockScreen") == "true") lockScreenShot()
    }

    @SuppressLint("RestrictedApi")
    @Test fun outboxWorkerSendsAfterReconnectInBackground() {
        val config = Configuration.Builder().setExecutor(SynchronousExecutor()).setMinimumLoggingLevel(android.util.Log.DEBUG).build()
        WorkManagerTestInitHelper.initializeTestWorkManager(context, config)
        try {
            server.seedPairing()
            shade.await { server.graph.session.value != null }
            server.available.set(false)
            server.push(payload("reply"))
            server.push(payload("approval"))
            shade.await { shade.find(Tags.chat(SESSION), NotificationIds.REPLY) != null && shade.find(Tags.approval(42), NotificationIds.APPROVAL) != null }
            // A typed reply from the shade, then Deny: each only writes an outbox op and schedules the worker.
            val reply = shade.find(Tags.chat(SESSION), NotificationIds.REPLY)!!.notification.actions.first { !it.remoteInputs.isNullOrEmpty() }
            val fill = Intent()
            RemoteInput.addResultsToIntent(reply.remoteInputs, fill, Bundle().apply { putCharSequence(NotificationActions.REMOTE_INPUT, "Ship it after the checks.") })
            reply.actionIntent.send(context, 0, fill)
            val deny = shade.find(Tags.approval(42), NotificationIds.APPROVAL)!!.notification.actions.first { it.title.toString() == context.getString(R.string.push_action_deny) }
            deny.actionIntent.send()
            val outbox = server.graph.session.value!!.outbox
            shade.await(10_000) { outbox.snapshot.value.entries.size == 2 }
            shade.await { shade.find(Tags.chat(SESSION), NotificationIds.REPLY) == null && shade.find(Tags.approval(42), NotificationIds.APPROVAL) == null }
            assertTrue("Answering is reading", ledger.unreadIds().isEmpty())
            val work = WorkManager.getInstance(context).getWorkInfosForUniqueWork(WorkOutboxScheduler.WORK_NAME).get().single()
            assertEquals(WorkInfo.State.ENQUEUED, work.state)
            assertTrue("Nothing is sent before the network returns", server.requests("POST", Endpoints.messages(SESSION)).isEmpty() && server.requests("POST", Endpoints.deny(42)).isEmpty())
            // The network returns while the app stays in the background: the worker drains both.
            server.available.set(true)
            WorkManagerTestInitHelper.getTestDriver(context)!!.setAllConstraintsMet(work.id)
            shade.await(15_000) { outbox.snapshot.value.entries.isEmpty() }
            val sent = server.requests("POST", Endpoints.messages(SESSION)).single()
            assertTrue(sent.body.contains("Ship it after the checks.") && sent.body.contains("client_message_id"))
            assertEquals(1, server.requests("POST", Endpoints.deny(42)).size)
            shade.await { WorkManager.getInstance(context).getWorkInfoById(work.id).get()?.state == WorkInfo.State.SUCCEEDED }
            assertTrue("Confirmed ops are forgotten", NotificationPresenter.journal(context).trackedOps(server.graph.session.value!!.connection.unreadScope).isEmpty())
            assertNull("Nothing was refused", manager.activeNotifications.firstOrNull { it.id == NotificationIds.NOT_SENT })
        } finally {
            WorkManagerImpl.setDelegate(null)
        }
    }

    /** Every kind on its channel under its stable tag, and the shade as the operator sees it (screenshots). */
    @Test fun everyKindPostsOnItsChannelUnderAStableTag() {
        server.seedPairing()
        shade.await { server.graph.session.value != null }
        server.push(payload("reply"))
        server.push(payload("reply", "target_id" to SECOND, "conversation_key" to "agent:$SECOND", "agent_name" to "Carolina", "summary" to "Build green on all four engines."))
        SystemClock.sleep(1_100)
        server.push(payload("room"))
        server.push(payload("question"))
        server.push(payload("approval"))
        SystemClock.sleep(1_100)
        server.push(payload("attention"))
        server.push(payload("quota"))
        val channels = mapOf(
            Tags.chat(SESSION) to NotificationChannels.MESSAGES, Tags.chat(SECOND) to NotificationChannels.MESSAGES, Tags.room(ROOM) to NotificationChannels.MESSAGES,
            Tags.prompt(SESSION, "prompt-7") to NotificationChannels.NEEDS_YOU, Tags.approval(42) to NotificationChannels.NEEDS_YOU,
            Tags.notice(SESSION, "notice-3") to NotificationChannels.NEEDS_YOU, Tags.quota("codex", "5") to NotificationChannels.QUOTA,
            Tags.UNREAD to NotificationChannels.BACKGROUND,
        )
        shade.await { channels.keys.all { tag -> manager.activeNotifications.any { it.tag == tag } } }
        for ((tag, channel) in channels) assertEquals(tag, channel, manager.activeNotifications.first { it.tag == tag }.notification.channelId)
        shade.await { shade.groupSummary(NotificationChannels.MESSAGES) != null && shade.groupSummary(NotificationChannels.NEEDS_YOU) != null }
        assertEquals(2, shade.badge()!!.notification.number)
        val quota = manager.activeNotifications.first { it.tag == Tags.quota("codex", "5") }.notification
        assertTrue("A quota warning lapses at the reset", quota.timeoutAfter > 0)
        shade.shot("push-shade")
        DisplayRule.shell("cmd statusbar collapse")
        // The silent counter carries the launcher badge (`background` is min importance).
        val record = DisplayRule.shell("dumpsys notification --noredact").lines()
        DisplayRule.shell("sh -c 'dumpsys notification --noredact > /data/local/tmp/companion-dump-notification.txt'")
        assertTrue("background channel allows badges", manager.getNotificationChannel(NotificationChannels.BACKGROUND).canShowBadge())
        assertTrue("a pending needs-you item alone also badges", manager.getNotificationChannel(NotificationChannels.NEEDS_YOU).canShowBadge())
        assertTrue("the counter is listed", record.any { "tag=${Tags.UNREAD}" in it && context.packageName in it })
        if (InstrumentationRegistry.getArguments().getString("screenshots") != "false") {
            DisplayRule.shell("input keyevent KEYCODE_HOME")
            SystemClock.sleep(1_000)
            DisplayRule.shell("input keyevent KEYCODE_ALL_APPS")
            SystemClock.sleep(2_000)
            DisplayRule.shell("screencap -p /data/local/tmp/companion-push-launcher-all-apps.png")
            DisplayRule.shell("input keyevent KEYCODE_HOME")
        }
    }

    /**
     * The slop-review fixes as the operator reads them, in English and German at phone width: questions never
     * show a partial set of choices, rooms do not repeat their name, alerts keep their severity on the lock
     * screen, every needs-you kind shares one DND category, and "Not sent" names its reason. Screenshots
     * `push-phone-{needs-you,messages}-{en,de}`.
     */
    @Test fun reviewedContentInEnglishAndGermanAtPhoneWidth() {
        org.junit.Assume.assumeTrue("per-app locales need API 33", Build.VERSION.SDK_INT >= 33)
        server.seedPairing()
        shade.await { server.graph.session.value != null }
        val locales = context.getSystemService(android.app.LocaleManager::class.java)
        val before = locales.applicationLocales
        val density = 420
        val window = DisplayRule.currentWindow()
        try {
            DisplayRule.shell("wm size ${411 * density / 160}x${891 * density / 160}")
            DisplayRule.shell("wm density $density")
            for (tag in listOf("en", "de")) {
                locales.applicationLocales = android.os.LocaleList.forLanguageTags(tag)
                shade.await(10_000) { context.getString(R.string.push_action_deny) == if (tag == "de") "Zugriff ablehnen" else "Deny access" }
                shade.reset()
                shade.await { manager.activeNotifications.isEmpty() }
                reviewedNeedsYou()
                shade.shot("push-phone-needs-you-$tag")
                DisplayRule.shell("cmd statusbar collapse")
                shade.reset()
                shade.await { manager.activeNotifications.isEmpty() }
                reviewedMessages(cursor = if (tag == "de") 7 else 6)
                shade.shot("push-phone-messages-$tag")
                DisplayRule.shell("cmd statusbar collapse")
            }
        } finally {
            locales.applicationLocales = before
            DisplayRule.restoreWindow(window)
        }
    }

    private fun reviewedNeedsYou() {
        val four = """[{"id":"a","label":"Deploy now"},{"id":"b","label":"Wait"},{"id":"c","label":"Roll back"},{"id":"d","label":"Ask Carolina"}]"""
        server.push(payload("question", "prompt_id" to "prompt-4", "options" to four, "choices" to """["Deploy now","Wait","Roll back","Ask Carolina"]"""))
        server.push(payload("attention"))
        server.push(payload("approval"))
        val wide = Tags.prompt(SESSION, "prompt-4")
        val notice = Tags.notice(SESSION, "notice-3")
        shade.await { listOf(wide to NotificationIds.QUESTION, Tags.approval(42) to NotificationIds.APPROVAL, notice to NotificationIds.ATTENTION).all { (t, i) -> shade.find(t, i) != null } }
        val question = shade.find(wide, NotificationIds.QUESTION)!!.notification
        assertEquals("No partial set of four choices", listOf(context.getString(R.string.push_action_answer_in_chat), context.getString(R.string.push_action_reply)),
            question.actions.map { it.title.toString() })
        assertTrue(question.extras.getCharSequence(Notification.EXTRA_BIG_TEXT).toString().endsWith(context.getString(R.string.push_question_more_in_chat)))
        val alert = shade.find(notice, NotificationIds.ATTENTION)!!.notification
        val severe = context.getString(R.string.push_attention_title_severity, "Carolina", context.getString(R.string.push_severity_blocker))
        assertEquals("The lock screen keeps the severity", severe, alert.publicVersion.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
        for (n in listOf(question, alert, shade.find(Tags.approval(42), NotificationIds.APPROVAL)!!.notification)) assertEquals(NotificationCompat.CATEGORY_REMINDER, n.category)
        // Three choices and a typed answer: the choices stay complete, a line points to the chat for the rest.
        val three = """[{"id":"a","label":"Deploy now"},{"id":"b","label":"Wait"},{"id":"c","label":"Roll back"}]"""
        server.push(payload("question", "prompt_id" to "prompt-3", "options" to three, "choices" to """["Deploy now","Wait","Roll back"]"""))
        shade.await { shade.find(Tags.prompt(SESSION, "prompt-3"), NotificationIds.QUESTION) != null }
        val full = shade.find(Tags.prompt(SESSION, "prompt-3"), NotificationIds.QUESTION)!!.notification
        assertEquals(listOf("Deploy now", "Wait", "Roll back"), full.actions.map { it.title.toString() })
        assertTrue(full.extras.getCharSequence(Notification.EXTRA_BIG_TEXT).toString().endsWith(context.getString(R.string.push_question_more_in_chat)))
        manager.cancel(Tags.prompt(SESSION, "prompt-3"), NotificationIds.QUESTION)
        NotificationPresenter.reconcile(context)
    }

    private fun reviewedMessages(cursor: Long) {
        server.push(payload("room", "reason" to "mention", "summary" to "Victoria mentioned you in Release 1.0"))
        server.push(payload("reply", "event_cursor" to cursor.toString()))
        server.push(payload("quota"))
        shade.await { shade.find(Tags.room(ROOM), NotificationIds.ROOM) != null && shade.find(Tags.chat(SESSION), NotificationIds.REPLY) != null }
        assertEquals("The room line does not repeat the room", context.getString(R.string.push_room_mention), shade.lastText(shade.find(Tags.room(ROOM), NotificationIds.ROOM)!!))
        NotificationPresenter.notSent(context, "entry-1", "agent:$SECOND", "Carolina", null, "prompt_already_answered")
        shade.await { shade.find(Tags.notSent("entry-1"), NotificationIds.NOT_SENT) != null }
        val notSent = shade.find(Tags.notSent("entry-1"), NotificationIds.NOT_SENT)!!.notification
        val expected = context.getString(R.string.push_not_sent_reply, "Carolina", context.getString(R.string.push_not_sent_reason_settled)) + " " +
            context.getString(R.string.push_not_sent_next_chat_state)
        assertEquals(expected, notSent.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
        assertEquals(context.getString(R.string.push_not_sent_public_reply), notSent.publicVersion.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
    }

    // ---- Helpers -------------------------------------------------------------------------------------

    private fun launch(link: String? = null) {
        scenario = if (link == null) ActivityScenario.launch(MainActivity::class.java)
        else ActivityScenario.launch(Intent(Intent.ACTION_VIEW, Uri.parse(link)).setClass(context, MainActivity::class.java))
    }

    private fun agentReads() = server.requests.count { it.path == Endpoints.AGENTS }
    private fun awaitBadge(count: Int) = shade.await(10_000) { shade.badge()?.notification?.number == count }

    private fun payload(name: String, vararg overrides: Pair<String, String>): Map<String, String> = PushShade.payload(name, server.deviceId, *overrides)

    /** The posted notifications on the lock screen, with a PIN set for the shot and removed again. */
    private fun lockScreenShot() {
        val private = DisplayRule.shell("settings get secure lock_screen_allow_private_notifications").trim()
        try {
            DisplayRule.shell("locksettings set-pin $PIN")
            DisplayRule.shell("settings put secure lock_screen_allow_private_notifications 0")
            DisplayRule.shell("input keyevent KEYCODE_SLEEP")
            SystemClock.sleep(1_500)
            DisplayRule.shell("input keyevent KEYCODE_WAKEUP")
            SystemClock.sleep(2_000)
            DisplayRule.shell("screencap -p /data/local/tmp/companion-push-lock-screen.png")
            // With content allowed on the lock screen (the Android default), the operator sees the text, not more.
            DisplayRule.shell("settings put secure lock_screen_allow_private_notifications 1")
            DisplayRule.shell("input keyevent KEYCODE_SLEEP")
            SystemClock.sleep(1_500)
            DisplayRule.shell("input keyevent KEYCODE_WAKEUP")
            SystemClock.sleep(2_000)
            DisplayRule.shell("screencap -p /data/local/tmp/companion-push-lock-screen-content.png")
        } finally {
            DisplayRule.shell("locksettings clear --old $PIN")
            DisplayRule.shell("settings put secure lock_screen_allow_private_notifications ${private.takeIf { it == "0" || it == "1" } ?: "1"}")
            DisplayRule.shell("input keyevent KEYCODE_WAKEUP")
            DisplayRule.shell("wm dismiss-keyguard")
        }
    }

    private companion object {
        const val SESSION = PushShade.SESSION
        const val SECOND = "22222222-2222-4222-8222-222222222222"
        const val ROOM = "44444444-4444-4444-8444-444444444444"
        const val DEEP_CHAT = "orchestrator://chat/$SESSION"
        const val PIN = "1590"
    }
}

/** The app's notifications as Android lists them, for the push tests. */
internal class PushShade(private val context: Context) {
    val manager: NotificationManager = context.getSystemService(NotificationManager::class.java)

    fun prepare(grant: Boolean) {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        instrumentation.waitForIdleSync()
        if (grant && Build.VERSION.SDK_INT >= 33) instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
        DisplayRule.shell("cmd appops set ${context.packageName} POST_NOTIFICATION default")
        // A screen that went to sleep (or a lock-screen case) would keep activities from resuming.
        DisplayRule.shell("input keyevent KEYCODE_WAKEUP")
        DisplayRule.shell("wm dismiss-keyguard")
        DisplayRule.shell("cmd statusbar collapse")
        await { NotificationManagerCompat.from(context).areNotificationsEnabled() == grant }
        NotificationChannels.ensure(context)
        reset()
        await { manager.activeNotifications.isEmpty() }
    }

    fun reset() {
        VisibleConversation.show(null)
        manager.cancelAll()
        NotificationPresenter.resetForTest()
        NotificationPresenter.journal(context).clear()
    }

    fun ofKind(vararg kinds: String): List<StatusBarNotification> =
        manager.activeNotifications.filter { it.notification.extras.getString(NotificationPresenter.EXTRA_KIND) in kinds }
    fun badge(): StatusBarNotification? = ofKind("unread").singleOrNull()
    fun find(tag: String, id: Int): StatusBarNotification? = manager.activeNotifications.firstOrNull { it.tag == tag && it.id == id }
    fun groupSummary(group: String) = find(Tags.group(group), NotificationIds.GROUP)

    /** The newest line of a conversation notification (MessagingStyle), else its text. */
    fun lastText(sbn: StatusBarNotification): String? =
        NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(sbn.notification)?.messages?.lastOrNull()?.text?.toString()
            ?: sbn.notification.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()

    fun await(timeout: Long = 5_000, condition: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + timeout
        while (!runCatching(condition).getOrDefault(false) && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(25)
        assertTrue("Notification state did not converge: ${manager.activeNotifications.map { "${it.tag}#${it.id}" }}", condition())
    }

    /** The expanded shade as `/data/local/tmp/companion-<name>.png` (skipped with `screenshots=false`). */
    fun shot(name: String, expand: Boolean = true) {
        if (InstrumentationRegistry.getArguments().getString("screenshots") == "false") return
        if (expand) DisplayRule.shell("cmd statusbar expand-notifications")
        SystemClock.sleep(1_500)
        DisplayRule.shell("screencap -p /data/local/tmp/companion-$name.png")
    }

    companion object {
        const val SESSION = "11111111-1111-4111-8111-111111111111"

        /** A push fixture (`fixtures/push/<name>.json`) for [device], with a fresh notification id and [overrides]. */
        fun payload(name: String, device: String, vararg overrides: Pair<String, String>): Map<String, String> {
            val now = Instant.now()
            val json = JSONObject(Fixtures.read("push/$name.json").replace("__SESSION__", SESSION)
                .replace("__EXPIRES__", now.plusSeconds(300).toString()).replace("__REQUESTED__", now.minusSeconds(30).toString())
                .replace("__RESETS__", now.plusSeconds(2 * 86_400).toString()))
            val data = json.keys().asSequence().associateWith { json.getString(it) }
            return data + mapOf("device_id" to device, "notification_id" to UUID.randomUUID().toString()) + overrides
        }
    }
}

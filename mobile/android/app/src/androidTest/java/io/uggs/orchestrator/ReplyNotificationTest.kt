package io.uggs.orchestrator

import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.os.Bundle
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.Presence
import io.uggs.orchestrator.core.store.Connection
import io.uggs.orchestrator.data.UnreadLedger
import io.uggs.orchestrator.harness.CompanionTestServer
import io.uggs.orchestrator.push.NotificationChannels
import io.uggs.orchestrator.push.NotificationIds
import io.uggs.orchestrator.push.NotificationPresenter
import io.uggs.orchestrator.push.PushJournal
import io.uggs.orchestrator.push.Tags
import io.uggs.orchestrator.push.VisibleConversation
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The 0.10.2 reply-notification rules (PLAN §2.6, carried from `ReplyNotificationTest`) on the 1.0 presenter:
 * Android's real NotificationManager, pushes through [CompanionTestServer.push], the unread ledger of a
 * paired session in the background (no activity: no snapshot refresh races the ledger). The 0.x
 * "notifications off" switch is the presenter's replies policy (`/me.notifications` and transcript
 * permissions, [PushJournal.setRepliesEnabled]).
 */
@RunWith(AndroidJUnit4::class)
class ReplyNotificationTest {
    @get:Rule val server = CompanionTestServer()
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context: Context = instrumentation.targetContext
    private val manager = context.getSystemService(NotificationManager::class.java)
    private val shade = PushShade(context)
    private val runtimePermissionDenied = InstrumentationRegistry.getArguments().getString("runtimePermissionDenied") == "true"
    private val ledger get() = server.graph.unread
    private val scope get() = server.graph.session.value!!.connection.unreadScope

    @Before fun setup() {
        shade.prepare(grant = !runtimePermissionDenied)
        server.seedPairing()
        shade.await { server.graph.session.value != null }
        // Android limits package notification updates to 5/s; keep independent test bursts separate.
        SystemClock.sleep(1_100)
    }

    @After fun cleanup() = shade.reset()

    @Test fun stableConversationIdsAndOneBadgeCountWithoutRepeatedAlerts() {
        // These strings have the same Java hash: PendingIntent identity must still remain distinct.
        assertEquals("Aa".hashCode(), "BB".hashCode())
        push("Aa", 10, "first", "First reply.")
        push("Aa", 10, "first", "An immediate duplicate must not replace the reply.")
        push("Aa", 9, "immediate-late", "An immediate older reply must not replace the reply.")
        awaitBadge(1)
        shade.await { replies().size == 1 }
        val original = reply("Aa")
        assertEquals(Tags.chat("Aa"), original.tag)
        assertEquals(NotificationIds.REPLY, original.id)
        assertEquals("First reply.", shade.lastText(original))
        assertEquals("first", original.notification.extras.getString(NotificationPresenter.EXTRA_PUSH_ID))
        SystemClock.sleep(1_100)
        push("Aa", 11, "second", "Second reply.")
        shade.await { reply("Aa").notification.extras.getLong(NotificationPresenter.EXTRA_CURSOR) == 11L }
        assertEquals(original.key, reply("Aa").key)
        val updated = reply("Aa")
        push("Aa", 11, "second", "Duplicate must not replace the reply.")
        push("Aa", 10, "late", "Late reply must not replace the reply.")
        SystemClock.sleep(150)
        assertEquals(updated.postTime, reply("Aa").postTime)
        assertEquals("Second reply.", shade.lastText(reply("Aa")))
        assertEquals("One conversation, one count", 1, badge().notification.number)

        SystemClock.sleep(1_100)
        push("BB", 30, "other", "Another conversation.")
        awaitBadge(2)
        shade.await { replies().size == 2 }
        assertEquals(2, replies().size)
        assertNotEquals(reply("Aa").notification.contentIntent, reply("BB").notification.contentIntent)
        val messages = manager.getNotificationChannel(NotificationChannels.MESSAGES)
        val background = manager.getNotificationChannel(NotificationChannels.BACKGROUND)
        assertFalse(messages.canShowBadge())
        assertTrue(background.canShowBadge())
        assertEquals("PLAN §1.3 #28: the counter channel is silent (min)", NotificationManager.IMPORTANCE_MIN, background.importance)
        assertNull(background.sound)
        for (entry in replies()) {
            assertEquals(NotificationChannels.MESSAGES, entry.notification.channelId)
            assertEquals(0, entry.notification.number)
            assertEquals(Notification.VISIBILITY_PRIVATE, entry.notification.visibility)
            assertNotNull("A private lock-screen version without the body", entry.notification.publicVersion)
            assertFalse(entry.notification.publicVersion.extras.getCharSequence(Notification.EXTRA_TITLE).toString().contains("reply."))
            assertEquals(0, entry.notification.flags and Notification.FLAG_AUTO_CANCEL)
        }
        assertEquals(NotificationChannels.BACKGROUND, badge().notification.channelId)
        assertEquals(0, badge().notification.flags and Notification.FLAG_GROUP_SUMMARY)
        assertNull("Two conversations open the inbox", badge().notification.extras.getString(NotificationPresenter.EXTRA_OPEN_TARGET))
        shade.await { shade.groupSummary(NotificationChannels.MESSAGES) != null }
    }

    @Test fun foregroundCursorFencesLatePushAndOnlyActualReadClearsNotifications() {
        snapshot("chat" to 20L)
        sync()
        awaitBadge(1)
        assertTrue("Snapshots create only the silent badge, never a synthetic reply", replies().isEmpty())
        assertEquals("One unread conversation opens directly", "chat", badge().notification.extras.getString(NotificationPresenter.EXTRA_OPEN_TARGET))
        val counter = badge()
        push("chat", 10, "older", "Old reply.")
        SystemClock.sleep(150)
        assertTrue("A late push must not create an alert for an older reply", replies().isEmpty())
        assertEquals(counter.postTime, badge().postTime)
        SystemClock.sleep(1_100)
        push("chat", 20, "first-fcm-for-snapshot", "The source summary for the known unread reply.")
        shade.await { reply("chat").notification.extras.getString(NotificationPresenter.EXTRA_PUSH_ID) == "first-fcm-for-snapshot" }
        val firstPush = reply("chat")
        assertEquals("The source summary for the known unread reply.", shade.lastText(firstPush))
        snapshot("chat" to 20L)
        sync()
        assertEquals("A snapshot retains the genuine source alert", firstPush.postTime, reply("chat").postTime)
        push("chat", 20, "different-uuid-same-cursor", "The same event must not alert twice.")
        SystemClock.sleep(150)
        assertEquals(firstPush.postTime, reply("chat").postTime)
        SystemClock.sleep(1_100)
        push("chat", 21, "newer", "Reply while the transcript was loading.")
        shade.await { reply("chat").notification.extras.getLong(NotificationPresenter.EXTRA_CURSOR) == 21L }
        ledger.markRead("chat", 20)
        sync()
        awaitBadge(1)
        assertEquals(21L, reply("chat").notification.extras.getLong(NotificationPresenter.EXTRA_CURSOR))
        ledger.markRead("chat", 21)
        sync()
        shade.await { owned().isEmpty() }
        push("chat", 21, "already-read", "Must not resurrect a read reply.")
        SystemClock.sleep(150)
        assertTrue(owned().isEmpty())
        assertTrue(ledger.unreadIds().isEmpty())
    }

    @Test fun immediateReadCancelsEvenAnEnqueuedPush() {
        push("fast-read", 9, "in-flight", "Read immediately.")
        ledger.markRead("fast-read", 9)
        sync()
        SystemClock.sleep(250)
        assertTrue(owned().isEmpty())
    }

    @Test fun foregroundRepliesIncludeReadOnlyChatsAndDoNotPersistBodies() {
        ledger.observeReplies(listOf(
            AgentSession(id = "closed", replyCursor = 7, presence = Presence.Offline, relayReady = false, readOnly = true),
            AgentSession(id = "offline", replyCursor = 12, presence = Presence.Offline, relayReady = false),
        ))
        sync()
        awaitBadge(2)
        assertEquals("Retained history produces one quiet counter", 1, owned().size)
        assertTrue(replies().isEmpty())
        assertNotNull(badge().notification.contentIntent)
        assertTrue(badge().notification.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0)
        // A 0.x synthetic alert (kind "reply" in the extras, an old tag) is migrated away, the counter stays.
        val synthetic = NotificationCompat.Builder(context, NotificationChannels.MESSAGES).setSmallIcon(R.drawable.ic_notification_message)
            .setContentTitle("Agent reply").setContentText("Open this conversation to read the reply.")
            .addExtras(Bundle().apply {
                putString(NotificationPresenter.EXTRA_KIND, "reply")
                putString(NotificationPresenter.EXTRA_SCOPE, scope)
                putString(NotificationPresenter.EXTRA_TARGET, "offline")
            }).build()
        manager.notify("previous-synthetic", 711, synthetic)
        shade.await { manager.activeNotifications.any { it.id == 711 } }
        sync()
        shade.await { manager.activeNotifications.none { it.id == 711 } }
        assertTrue("An upgrade removes old synthetic alerts while preserving the unread counter", replies().isEmpty())
        SystemClock.sleep(1_100)
        push("closed", 8, "private", "A body must remain outside persistent unread state.")
        shade.await { reply("closed").notification.extras.getLong(NotificationPresenter.EXTRA_CURSOR) == 8L }
        val connection = server.graph.session.value!!.connection
        for (name in listOf(UnreadLedger.PREFERENCES, PushJournal.PREFERENCES)) {
            val stored = context.getSharedPreferences(name, Context.MODE_PRIVATE).all.toString()
            assertFalse(name, stored.contains("A body must remain outside"))
            assertFalse(name, stored.contains(connection.token))
            assertFalse(name, stored.contains(connection.server))
        }
        ledger.markRead("closed", 8)
        sync()
        shade.await { replies().isEmpty() && badge().notification.number == 1 }
    }

    @Test fun readAndOptOutPreserveApprovalAttentionAndAmbiguousLegacyNotifications() {
        server.push(data("approval", "42", "approval-id"))
        server.push(data("attention", "chat", "attention-id"))
        manager.notify(709, NotificationCompat.Builder(context, NotificationChannels.MESSAGES).setSmallIcon(R.drawable.ic_notification_app)
            .setContentTitle("Legacy agent update").build())
        val preserved = setOf("${Tags.approval(42)}#${NotificationIds.APPROVAL}", "${Tags.attention("chat")}#${NotificationIds.ATTENTION}", "null#709")
        SystemClock.sleep(1_100)
        push("chat", 50, "reply-id", "Actual reply.")
        awaitBadge(1)
        shade.await { ordinary().containsAll(preserved) }
        val legacyReply = NotificationCompat.Builder(context, NotificationChannels.MESSAGES).setSmallIcon(R.drawable.ic_notification_message)
            .addExtras(Bundle().apply {
                putString(NotificationPresenter.EXTRA_KIND, "reply")
                putString(NotificationPresenter.EXTRA_SCOPE, scope)
                putString(NotificationPresenter.EXTRA_TARGET, "chat")
            }).build()
        manager.notify(710, legacyReply)
        shade.await { manager.activeNotifications.any { it.id == 710 } }
        ledger.markRead("chat", 50)
        sync()
        shade.await { owned().isEmpty() && ordinary() == preserved }
        assertFalse(manager.activeNotifications.any { it.id == 710 })
        SystemClock.sleep(1_100)
        push("chat", 51, "another", "One more reply.")
        awaitBadge(1)
        optOut(true)
        shade.await { owned().isEmpty() }
        assertEquals(preserved, ordinary())
        assertEquals(setOf("chat"), ledger.unreadIds())
        push("chat", 52, "late-after-opt-out", "A queued push after opting out.")
        SystemClock.sleep(100)
        assertTrue(owned().isEmpty())
        assertEquals(preserved, ordinary())
        assertEquals(52L, ledger.latestCursor("chat"))
        SystemClock.sleep(1_100)
        optOut(false)
        awaitBadge(1)
        assertTrue("Re-enabling notifications restores the badge without reconstructing old alerts", replies().isEmpty())
        assertTrue(badge().notification.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0)
    }

    @Test fun notificationOptOutStillRecordsUnreadAndForegroundRestoresSilentBadge() {
        // For an actual Android permission denial, the host revokes POST_NOTIFICATIONS before launching only
        // this case with runtimePermissionDenied=true (revoking in-process kills it).
        if (!runtimePermissionDenied) optOut(true)
        push("no-permission", 81, "blocked", "Notification delivery is disabled.")
        assertEquals(setOf("no-permission"), ledger.unreadIds())
        SystemClock.sleep(100)
        assertTrue(manager.activeNotifications.isEmpty())
        if (runtimePermissionDenied) {
            assertFalse(NotificationManagerCompat.from(context).areNotificationsEnabled())
            return
        }
        optOut(false)
        awaitBadge(1)
        assertTrue(replies().isEmpty())
        assertTrue(badge().notification.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0)
        assertFalse(badge().notification.extras.getCharSequence(Notification.EXTRA_TEXT).toString().contains("delivery is disabled"))
    }

    @Test fun serverDeviceScopeAndStaleForegroundSnapshotCannotCancelNewReplies() {
        push("old-scope", 1, "old", "Previous server.")
        awaitBadge(1)
        shade.await { replies().size == 1 }
        val oldKey = reply("old-scope").key
        SystemClock.sleep(1_100)
        // Paired again (another device id): the ledger and every notification of the old pairing go.
        instrumentation.runOnMainSync {
            val graph = server.app.replaceGraph()
            graph.connectionStore.save(Connection(server.url, server.token, OTHER_DEVICE, null))
            graph.restore()
        }
        shade.await { server.graph.session.value?.connection?.deviceId == OTHER_DEVICE }
        snapshot("new-scope" to 22L)
        sync()
        shade.await { owned().size == 1 && replies().isEmpty() && badge().notification.number == 1 }
        assertFalse(manager.activeNotifications.any { it.key == oldKey })
        // A push meant for the previous device id is fenced.
        push("old-scope", 2, "old-device", "Still for the old pairing.")
        SystemClock.sleep(100)
        assertEquals(setOf("new-scope"), ledger.unreadIds())
        val staleRevision = ledger.revision()
        SystemClock.sleep(1_100)
        server.push(data("reply", "second", "second-id", 23, device = OTHER_DEVICE))
        awaitBadge(2)
        shade.await { replies().size == 1 }
        // A snapshot requested before that push answers without it: it must not drop the new reply.
        assertFalse(ledger.observeReplies(listOf(AgentSession(id = "new-scope", replyCursor = 22)), expectedRevision = staleRevision))
        sync()
        SystemClock.sleep(100)
        assertEquals(setOf("second"), replies().map { it.notification.extras.getString(NotificationPresenter.EXTRA_TARGET) }.toSet())
        assertEquals(setOf("new-scope", "second"), ledger.unreadIds())
        assertEquals(2, badge().notification.number)
    }

    @Test fun visibleConversationStaysUnreadUntilReadAndLegacyPushIsDeduplicated() {
        VisibleConversation.show("visible")
        server.push(data("reply", "visible", "legacy"))
        awaitBadge(1)
        shade.await { replies().size == 1 }
        val original = reply("visible")
        assertTrue("An open conversation records the reply without another alert", original.notification.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0)
        VisibleConversation.show(null)
        server.push(data("reply", "visible", "legacy"))
        SystemClock.sleep(100)
        assertEquals(original.postTime, reply("visible").postTime)
        snapshot("visible" to 5L)
        ledger.markRead("visible", 5)
        sync()
        shade.await { owned().isEmpty() }
        server.push(data("reply", "visible", "legacy"))
        SystemClock.sleep(100)
        assertTrue(owned().isEmpty())
        assertTrue(ledger.unreadIds().isEmpty())
    }

    private fun snapshot(vararg cursors: Pair<String, Long>) {
        ledger.observeReplies(cursors.map { (id, cursor) -> AgentSession(id = id, replyCursor = cursor) })
    }
    private fun sync() = NotificationPresenter.reconcile(context)
    private fun optOut(off: Boolean) { NotificationPresenter.journal(context).setRepliesEnabled(scope, !off); sync() }
    private fun push(target: String, cursor: Long, id: String, summary: String) = server.push(data("reply", target, id, cursor) + ("summary" to summary))
    private fun data(kind: String, target: String, id: String, cursor: Long? = null, device: String = server.deviceId): Map<String, String> = mapOf(
        "device_id" to device, "notification_id" to id, "kind" to kind, "target_id" to target,
    ).let { if (cursor == null) it else it + ("event_cursor" to cursor.toString()) }
    private fun owned() = shade.ofKind("reply", "unread")
    /** Everything but group summaries (Android may keep its own auto-group summary), as `tag#id`. */
    private fun ordinary(): Set<String> = manager.activeNotifications.filter { it.notification.flags and Notification.FLAG_GROUP_SUMMARY == 0 }
        .filter { it.notification.extras.getString(NotificationPresenter.EXTRA_KIND) != "unread" }.map { "${it.tag}#${it.id}" }.toSet()
    private fun replies() = shade.ofKind("reply")
    private fun reply(target: String) = replies().single { it.notification.extras.getString(NotificationPresenter.EXTRA_TARGET) == target }
    private fun badge() = shade.badge()!!
    private fun awaitBadge(count: Int) = shade.await { shade.badge()?.notification?.number == count }

    private companion object { const val OTHER_DEVICE = "other-device" }
}

package io.uggs.orchestrator.push

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NotificationPlanTest {
    private val scope = "scope-a"
    private val t0 = 1_800_000_000_000L
    private fun chat(target: String, pushId: String? = "p-$target", tag: String = Tags.chat(target), scope: String? = this.scope) =
        Shown(tag, NotificationIds.REPLY, ShownKind.REPLY, scope, target, pushId, postedAt = t0, group = NotificationChannels.MESSAGES)
    private fun approval(id: Long) = Shown(Tags.approval(id), NotificationIds.APPROVAL, ShownKind.APPROVAL, scope, id.toString(), "a$id", id.toString(), t0, group = NotificationChannels.NEEDS_YOU)
    private fun question(session: String, prompt: String) = Shown(Tags.prompt(session, prompt), NotificationIds.QUESTION, ShownKind.QUESTION, scope, session, "q", prompt, t0, group = NotificationChannels.NEEDS_YOU)
    private fun input(unread: Set<String> = emptySet(), enabled: Boolean = true, snapshots: Snapshots = Snapshots(), resolved: Set<String> = emptySet(), scope: String? = this.scope) =
        ReconcileInput(scope, enabled, unread, snapshots, resolved)

    @Test fun repliesStayOnlyWhileUnreadEnabledAndUnderTheirStableTag() {
        val shown = listOf(chat("a"), chat("b"), chat("c", pushId = null), chat("d", tag = "reply:old-scope:d"), chat("e", scope = "other"))
        val plan = planReconcile(shown, input(unread = setOf("a", "c", "d", "e")))
        assertEquals(setOf("b", "c", "d", "e"), plan.cancel.map { it.target }.toSet())
        assertEquals(Badge(4, null), plan.badge)
        assertEquals(1, plan.groups[NotificationChannels.MESSAGES]?.size)
        val off = planReconcile(listOf(chat("a")), input(unread = setOf("a"), enabled = false))
        assertEquals(1, off.cancel.size)
        assertNull("Opting out keeps the ledger but no counter", off.badge)
    }

    @Test fun aSingleUnreadChatOpensDirectlyAndUnpairedClearsEverything() {
        assertEquals(Badge(1, "a"), planReconcile(emptyList(), input(unread = setOf("a"))).badge)
        val plan = planReconcile(listOf(chat("a"), approval(1)), input(unread = setOf("a"), scope = null))
        assertEquals(2, plan.cancel.size)
        assertNull(plan.badge)
    }

    @Test fun resolvedItemsGoAtOnceAndSnapshotsOnlyAfterTheGrace() {
        val shown = listOf(approval(1), approval(2), question("s", "p1"), question("s", "p2"))
        val resolved = planReconcile(shown, input(resolved = setOf(ItemKeys.approval(1), ItemKeys.prompt("p2"))))
        assertEquals(setOf(Tags.approval(1), Tags.prompt("s", "p2")), resolved.cancel.map { it.tag }.toSet())
        // A snapshot taken right after the push may predate the item: it does not remove it yet.
        val early = Snapshots(approvals = Known(emptySet(), t0 + 1_000), prompts = Known(emptySet(), t0 + 1_000))
        assertTrue(planReconcile(shown, input(snapshots = early)).cancel.isEmpty())
        val settled = Snapshots(approvals = Known(setOf(2L), t0 + SNAPSHOT_GRACE_MS), prompts = Known(setOf("p1"), t0 + SNAPSHOT_GRACE_MS))
        assertEquals(setOf(Tags.approval(1), Tags.prompt("s", "p2")), planReconcile(shown, input(snapshots = settled)).cancel.map { it.tag }.toSet())
    }

    @Test fun quotaWarningsGoWhenARefetchShowsTheWindowBelowItsThreshold() {
        val warning = Shown(Tags.quota("codex", "5"), NotificationIds.QUOTA, ShownKind.QUOTA, scope, "5", "q", postedAt = t0, quotaSlot = "long", threshold = 80.0)
        fun plan(windows: Map<String, Map<String, Double?>>) = planReconcile(listOf(warning), input(snapshots = Snapshots(quotas = Known(windows, t0 + SNAPSHOT_GRACE_MS))))
        assertTrue(plan(mapOf("5" to mapOf("long" to 85.0, "short" to 10.0))).cancel.isEmpty())
        assertEquals(1, plan(mapOf("5" to mapOf("long" to 40.0))).cancel.size)
        assertTrue("No reading is not below", plan(mapOf("5" to mapOf("long" to null))).cancel.isEmpty())
        assertEquals("A removed account's warning goes", 1, plan(emptyMap()).cancel.size)
    }

    @Test fun noticesAndPlainAttention() {
        val notice = Shown(Tags.notice("s", "n1"), NotificationIds.ATTENTION, ShownKind.ATTENTION, scope, "s", "x", "n1", t0)
        val plain = Shown(Tags.attention("t"), NotificationIds.ATTENTION, ShownKind.ATTENTION, scope, "t", "y", null, t0)
        assertEquals(listOf(notice), planReconcile(listOf(notice, plain), input(resolved = setOf(ItemKeys.notice("n1")))).cancel)
        val settled = Snapshots(notices = Known(setOf("n1"), t0 + SNAPSHOT_GRACE_MS), attention = Known(emptySet(), t0 + SNAPSHOT_GRACE_MS))
        assertEquals(listOf(plain), planReconcile(listOf(notice, plain), input(snapshots = settled)).cancel)
    }

    @Test fun foreignNotificationsAndLegacyCountersAreHandledApart() {
        val foreign = Shown(null, 709, null, null)
        val legacyCounter = Shown("unread:old", NotificationIds.UNREAD, ShownKind.UNREAD, "old")
        val plan = planReconcile(listOf(foreign, legacyCounter), input(unread = setOf("a")))
        assertEquals(listOf(legacyCounter), plan.cancel)
    }
}

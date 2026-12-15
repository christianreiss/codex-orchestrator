package io.uggs.orchestrator.feature.conversation

import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.Room
import io.uggs.orchestrator.domain.DeliveryKind
import io.uggs.orchestrator.domain.DeliveryStatus
import io.uggs.orchestrator.domain.RoomRecipients
import io.uggs.orchestrator.domain.timeline.LineText
import io.uggs.orchestrator.domain.timeline.StatusLine
import io.uggs.orchestrator.domain.timeline.buildTimeline
import io.uggs.orchestrator.domain.timeline.roomTimelineEntries
import io.uggs.orchestrator.ui.components.DeliveryGlyph
import io.uggs.orchestrator.ui.components.DeliveryTone
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

/** The conversation's presentation rules. */
class ConversationRulesTest {
    private fun agent(json: String): AgentSession = AppJson.decodeFromString(AgentSession.serializer(), json)
    private fun room(json: String): Room = AppJson.decodeFromString(Room.serializer(), json)
    private fun obj(json: String): JsonObject = AppJson.parseToJsonElement(json) as JsonObject
    private fun shown(kind: DeliveryKind, reason: String? = null) = ShownDelivery(DeliveryStatus(kind, reason))
    private val all = setOf(Capability.PORTAL_MANAGE, Capability.PORTAL_READ, Capability.PORTAL_TRANSCRIPT, Capability.MESSAGING_MANAGE, Capability.MESSAGING_CONTENT)

    @Test fun everyDeliveryStateHasOneGlyphAndErrorsUseTheErrorTone() {
        val glyphs = DeliveryKind.entries.associateWith { deliveryGlyph(shown(it)) }
        assertEquals(DeliveryGlyph.Clock, glyphs[DeliveryKind.Sending])
        assertEquals(DeliveryGlyph.ClockOffline, glyphs[DeliveryKind.Offline])
        assertEquals(DeliveryGlyph.Check, glyphs[DeliveryKind.Queued])
        assertEquals(DeliveryGlyph.DoubleCheck, glyphs[DeliveryKind.Delivered])
        assertEquals(DeliveryGlyph.DoubleCheckFilled, glyphs[DeliveryKind.Read])
        assertEquals(DeliveryGlyph.Ring, glyphs[DeliveryKind.Working])
        assertEquals(DeliveryGlyph.Reply, glyphs[DeliveryKind.Replied])
        assertEquals(DeliveryGlyph.Undo, glyphs[DeliveryKind.Withdrawn])
        assertEquals(DeliveryGlyph.Cross, glyphs[DeliveryKind.Expired])
        assertEquals(DeliveryGlyph.Arrow, glyphs[DeliveryKind.Retrying])
        listOf(DeliveryKind.NotSent, DeliveryKind.NotSentRetrying, DeliveryKind.Failed, DeliveryKind.Expired).forEach { assertEquals(DeliveryTone.Error, deliveryTone(shown(it))) }
        assertEquals(DeliveryTone.Read, deliveryTone(shown(DeliveryKind.Read)))
        assertEquals(DeliveryTone.Muted, deliveryTone(shown(DeliveryKind.Delivered)))
        assertEquals(DeliveryGlyph.Clock, deliveryGlyph(ShownDelivery(DeliveryStatus(DeliveryKind.Queued), waking = true)))
    }

    @Test fun olderMessagesShowTheGlyphOnlyExceptStatesThatMustBeSaid() {
        assertTrue(showsWord(shown(DeliveryKind.Delivered), latest = true))
        assertFalse(showsWord(shown(DeliveryKind.Delivered), latest = false))
        assertFalse(showsWord(shown(DeliveryKind.Replied), latest = false))
        listOf(DeliveryKind.Failed, DeliveryKind.Expired, DeliveryKind.Withdrawn, DeliveryKind.NotSent, DeliveryKind.NotSentRetrying)
            .forEach { assertTrue(it.name, showsWord(shown(it), latest = false)) }
    }

    @Test fun withdrawOnlyWhileQueuedWaitingOrRetryingAndLocalFailuresOfferRetry() {
        listOf(DeliveryKind.Queued, DeliveryKind.Waiting, DeliveryKind.Retrying).forEach {
            assertEquals(listOf(DeliveryAction.Withdraw), deliveryActions(shown(it), local = null, messageId = "m1", canWrite = true))
        }
        listOf(DeliveryKind.Delivering, DeliveryKind.Delivered, DeliveryKind.Read, DeliveryKind.Working, DeliveryKind.Replied, DeliveryKind.Expired).forEach {
            assertEquals(it.name, emptyList<DeliveryAction>(), deliveryActions(shown(it), null, "m1", true))
        }
        // The cancel route takes the server id: an unconfirmed message cannot be withdrawn.
        assertEquals(emptyList<DeliveryAction>(), deliveryActions(shown(DeliveryKind.Queued), null, null, true))
        assertEquals(emptyList<DeliveryAction>(), deliveryActions(shown(DeliveryKind.Queued), null, "m1", canWrite = false))
        assertEquals(listOf(DeliveryAction.RetryNow), deliveryActions(shown(DeliveryKind.NotSentRetrying), "local", null, true))
        assertEquals(listOf(DeliveryAction.Edit, DeliveryAction.Discard), deliveryActions(shown(DeliveryKind.NotSent), "local", null, true))
        assertEquals(emptyList<DeliveryAction>(), deliveryActions(ShownDelivery(DeliveryStatus(DeliveryKind.Queued), waking = true), null, "m1", true))
    }

    @Test fun daemonLadderUntilThePreciseOneShips() {
        val base = """"id":"d","daemon_session":true"""
        assertTrue(daemonDelivery(agent("{$base,\"remote_status\":\"queued\"}"), null, false)!!.waking)
        assertEquals(DeliveryKind.Working, daemonDelivery(agent("{$base,\"remote_status\":\"running\"}"), null, false)!!.kind)
        assertEquals(DeliveryKind.Replied, daemonDelivery(agent("{$base,\"remote_status\":\"idle\"}"), null, repliedAfter = true)!!.kind)
        assertEquals(DeliveryKind.Delivered, daemonDelivery(agent("{$base,\"remote_status\":\"waiting\"}"), null, repliedAfter = false)!!.kind)
        assertEquals(DeliveryKind.Failed, daemonDelivery(agent("{$base,\"remote_status\":\"failed\"}"), null, false)!!.kind)
        // A server S6 delivery wins over the ladder; non-daemon agents never use it.
        assertEquals(DeliveryKind.Read, daemonDelivery(agent("{$base,\"remote_status\":\"queued\"}"), DeliveryStatus(DeliveryKind.Read), false)!!.kind)
        assertNull(daemonDelivery(agent("""{"id":"p"}"""), null, false))
    }

    @Test fun everyServerReasonAndLocalCodeMapsToAProblemWithWords() {
        assertEquals(SendProblem.AgentEnded, sendProblem("session_ended"))
        assertEquals(SendProblem.AgentEnded, sendProblem("agent_session_finished"))
        assertEquals(SendProblem.AttemptsExhausted, sendProblem("attempts_exhausted"))
        assertEquals(SendProblem.Refused, sendProblem("refused"))
        assertEquals(SendProblem.OperatorInactive, sendProblem("operator_inactive"))
        assertEquals(SendProblem.Busy, sendProblem("busy"))
        assertEquals(SendProblem.ReceiverNotReady, sendProblem("receiver_not_ready"))
        assertEquals(SendProblem.ReceiverNotReady, sendProblem("agent_relay_not_ready"))
        assertEquals(SendProblem.AgentOffline, sendProblem("agent_offline"))
        assertEquals(SendProblem.QueueFull, sendProblem("agent_queue_full"))
        assertEquals(SendProblem.NoPermission, sendProblem("Forbidden"))
        assertEquals(SendProblem.Gone, sendProblem("NotFound"))
        assertEquals(SendProblem.ServerRefused, sendProblem("Rejected"))
        assertEquals(SendProblem.NotDelivered, sendProblem("not_delivered"))
        assertEquals(SendProblem.Unknown, sendProblem("something_new"))
        assertEquals(SendProblem.Unknown, sendProblem(null))
    }

    @Test fun roomRecipientStatesFollowTheVocabulary() {
        assertEquals(RecipientState.NotReached, recipientState("unreachable", null, answered = false, working = false))
        listOf("queued", "batched", "reboot_hold").forEach { assertEquals(RecipientState.Queued, recipientState(it, it, false, false)) }
        assertEquals(RecipientState.Delivering, recipientState("leased", "leased", false, false))
        assertEquals(RecipientState.Delivered, recipientState("accepted", "accepted", false, false))
        assertEquals(RecipientState.Working, recipientState("accepted", "accepted", false, working = true))
        assertEquals(RecipientState.Delivered, recipientState("digested", "digested", false, false))
        assertEquals(RecipientState.Working, recipientState("digested", "digested", false, working = true))
        assertEquals(RecipientState.Answered, recipientState("completed", "completed", answered = true, working = false))
        assertEquals(RecipientState.NoAnswer, recipientState("completed", "completed", false, false))
        assertEquals(RecipientState.Expired, recipientState("expired", "expired", false, false))
        listOf("dead", "canceled", "ambiguous").forEach { assertEquals(RecipientState.Failed, recipientState(it, it, false, false)) }
        // An undelivered reason wins over the bus status; older servers without raw_status use the aggregate.
        assertEquals(RecipientState.NotReached, recipientState("unreachable", "queued", false, false))
        assertEquals(RecipientState.Delivered, recipientState("accepted", null, false, false))
    }

    @Test fun roomAskCountsAnswersFromReplyEventsAndWorkingFromActivity() {
        val ask = obj("""{"id":"e1","actor":"admin:1","kind":"chat","content":"Status?","created_at":"2026-11-30T10:00:00Z","deliveries":[
            {"address_id":"m1","status":"completed","raw_status":"completed"},
            {"address_id":"m2","status":"accepted","raw_status":"accepted"},
            {"address_id":"m3","status":"unreachable","raw_status":null}]}""")
        val reply = obj("""{"id":"e2","actor":"agent:m1","kind":"chat","content":"Green.","reply_to":"e1","created_at":"2026-11-30T10:01:00Z"}""")
        val members = room("""{"id":"r","members":[{"id":"m1","name":"Liliana"},{"id":"m2","name":"Bruno"},{"id":"m3","name":"null"}]}""").members
        val result = roomAsk(ask, listOf(ask, reply), members, working = setOf("m2"))!!
        assertEquals(3, result.asked)
        assertEquals(1, result.answered)
        assertEquals(1, result.working)
        assertEquals(1, result.notReached)
        assertEquals(listOf("Liliana", "Bruno", null), result.members.map { it.name })
        assertNull(roomAsk(obj("""{"id":"e3","actor":"admin:1","kind":"chat","content":"FYI"}"""), emptyList(), members, emptySet()))
    }

    @Test fun recipientsWarningOnlyWhenEveryoneAskedIsOffline() {
        val members = room("""{"id":"r","members":[{"id":"m1","reachable":true,"chat_capable":true},{"id":"m2","reachable":false,"chat_capable":true},{"id":"self","engine":"server","reachable":true,"chat_capable":true}]}""").members
        assertFalse(nobodyAddressedOnline(RoomRecipients.Share, members))
        assertFalse(nobodyAddressedOnline(RoomRecipients.AskAll, members))
        assertTrue(nobodyAddressedOnline(RoomRecipients.Members(setOf("m2")), members))
        assertFalse(nobodyAddressedOnline(RoomRecipients.Members(setOf("m1", "m2")), members))
        val offline = room("""{"id":"r","members":[{"id":"m2","reachable":false,"chat_capable":true},{"id":"self","engine":"server","reachable":true}]}""").members
        assertTrue("the operator's own pseudo member never counts", nobodyAddressedOnline(RoomRecipients.AskAll, offline))
    }

    @Test fun composerBlocksOnlyForEndedReadOnlyOfflineOrMissingRights() {
        val now = Instant.now().toString()
        val live = agent("""{"id":"a","liveness":"live","relay_ready":true,"heartbeat_at":"$now","presence":"idle"}""")
        assertNull(directComposerBlock(live, all))
        assertNull("a sleeping daemon session accepts messages", directComposerBlock(agent("""{"id":"a","liveness":"sleeping","daemon_session":true}"""), all))
        assertEquals(ComposerBlock.Offline, directComposerBlock(agent("""{"id":"a","liveness":"offline"}"""), all))
        assertEquals(ComposerBlock.Ended, directComposerBlock(agent("""{"id":"a","liveness":"ended"}"""), all))
        assertEquals(ComposerBlock.ReadOnly, directComposerBlock(agent("""{"id":"a","liveness":"live","read_only":true}"""), all))
        assertEquals(ComposerBlock.NoPermission, directComposerBlock(live, all - Capability.PORTAL_MANAGE))
        assertNull("unknown agent: the outbox tries", directComposerBlock(null, all))
        assertNull(roomComposerBlock(room("""{"id":"r","status":"open"}"""), all))
        assertEquals(ComposerBlock.RoomClosed, roomComposerBlock(room("""{"id":"r","status":"adjourned"}"""), all))
        assertEquals(ComposerBlock.NoPermission, roomComposerBlock(room("""{"id":"r","status":"open"}"""), all - Capability.MESSAGING_CONTENT))
    }

    @Test fun headerSaysOfflineWithTheLastSeenTime() {
        val status = headerStatus(agent("""{"id":"a","liveness":"offline","heartbeat_at":"2026-11-30T14:02:00Z"}"""), Instant.parse("2026-11-30T15:00:00Z").toEpochMilli())
        assertEquals(HeaderStatus.Offline(Instant.parse("2026-11-30T14:02:00Z")), status)
        assertEquals(HeaderStatus.Ended, headerStatus(agent("""{"id":"a","liveness":"ended"}"""), 0))
        assertEquals(HeaderStatus.Sleeping, headerStatus(agent("""{"id":"a","liveness":"sleeping","daemon_session":true}"""), 0))
    }

    @Test fun statusRunsSummariseDurationAndSteps() {
        val t = Instant.parse("2026-11-30T10:00:00Z")
        val lines = (0..11).map { StatusLine(LineText.Literal("step $it"), t.plusSeconds(it * 15L)) }
        assertEquals(RunSummary(12, 165), runSummary(lines))
        assertEquals(RunSummary(1, null), runSummary(lines.take(1)))
        assertEquals(Span(0, 1, 20), span(80))
        assertEquals(Span(2, 5, 0), span(7500))
    }

    @Test fun longRepliesCollapseAndCloseACutCodeFence() {
        assertNull(collapsedMarkdown((1..24).joinToString("\n") { "line $it" }))
        val long = (1..30).joinToString("\n") { "line $it" }
        assertEquals(24, collapsedMarkdown(long)!!.lines().size)
        val code = "intro\n```kotlin\n" + (1..40).joinToString("\n") { "val x$it = $it" } + "\n```"
        val cut = collapsedMarkdown(code)!!
        assertTrue(cut.endsWith("\n```"))
        assertEquals(0, cut.lines().count { it.trimStart().startsWith("```") } % 2)
    }

    @Test fun firstUnreadDividerGoesBeforeTheFirstReplyAfterTheReadPosition() {
        val events = listOf(
            obj("""{"id":"a","actor":"agent:m1","kind":"chat","content":"old","created_at":"2026-11-30T10:00:00Z"}"""),
            obj("""{"id":"b","actor":"admin:1","kind":"chat","content":"mine","created_at":"2026-11-30T10:01:00Z"}"""),
            obj("""{"id":"c","actor":"agent:m1","kind":"chat","content":"new","created_at":"2026-11-30T10:02:00Z"}"""),
        )
        val items = buildTimeline(roomTimelineEntries(events, "admin:1"))
        assertEquals("event:c", firstUnreadKey(items, null, "2026-11-30T10:00:30Z"))
        assertNull(firstUnreadKey(items, null, "2026-11-30T10:05:00Z"))
        // Replies before the operator's own latest message were seen: the divider never goes above it.
        assertEquals("event:c", firstUnreadKey(items, null, "2026-11-30T09:00:00Z"))
        assertEquals("event:b", latestOwnKey(items))
    }

    @Test fun quotesReadAsPlainText() {
        val draft = "Here is a first draft:\n\n**cxx 0.9.224**\n\n- Agent actions refuse a foreign `HOME`.\n- See [the notes](https://example.org/n).\n\n```sh\ncxx --update\n```\n> quoted\n## Next"
        assertEquals("Here is a first draft: cxx 0.9.224 Agent actions refuse a foreign HOME. See the notes. cxx --update quoted Next", quotePlain(draft))
        assertEquals("2 * 3 = 6", quotePlain("2 * 3 = 6"))
    }
}

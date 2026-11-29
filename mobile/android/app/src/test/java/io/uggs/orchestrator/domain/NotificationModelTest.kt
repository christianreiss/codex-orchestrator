package io.uggs.orchestrator.domain

import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Push payloads → notification model → action requests and writes (carried from 0.x NotificationModelTest). */
class NotificationModelTest {
    private val roomId = "6f0e1c2b-0000-4000-8000-0000000000aa"
    private val agentId = "1b4e28ba-2fa1-11d2-883f-0016d3cca427"
    private val promptId = "0d4c7a8e-1111-4222-8333-444455556666"
    private fun room(extra: Map<String, String> = emptyMap()) = mapOf(
        "notification_id" to "n-room", "device_id" to "phone", "kind" to "room", "target_id" to roomId, "room_id" to roomId,
        "event_id" to "ev-1", "conversation_key" to "room:$roomId", "room_title" to "Release", "sender_name" to "Builder",
        "engine" to "codex", "reason" to "mention", "summary" to "Builder mentioned you in Release", "ts" to "2026-10-29T10:00:00.123Z",
    ) + extra
    private fun agent(kind: String = "reply", extra: Map<String, String> = emptyMap()) = mapOf(
        "notification_id" to "n-agent", "device_id" to "phone", "kind" to kind, "target_id" to agentId, "event_cursor" to "42",
        "conversation_key" to "agent:$agentId", "agent_id" to agentId, "agent_name" to "Reviewer", "sender_name" to "Reviewer",
        "event_id" to "42", "summary" to "Done.", "ts" to "2026-10-29T10:00:00Z",
    ) + extra
    private val options = """[{"id":"yes","label":"Yes, ship"},{"id":"no","label":"No"},{"id":"later","label":"Later"},{"id":"skip","label":"Skip"}]"""
    private fun NotificationWrite.field(name: String) = body[name]?.jsonPrimitive?.content

    @Test fun roomPushBecomesARoomConversation() {
        val push = parseConversationPush(room())!!
        assertEquals(PushTarget.Room(roomId), push.target)
        assertTrue(push.room)
        assertEquals("room:$roomId", push.target.storageKey)
        assertEquals("Release", push.title)
        assertEquals("Builder", push.sender)
        assertEquals("Builder mentioned you in Release", push.summary)
        assertEquals("ev-1", push.eventId)
        assertEquals("2026-10-29T10:00:00.123Z", push.ts)
        assertEquals(1793268000123L, push.time)
        assertEquals(listOf(PushActionKind.Reply, PushActionKind.MarkRead), pushActions(push).map { it.kind })
    }

    @Test fun agentKeysUseTheAgentPrefixAndOlderServersFallBackToTheTarget() {
        assertEquals(PushTarget.Direct(agentId), parseConversationPush(agent())!!.target)
        val legacy = agent() - "conversation_key" - "agent_name" - "sender_name"
        val push = parseConversationPush(legacy)!!
        assertEquals(PushTarget.Direct(agentId), push.target)
        assertEquals(agentId, push.target.storageKey)
        assertNull(push.sender)
        assertEquals(42L, push.eventCursor)
        assertEquals(PushTarget.Room(roomId), pushTarget(room() - "conversation_key"))
        assertEquals(PushTarget.Room(roomId), pushTarget(mapOf("kind" to "room_read", "room_id" to roomId, "target_id" to roomId)))
        assertEquals("a blank key id falls back", PushTarget.Direct(agentId), pushTarget(agent() + ("conversation_key" to "agent:")))
    }

    @Test fun approvalsReadsAndMismatchedKindsAreNotConversationPushes() {
        assertNull(parseConversationPush(agent("approval")))
        assertNull(parseConversationPush(agent("read")))
        assertNull(parseConversationPush(agent("quota")))
        assertNull(parseConversationPush(mapOf("kind" to "room_read", "notification_id" to "x", "target_id" to roomId, "room_id" to roomId)))
        assertNull("a room push must name a room", parseConversationPush(room(mapOf("conversation_key" to "agent:$agentId"))))
        assertNull(parseConversationPush(room() - "notification_id"))
    }

    @Test fun promptOptionsAreBoundedAndMalformedOnesSkipped() {
        assertEquals(listOf("yes", "no", "later", "skip"), parsePromptOptions(options).map { it.id })
        val many = (1..9).joinToString(",", "[", "]") { """{"id":"o$it","label":"Option $it"}""" }
        assertEquals(6, parsePromptOptions(many).size)
        assertEquals(listOf(PromptOption("ok", "Fine")), parsePromptOptions("""[{"id":"ok","label":"  Fine "},{"id":"","label":"x"},{"label":"y"},"z",{"id":"ok","label":"dup"},{"id":5,"label":"number id"}]"""))
        assertEquals(60, parsePromptOptions("""[{"id":"long","label":"${"a".repeat(90)}"}]""").single().label.length)
        assertTrue(parsePromptOptions("not json").isEmpty())
        assertTrue(parsePromptOptions("""{"id":"x"}""").isEmpty())
        assertTrue(parsePromptOptions(null).isEmpty())
    }

    @Test fun questionsShowAtMostThreeAnswerButtonsThenReplyAndMarkRead() {
        val question = parseConversationPush(agent("attention", mapOf("prompt_id" to promptId, "options" to options)))!!
        assertEquals(List(3) { PushActionKind.Answer }, pushActions(question).map { it.kind })
        assertEquals(listOf("yes", "no", "later"), pushActions(question).map { it.option!!.id })
        val one = parseConversationPush(agent("attention", mapOf("prompt_id" to promptId, "options" to """[{"id":"go","label":"Go"}]""")))!!
        assertEquals(listOf(PushActionKind.Answer, PushActionKind.Reply, PushActionKind.MarkRead), pushActions(one).map { it.kind })
        val text = parseConversationPush(agent("attention", mapOf("prompt_id" to promptId, "answer_mode" to "text", "options" to options)))!!
        assertEquals("text answers get no buttons", listOf(PushActionKind.Reply, PushActionKind.MarkRead), pushActions(text).map { it.kind })
        val noPrompt = parseConversationPush(agent("attention", mapOf("options" to options)))!!
        assertTrue("options without a prompt cannot be answered", noPrompt.options.isEmpty())
        val roomWithPrompt = parseConversationPush(room(mapOf("prompt_id" to promptId, "options" to options)))!!
        assertNull(roomWithPrompt.promptId)
        assertEquals("blocker", parseConversationPush(agent("attention", mapOf("severity" to "blocker")))!!.severity)
        assertNull(parseConversationPush(agent("attention", mapOf("severity" to "loud")))!!.severity)
    }

    @Test fun answerButtonsAnswerThePromptWithChoiceValueAndNoVersion() {
        val push = parseConversationPush(agent("attention", mapOf("prompt_id" to promptId, "options" to options)))!!
        val write = notificationAnswerWrite(push, push.options[1])!!
        assertEquals("/agents/$agentId/prompts/$promptId/answer", write.path)
        assertEquals(agentId, write.conversation)
        assertEquals(NotificationWriteKind.Answer, write.kind)
        assertEquals(write.id, write.field("client_message_id"))
        assertEquals("no", write.field("answer"))
        assertEquals("no", write.body.getValue("metadata").jsonObject["choice_value"]?.jsonPrimitive?.content)
        assertFalse(write.body.containsKey("version"))
        assertFalse(write.body.containsKey("content"))
        assertEquals("a repeated tap answers with the same id", write.id, notificationAnswerWrite(push, push.options[0])!!.id)
        assertNull(notificationAnswerWrite(parseConversationPush(room())!!, push.options[0]))
        assertNull(notificationAnswerWrite(parseConversationPush(agent())!!, push.options[0]))
    }

    @Test fun typedRepliesGoThroughTheMatchingRouteWithStableIds() {
        val roomPush = parseConversationPush(room())!!
        val roomWrite = notificationReplyWrite(roomPush, "  On it ")!!
        assertEquals("/rooms/send", roomWrite.path)
        assertEquals("room:$roomId", roomWrite.conversation)
        assertEquals(NotificationWriteKind.RoomSend, roomWrite.kind)
        assertEquals(roomId, roomWrite.field("room_id"))
        assertEquals(roomWrite.id, roomWrite.field("client_request_id"))
        assertEquals("On it", roomWrite.field("content"))
        assertEquals("ev-1", roomWrite.field("reply_to"))
        assertFalse("a notification reply shares without asking", roomWrite.body.containsKey("ask_all") || roomWrite.body.containsKey("recipients"))
        assertEquals(roomWrite.id, notificationReplyWrite(roomPush, "On it")!!.id)
        assertNotEquals(roomWrite.id, notificationReplyWrite(roomPush, "Other text")!!.id)
        assertNull(notificationReplyWrite(roomPush, "   "))

        val direct = notificationReplyWrite(parseConversationPush(agent())!!, "Thanks")!!
        assertEquals("/agents/$agentId/messages", direct.path)
        assertEquals(NotificationWriteKind.Message, direct.kind)
        assertEquals("Thanks", direct.field("content"))
        val answer = notificationReplyWrite(parseConversationPush(agent("attention", mapOf("prompt_id" to promptId)))!!, "Use main")!!
        assertEquals("/agents/$agentId/prompts/$promptId/answer", answer.path)
        assertEquals("Use main", answer.field("answer"))
        assertNotEquals("different notifications never collide", direct.id, notificationReplyWrite(parseConversationPush(agent() + ("notification_id" to "other"))!!, "Thanks")!!.id)
        // The ids are the 0.x name-based UUIDs, so a tap repeated across the upgrade still deduplicates.
        assertEquals(java.util.UUID.nameUUIDFromBytes("notification:n-agent:reply:Thanks".toByteArray()).toString(), direct.id)
    }

    @Test fun actionRequestsRoundTripThroughIntentExtras() {
        val push = parseConversationPush(agent("attention", mapOf("prompt_id" to promptId, "options" to options)))!!
        val request = NotificationActionRequest(PushActionKind.Answer, "scope", null, 77, push, push.options[2])
        val parsed = NotificationActionRequest.parse(request.extras())!!
        assertEquals(PushActionKind.Answer, parsed.action)
        assertEquals("scope", parsed.scope)
        assertNull(parsed.tag)
        assertEquals(77, parsed.id)
        assertEquals(push.target, parsed.push.target)
        assertEquals(promptId, parsed.push.promptId)
        assertEquals(42L, parsed.push.eventCursor)
        assertEquals(PromptOption("later", "Later"), parsed.option)
        // The rebuilt push produces the same frozen request as the original.
        assertEquals(notificationAnswerWrite(push, push.options[2]), notificationAnswerWrite(parsed.push, parsed.option!!))

        val roomPush = parseConversationPush(room())!!
        val markRead = NotificationActionRequest.parse(NotificationActionRequest(PushActionKind.MarkRead, "scope", "room:scope:$roomId", 3, roomPush).extras())!!
        assertEquals("room:scope:$roomId", markRead.tag)
        assertEquals("2026-10-29T10:00:00.123Z", markRead.push.ts)
        assertEquals(notificationReplyWrite(roomPush, "Yes"), notificationReplyWrite(markRead.push, "Yes"))

        assertNull("an answer needs its option", NotificationActionRequest.parse(request.extras() - "option_id"))
        assertNull(NotificationActionRequest.parse(request.extras() + ("action" to "Delete")))
        assertNull(NotificationActionRequest.parse(request.extras() + ("kind" to "room")))
        assertNull(NotificationActionRequest.parse(request.extras() + ("conversation_key" to "room:")))
        assertNull(NotificationActionRequest.parse(emptyMap()))
    }

    @Test fun roomNotificationHistoryKeepsTheNewestLinesInOrder() {
        var history = emptyList<NotificationLine>()
        (1..8).forEach { history = appendNotificationLine(history, NotificationLine("Agent $it", "Message $it", it * 1000L)) }
        assertEquals(ROOM_NOTIFICATION_HISTORY, history.size)
        assertEquals("Message 3", history.first().text)
        history = appendNotificationLine(history, NotificationLine("Late", "Out of order", 2_500L))
        assertEquals("an older line sorts in and drops out", "Message 3", history.first().text)
        assertEquals("Message 8", history.last().text)
    }
}

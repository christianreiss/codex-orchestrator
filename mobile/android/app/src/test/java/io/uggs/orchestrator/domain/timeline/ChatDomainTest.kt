package io.uggs.orchestrator.domain.timeline

import io.uggs.orchestrator.data.outbox.ConversationKeys
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.*
import org.junit.Test
import java.time.Instant

/** Carried from 0.x ChatDomainTest, on the kotlinx DTOs. */
class ChatDomainTest {
    private fun portal(cursor: Long, type: String, payload: JsonObject) = portalEvent(cursor, type, "2026-10-11T15:00:00Z", payload)

    private fun room(kind: String = "chat") = buildJsonObject {
        put("id", "6f1c1d4e-8a63-4e7e-9d1b-0d8a3b6c2f10"); put("created_at", "2026-10-11T15:02:00.000Z")
        put("actor", "admin:3"); put("name", "Chris"); put("content", "Ship it?")
        put("attachments", strings("a1", "a2")); put("kind", kind)
    }

    @Test fun conversationKeysRoundTripTheExistingStorageKeys() {
        assertEquals("agent-1", ConversationKey.Direct("agent-1").storageKey)
        assertEquals("room:r-1", ConversationKey.Room("r-1").storageKey)
        assertEquals(ConversationKey.Room("r-1"), ConversationKey.fromStorageKey("room:r-1"))
        assertEquals(ConversationKey.Direct("agent-1"), ConversationKey.fromStorageKey("agent-1"))
        assertEquals("the outbox uses the same keys", ConversationKeys.room("r-1"), ConversationKey.Room("r-1").storageKey)
        assertTrue(MessageKey.PortalEvent(-1).local)
        assertFalse(MessageKey.PortalEvent(4).local)
    }

    @Test fun portalUserMessageKeepsCursorReplyAttachmentsAndReceipt() {
        val event = portal(2, "user_message", buildJsonObject {
            put("text", "That looks good. Keep this version."); put("message_id", "m-2"); put("reply_to", 1); put("attachments", strings("photo"))
        })
        val message = ChatMessage.fromPortalEvent(event, mapOf("m-2" to "read"))!!
        assertEquals(MessageKey.PortalEvent(2), message.key)
        assertEquals(ChatAuthor.Role.Operator, message.author.role)
        assertEquals("That looks good. Keep this version.", message.text)
        assertEquals(listOf("photo"), message.attachments)
        assertEquals(MessageKey.PortalEvent(1), message.replyTo)
        assertEquals(ChatItemKind.Message, message.kind)
        assertEquals("user_message", message.rawKind)
        assertEquals(Instant.parse("2026-10-11T15:00:00Z"), message.createdAt)
        assertEquals("m-2", message.messageId)
        assertEquals(listOf(ChatDelivery(null, "read")), message.deliveries)
    }

    @Test fun portalAssistantMessageWithoutReplyOrReceipt() {
        val message = ChatMessage.fromPortalEvent(portal(3, "assistant_message", buildJsonObject { put("text", "Done."); put("reply_to", JsonNull) }))!!
        assertEquals(ChatAuthor.Role.Agent, message.author.role)
        assertNull(message.replyTo)
        assertTrue(message.deliveries.isEmpty())
        assertTrue(message.attachments.isEmpty())
    }

    @Test fun localPendingBubbleMapsWithNegativeCursorAndLocalId() {
        val event = localPortalEvent("client", -1, "Hello", buildJsonObject { put("attachments", strings("photo")); put("reply_to", 7) }, "2026-10-11T15:00:00Z")
        val message = ChatMessage.fromPortalEvent(event)!!
        assertEquals(MessageKey.PortalEvent(-1), message.key)
        assertTrue((message.key as MessageKey.PortalEvent).local)
        assertEquals("client", message.localId)
        assertEquals("client", message.messageId)
        assertEquals(MessageKey.PortalEvent(7), message.replyTo)
        assertEquals(listOf("photo"), message.attachments)
        assertEquals(ChatAuthor.Role.Operator, message.author.role)
        assertThrows(IllegalArgumentException::class.java) { localPortalEvent("client", 3, "x", null, null) }
    }

    @Test fun portalNoticeMapsSeverityAndSummary() {
        val event = portal(5, "attention", buildJsonObject { put("severity", "blocker"); put("summary", "Needs a token"); put("notice_id", "n-1") })
        val message = ChatMessage.fromPortalEvent(event)!!
        assertEquals(ChatItemKind.Message, message.kind)
        assertEquals("blocker", message.severity)
        assertEquals("n-1", message.noticeId)
        assertEquals("Needs a token", message.text)
        val important = ChatMessage.fromPortalEvent(portal(6, "assistant_message", buildJsonObject { put("text", "Look"); put("important", true) }))!!
        assertEquals("an important reply is classified", "important", important.severity)
    }

    @Test fun mapperAgreesWithConversationEventsOnHiddenItems() {
        val hidden = listOf(
            portal(6, "message_accepted", buildJsonObject { put("message_id", "m-2") }),
            portal(7, "progress", buildJsonObject { put("text", "Working") }),
            portal(8, "assistant_message", buildJsonObject { put("text", " ") }),
            portal(9, "attention", buildJsonObject { put("summary", "No severity") }),
            portal(10, "assistant_message", buildJsonObject { put("text", JsonNull) }),
        )
        hidden.forEach { assertNull(it.toString(), ChatMessage.fromPortalEvent(it)) }
        assertTrue(conversationEvents(hidden).isEmpty())
        val attachmentOnly = portal(11, "user_message", buildJsonObject { put("attachments", strings("doc")) })
        assertEquals(conversationEvents(listOf(attachmentOnly)).size, listOfNotNull(ChatMessage.fromPortalEvent(attachmentOnly)).size)
        assertEquals("", ChatMessage.fromPortalEvent(attachmentOnly)!!.text)
    }

    @Test fun portalEventWithoutParsableTimeKeepsRawValue() {
        val event = portalEvent(11, "assistant_message", "yesterday", buildJsonObject { put("text", "Hi") })
        val message = ChatMessage.fromPortalEvent(event)!!
        assertNull(message.createdAt)
        assertEquals("yesterday", message.createdAtRaw)
    }

    @Test fun roomChatEventMapsAuthorReplyAndDeliveries() {
        val event = room().plus("reply_to", "1b0e8f0a-4c55-4d1f-9a0d-6a3d4f4c7e21").plus("deliveries", JsonArray(listOf(
            buildJsonObject { put("address_id", "addr-1"); put("status", "completed") },
            buildJsonObject { put("address_id", "addr-2"); put("status", "in_progress") },
            buildJsonObject { put("address_id", "addr-3") },
        )))
        val message = ChatMessage.fromRoomEvent(event)
        assertEquals(MessageKey.RoomEvent("6f1c1d4e-8a63-4e7e-9d1b-0d8a3b6c2f10"), message.key)
        assertEquals(ChatAuthor(ChatAuthor.Role.Operator, "admin:3", "Chris"), message.author)
        assertEquals("Ship it?", message.text)
        assertEquals(listOf("a1", "a2"), message.attachments)
        assertEquals(MessageKey.RoomEvent("1b0e8f0a-4c55-4d1f-9a0d-6a3d4f4c7e21"), message.replyTo)
        assertEquals(ChatItemKind.Message, message.kind)
        assertEquals("chat", message.rawKind)
        assertEquals(Instant.parse("2026-10-11T15:02:00Z"), message.createdAt)
        assertEquals("a delivery without status is dropped", listOf(ChatDelivery("addr-1", "completed"), ChatDelivery("addr-2", "in_progress")), message.deliveries)
        assertNull(message.messageId)
        assertNull(message.localId)
    }

    @Test fun roomEventOptionalFieldsAndKinds() {
        val agent = ChatMessage.fromRoomEvent(room("membership").plus("actor", "agent:9").plus("reply_to", JsonNull).plus("name", JsonNull))
        assertEquals(ChatAuthor.Role.Agent, agent.author.role)
        assertEquals(ChatItemKind.Membership, agent.kind)
        assertNull(agent.replyTo)
        assertNull("a JSON null name is no name", agent.author.name)
        assertTrue(agent.deliveries.isEmpty())
        val unknown = ChatMessage.fromRoomEvent(room("workflow").plus("actor", "server"))
        assertEquals(ChatAuthor.Role.Unknown, unknown.author.role)
        assertEquals(ChatItemKind.Other, unknown.kind)
        assertEquals("workflow", unknown.rawKind)
    }
}

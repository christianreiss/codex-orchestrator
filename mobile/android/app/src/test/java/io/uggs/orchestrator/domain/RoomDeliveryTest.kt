package io.uggs.orchestrator.domain

import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Presence
import io.uggs.orchestrator.core.model.Room
import io.uggs.orchestrator.core.model.RoomMember
import io.uggs.orchestrator.core.model.arr
import io.uggs.orchestrator.core.model.bool
import io.uggs.orchestrator.core.model.str
import io.uggs.orchestrator.core.model.strings
import io.uggs.orchestrator.domain.timeline.ChatMessage
import io.uggs.orchestrator.domain.timeline.fromRoomEvent
import io.uggs.orchestrator.domain.timeline.roomTimelineEntries
import io.uggs.orchestrator.domain.timeline.TimelineEntry
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.*
import org.junit.Test

/** Pure room rules; replaces the rule cases of 0.x RoomChatsTest (the I/O cases moved to RoomsRepositoryTest). */
class RoomDeliveryTest {
    private fun agent(id: String, presence: Presence?, readOnly: Boolean = false, portal: String? = null) =
        AgentSession(id = id, presence = presence, readOnly = readOnly, portalSessionId = portal)
    private fun member(session: String?, reachable: Boolean = true, engine: String = "claude", id: String = "m-${session}") =
        RoomMember(id = id, sessionId = session, reachable = reachable, engine = engine, chatCapable = true)
    private fun room(vararg members: RoomMember) = Room(id = "r", members = members.toList())
    private fun event(id: String, at: String, actor: String = "agent:a") = buildJsonObject { put("id", id); put("created_at", at); put("actor", actor); put("content", "m$id"); put("kind", "chat") }

    @Test fun roomsNeedAtLeastOneRemainingActiveMember() {
        assertFalse(roomHasActiveAgent(Room()))
        assertFalse(roomHasActiveAgent(room(RoomMember(), member("a", reachable = false))))
        for (engine in listOf("codex", "claude", "grok", "kimi")) {
            assertTrue(engine, roomHasActiveAgent(room(member("a", false, "codex"), member("b", true, engine), member("c", false, "grok"))))
            assertFalse(engine, roomHasActiveAgent(room(member("a", false, "codex"), member("b", false, engine), member("c", false, "grok"))))
        }
        assertFalse("the operator's own pseudo member never makes a room live", roomHasActiveAgent(room(member("op", true, "server"))))
    }

    @Test fun memberPresenceFollowsTheLiveAgentRules() {
        val agents = listOf(agent("w", Presence.Working, portal = "p-w"), agent("l", Presence.Listening), agent("i", Presence.Idle),
            agent("ro", Presence.Idle, readOnly = true), agent("gone", Presence.Ended))
        assertEquals(MemberPresence.Working, roomMemberPresence(member("w"), agents))
        assertEquals(MemberPresence.Listening, roomMemberPresence(member("l"), agents))
        assertEquals(MemberPresence.Idle, roomMemberPresence(member("i"), agents))
        assertEquals("a daemon session answers to its Portal session id", MemberPresence.Working, roomMemberPresence(member("p-w"), agents))
        for (session in listOf("ro", "gone", "unlisted", null)) assertEquals(session, MemberPresence.Offline, roomMemberPresence(member(session), agents))
        assertEquals(MemberPresence.Offline, roomMemberPresence(member("w", reachable = false), agents))
        assertEquals(MemberPresence.Available, roomMemberPresence(member("w"), null))
        assertEquals(MemberPresence.Offline, roomMemberPresence(member("w", reachable = false), null))
    }

    @Test fun readMarkersSitUnderTheNewestEventAnAgentHasSeen() {
        fun reader(id: String, through: String?) = RoomMember(id = id, readThrough = through)
        val events = listOf(event("a", "2026-10-26T05:00:00.000Z"), event("b", "2026-10-26T05:10:00.000Z"), event("c", "2026-10-26T05:20:00.000Z"))
        val markers = roomReadMarkers(events, listOf(
            reader("exact", "2026-10-26T05:10:00.000Z"), reader("between", "2026-10-26T05:15:00.000Z"), reader("all", "2026-10-26T06:00:00.000Z"),
            reader("early", "2026-10-26T04:00:00.000Z"), reader("never", null), reader("blank", ""),
        ))
        assertEquals(listOf("exact", "between"), markers["b"]!!.map { it.id })
        assertEquals(listOf("all"), markers["c"]!!.map { it.id })
        assertNull(markers["a"])
        assertEquals(setOf("b", "c"), markers.keys)
        assertTrue(roomReadMarkers(emptyList(), listOf(reader("all", "2026-10-26T06:00:00.000Z"))).isEmpty())
    }

    @Test fun roomMembersMustAlsoBeLiveAgents() {
        val agents = listOf(agent("live", Presence.Listening), agent("ro", Presence.Idle, readOnly = true), agent("on", Presence.Unknown), agent("gone", Presence.Ended))
        assertTrue(roomHasActiveAgent(room(member("live")), agents))
        assertTrue(roomHasActiveAgent(room(member("ro"), member("live")), agents))
        for (id in listOf("ro", "on", "gone", "unlisted")) assertFalse(id, roomHasActiveAgent(room(member(id)), agents))
        assertFalse(roomHasActiveAgent(room(member("live")), emptyList()))
        assertFalse(roomHasActiveAgent(room(member("live", reachable = false)), agents))
        val daemon = AgentSession(id = "daemon", portalSessionId = "portal", presence = Presence.Working)
        assertTrue(roomHasActiveAgent(room(member("portal")), listOf(daemon)))
        assertTrue("without an agent overview the roster decides", roomHasActiveAgent(room(member("anything")), null))
    }

    @Test fun nullNamesNeverBecomeVisibleLabels() {
        assertNull(roomPersonName(RoomMember(name = null)))
        assertNull(roomPersonName(RoomMember(name = "  ")))
        assertNull(roomPersonName(RoomMember(name = "null")))
        assertEquals("Review agent", roomPersonName(RoomMember(name = " Review agent ")))
        // A JSON null decodes as absent, never as the text "null".
        assertNull(roomPersonName(AppJson.decodeFromString(RoomMember.serializer(), """{"id":"x","name":null}""")))
    }

    @Test fun recipientsToggleAndDropMembersWhoCannotAnswer() {
        var to: RoomRecipients = RoomRecipients.Share
        to = to.toggle("a"); assertEquals(RoomRecipients.Members(setOf("a")), to)
        to = to.toggle("b"); assertEquals(RoomRecipients.Members(setOf("a", "b")), to)
        to = to.toggle("a").toggle("b"); assertEquals("without the last one nobody is chosen", RoomRecipients.Members(emptySet()), to)
        assertEquals(RoomRecipients.Members(setOf("a")), RoomRecipients.AskAll.toggle("a"))
        val members = listOf(RoomMember(id = "a", reachable = true, chatCapable = true), RoomMember(id = "b", reachable = false, chatCapable = true),
            RoomMember(id = "c", reachable = true, chatCapable = false))
        assertEquals(RoomRecipients.Members(setOf("a")), RoomRecipients.Members(setOf("a", "b", "c", "left")).forMembers(members))
        assertEquals(RoomRecipients.Share, RoomRecipients.Members(setOf("b", "c")).forMembers(members))
        assertEquals(RoomRecipients.AskAll, RoomRecipients.AskAll.forMembers(emptyList()))
    }

    @Test fun sendBodyFollowsTheStrictServerSchema() {
        val share = roomSendBody("r", "req", "Hi", emptyList(), RoomRecipients.Share, null)
        assertEquals(setOf("room_id", "client_request_id", "content", "attachments"), share.keys)
        val all = roomSendBody("r", "req", "Hi", listOf("f1"), RoomRecipients.AskAll, "  ")
        assertEquals(true, all.bool("ask_all")); assertNull(all["recipients"]); assertNull("a blank reply is no reply", all["reply_to"])
        assertEquals(listOf("f1"), all.arr("attachments")!!.strings())
        val some = roomSendBody("r", "req", "Hi", emptyList(), RoomRecipients.Members(setOf("z", "a")), "e1")
        assertEquals(listOf("a", "z"), some.arr("recipients")!!.strings())
        assertNull("ask_all and recipients never appear together", some["ask_all"])
        assertEquals("e1", some.str("reply_to"))
        assertNull("after the turn is the default and never written", all["delivery_timing"])
    }

    @Test fun deliverNowIsWrittenOnlyWhenSomeoneIsAsked() {
        assertEquals("immediate", roomSendBody("r", "req", "Hold", emptyList(), RoomRecipients.AskAll, null, immediate = true).str("delivery_timing"))
        assertEquals("immediate", roomSendBody("r", "req", "Hold", emptyList(), RoomRecipients.Members(setOf("a")), null, immediate = true).str("delivery_timing"))
        val share = roomSendBody("r", "req", "Note", emptyList(), RoomRecipients.Share, null, immediate = true)
        assertEquals("sharing asks nobody", setOf("room_id", "client_request_id", "content", "attachments"), share.keys)
    }

    @Test fun ownMessagesFollowTheMeActorWithTheOldRuleAsFallback() {
        assertTrue(isOwnRoomActor("admin:7", "admin:7"))
        assertFalse("another admin is not me", isOwnRoomActor("admin:8", "admin:7"))
        assertTrue("an unconfirmed local send is always mine", isOwnRoomActor(LOCAL_ROOM_ACTOR, "admin:7"))
        assertFalse(isOwnRoomActor("agent:a", "admin:7"))
        assertTrue("older server: any admin", isOwnRoomActor("admin:8", null))
        assertFalse(isOwnRoomActor(null, null))
        val events = listOf(event("a", "2026-10-29T10:00:01.000Z", "admin:7"), event("b", "2026-10-29T10:00:02.000Z", "admin:8"))
        assertEquals(listOf(true, false), roomTimelineEntries(events, "admin:7").map { (it as TimelineEntry.Message).own })
        assertEquals(listOf(true, true), roomTimelineEntries(events).map { (it as TimelineEntry.Message).own })
    }

    @Test fun seenCoversOnlyConfirmedEvents() {
        val confirmed = event("a", "2026-10-29T10:00:01.000Z")
        val local = JsonObject(event("l", "2026-10-29T10:00:05.000Z") + ("local_send_id" to kotlinx.serialization.json.JsonPrimitive("l")))
        assertEquals("2026-10-29T10:00:01.000Z", roomSeenThrough(listOf(confirmed, local)))
        assertNull(roomSeenThrough(listOf(local)))
        assertNull(roomSeenThrough(emptyList()))
    }

    @Test fun deliverySummaryAndCountsUseTheServerWhereItCounted() {
        val ask = ChatMessage.fromRoomEvent(JsonObject(event("q", "2026-10-29T10:00:00.000Z", "admin:1") + ("deliveries" to JsonArray(listOf(
            buildJsonObject { put("address_id", "x"); put("status", "wrapper_update_required") },
            buildJsonObject { put("address_id", "y"); put("status", "expired") },
        )))))
        val summary = roomDeliverySummary(ask, listOf(ask))!!
        assertEquals(listOf("x" to RoomAnswerState.Unreachable, "y" to RoomAnswerState.NoAnswer), summary.states)
        val roster = room(member("a"), member("b", reachable = false), member("op", true, "server"))
        assertEquals(RoomCounts(online = 1, total = 2, working = 0), roomCounts(roster))
        assertEquals(RoomCounts(online = 3, total = 4, working = 2), roomCounts(roster.copy(onlineCount = 3, memberCount = 4, workingCount = 1), liveWorking = 2))
        assertEquals(1, roomCounts(roster.copy(workingCount = 1)).working)
    }
}

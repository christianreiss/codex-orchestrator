package io.uggs.orchestrator.feature.inbox

import io.uggs.orchestrator.core.model.AgentsSnapshot
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.Endpoints
import io.uggs.orchestrator.data.LoadStatus
import io.uggs.orchestrator.data.Resource
import io.uggs.orchestrator.data.UnreadSnapshot
import io.uggs.orchestrator.data.outbox.OutboxEntry
import io.uggs.orchestrator.data.outbox.OutboxOps
import io.uggs.orchestrator.data.outbox.OutboxSnapshot
import io.uggs.orchestrator.domain.AgentState
import io.uggs.orchestrator.domain.DeliveryKind
import io.uggs.orchestrator.domain.Fixtures.agent
import io.uggs.orchestrator.domain.Fixtures.at
import io.uggs.orchestrator.domain.Fixtures.now
import io.uggs.orchestrator.domain.InboxEntry
import io.uggs.orchestrator.domain.NeedsYouItem
import io.uggs.orchestrator.navigation.NavBadge
import io.uggs.orchestrator.ui.components.StatusTone
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneId
import java.time.ZoneOffset
import java.util.Locale

class InboxPresentationTest {
    private val all = """["agent_portal.read","agent_portal.manage","agent_portal.reveal_transcript","agent_messaging.read"]"""
    private fun me(caps: String = all) = AppJson.decodeFromString(Me.serializer(), """{"companion_api":2,"capabilities":$caps}""")

    private val ready = agent("""{"id":"ready","engine":"claude","presence":"listening","presence_source":"connection","liveness":"live",
        "activity":{"state":"idle"},"preview":{"summary":"Done.","created_at":"${at(now - 60_000)}"}}""")
    private val offline = agent("""{"id":"off","engine":"grok","presence":"offline","liveness":"offline",
        "pending_prompt":{"id":"p0","question":"Hidden?","options":["yes","no"]}}""")
    private val asking = agent("""{"id":"ask","engine":"codex","presence":"listening","presence_source":"connection","liveness":"live","relay_ready":true,
        "pending_prompt":{"id":"p1","question":"Choose a target.","answer_mode":"single","choices":[{"label":"Staging","value":"staging"},{"label":"Prod","value":"prod"}]}}""")

    private fun sources(me: Me? = me(), outbox: OutboxSnapshot = OutboxSnapshot(), unread: Map<String, Int> = emptyMap()) = InboxSources(
        me = me, agents = Resource(AgentsSnapshot(listOf(ready, offline, asking)), now), outbox = outbox, unread = UnreadSnapshot(unread), now = now,
    )

    private fun send(id: String, conversation: String, attempts: Int = 0, failed: Boolean = false, type: String? = OutboxOps.SEND, minutesAgo: Long = 0) =
        OutboxEntry(id, conversation, "/agents/$conversation/messages", """{"content":"Ship it $id"}""", at(now - minutesAgo * 60_000), failed = failed, attempts = attempts, type = type)

    @Test fun offlineAgentsStayHiddenEvenWithAnOpenQuestion() {
        val ui = buildInboxUi(sources())
        assertEquals(setOf("ask", "ready"), ui.model.agents.map { it.agent.id }.toSet())
        assertEquals(1, ui.needsYouCount)
    }

    @Test fun aQuestionWithAnswerModeNeedsYouWithInlineChoices() {
        val item = buildInboxUi(sources()).model.needsYou.single() as NeedsYouItem.Agent
        assertEquals("ask", item.agent.id)
        assertEquals(listOf("Staging", "Prod"), item.choices.map { it.label })
        assertEquals("p1", answerPrompt(item.agent)?.id)
    }

    @Test fun answeringNeedsTheManageRightAndLocksWhileTheAnswerWaits() {
        assertTrue(buildInboxUi(sources()).canAnswer)
        assertFalse(buildInboxUi(sources(me("""["agent_portal.read"]"""))).canAnswer)
        val answer = OutboxEntry("a1", "ask", Endpoints.answer("ask", "p1"), "{}", at(now), type = OutboxOps.ANSWER)
        assertEquals(setOf("ask"), buildInboxUi(sources(outbox = OutboxSnapshot(listOf(answer)))).answering)
        assertEquals(emptySet<String>(), buildInboxUi(sources(outbox = OutboxSnapshot(listOf(answer.copy(failed = true))))).answering)
    }

    @Test fun theChatsBadgeCountsAnAgentOnlyForAnOperatorWhoMayAnswer() {
        // Operator decision D-8: a badge is a call to action. A reader without agent_portal.manage sees the
        // agent in Needs you, but the tab carries no count for it.
        assertEquals(NavBadge.Count(1, StatusTone.Attention), inboxBadgeOf(buildInboxUi(sources())))
        val reader = buildInboxUi(sources(me("""["agent_portal.read"]""")))
        assertEquals(1, reader.needsYouCount)
        assertEquals(NavBadge.None, inboxBadgeOf(reader))
    }

    @Test fun theFirstAvailableTabFollowsTheDeviceReadPermissions() {
        val standard = buildInboxUi(sources())
        assertEquals(listOf(InboxTab.Agents, InboxTab.Rooms), standard.tabs)
        val roomsOnly = buildInboxUi(sources(me("""["agent_messaging.read"]""")))
        // Agents stays first: its "Needs you" section also holds access requests, failed sends and sign-ins.
        assertEquals(listOf(InboxTab.Agents, InboxTab.Rooms), roomsOnly.tabs)
        assertTrue(roomsOnly.model.agents.isEmpty())
        assertEquals(0, roomsOnly.needsYouCount)
        val approvalsOnly = buildInboxUi(sources(me("""["hosts.activate_insecure"]""")))
        assertEquals(listOf(InboxTab.Agents), approvalsOnly.tabs)
        assertTrue(approvalsOnly.model.agents.isEmpty())
    }

    @Test fun unreadCountsNeedTheTranscriptRight() {
        assertEquals(mapOf("ready" to 2), buildInboxUi(sources(unread = mapOf("ready" to 2, "x" to 0))).unreadAgents)
        assertTrue(buildInboxUi(sources(me("""["agent_portal.read"]"""), unread = mapOf("ready" to 2))).unreadAgents.isEmpty())
    }

    @Test fun failedSendsNeedYouAndNamesTheirTarget() {
        val ui = buildInboxUi(sources(outbox = OutboxSnapshot(listOf(send("s1", "ready", failed = true)))))
        val failed = ui.model.needsYou.filterIsInstance<NeedsYouItem.FailedSend>().single()
        assertEquals("ready", failed.conversation)
        assertEquals("ready", ui.sendTargets["ready"]?.agent?.id)
    }

    @Test fun loadingOnlyUntilTheFirstAnswerAndErrorsPerScope() {
        assertTrue(InboxTab.Agents in buildInboxUi(InboxSources(me = null, now = now)).loadingTabs)
        val failed = InboxSources(me = me(), agents = Resource(status = LoadStatus.Failed(AppError.Offline)), now = now)
        val ui = buildInboxUi(failed)
        assertFalse(InboxTab.Agents in ui.loadingTabs)
        assertEquals(listOf(InboxScope.Agents), ui.errors.map { it.scope })
        val local = InboxSources(me = me(), agents = Resource(status = LoadStatus.Failed(AppError.Local(IllegalStateException()))), now = now)
        assertTrue("a local error is not a failed read", buildInboxUi(local).errors.isEmpty())
    }

    @Test fun ownLinesShowTheLatestUnconfirmedSendWithItsLocalDelivery() {
        val outbox = OutboxSnapshot(listOf(send("s1", "ready", minutesAgo = 2), send("s2", "ready", attempts = 3), send("s3", "room:r", type = OutboxOps.ROOM_SEND),
            send("s4", "ask", failed = true)))
        val lines = ownLines(outbox, inFlight = emptySet(), linkLive = true)
        assertEquals(setOf("ready", "room:r"), lines.keys)
        assertEquals("Ship it s2", lines["ready"]?.text)
        assertEquals(DeliveryKind.NotSentRetrying, lines["ready"]?.delivery?.kind)
        assertEquals(DeliveryKind.Sending, ownLines(outbox, setOf("s2"), true)["ready"]?.delivery?.kind)
        assertEquals(DeliveryKind.Offline, ownLines(outbox, emptySet(), linkLive = false)["ready"]?.delivery?.kind)
        assertEquals(DeliveryKind.Sending, lines["room:r"]?.delivery?.kind)
    }

    @Test fun workingWinsThenTheOwnNewerMessageThenTheStatus() {
        val row = InboxEntry.AgentRow(ready, AgentState.Ready, 0, now)
        assertEquals(RowLine.Status(AgentState.Ready, "Done."), agentLine(row, null))
        val own = OwnLine("Ship it", io.uggs.orchestrator.domain.DeliveryStatus(DeliveryKind.Sending), now)
        assertEquals(RowLine.Own(own), agentLine(row, own))
        val older = own.copy(at = now - 120_000)
        assertEquals(RowLine.Status(AgentState.Ready, "Done."), agentLine(row, older))
        val working = agentLine(row.copy(state = AgentState.Working), own)
        assertTrue(working is RowLine.Working)
        assertEquals("Done.", (working as RowLine.Working).preview)
    }

    @Test fun rowTimesAreClockTodayWeekdayThisWeekThenDate() {
        val zone: ZoneId = ZoneOffset.UTC
        assertEquals("11:59 AM", rowTimeText(now - 60_000, now, Locale.US, zone).replace(' ', ' '))
        assertEquals("Thu", rowTimeText(now - 3 * 86_400_000L, now, Locale.US, zone))
        assertEquals("10/1/26", rowTimeText(now - 10 * 86_400_000L, now, Locale.US, zone))
        assertEquals("11:59", rowTimeText(now - 60_000, now, Locale.GERMANY, zone))
    }

    @Test fun conversationKeysAreTheRouteKeys() {
        assertEquals("ready", conversationKey(InboxEntry.AgentRow(ready, AgentState.Ready, 0, null)))
        assertEquals("room:r", conversationKey(NeedsYouItem.FailedSend("s", "room:r", null, null)))
    }
}

package io.uggs.orchestrator.domain

import io.uggs.orchestrator.core.model.AccessWindow
import io.uggs.orchestrator.core.model.FleetWindow
import io.uggs.orchestrator.core.model.NeedsKind
import io.uggs.orchestrator.domain.Fixtures.agent
import io.uggs.orchestrator.domain.Fixtures.approval
import io.uggs.orchestrator.domain.Fixtures.at
import io.uggs.orchestrator.domain.Fixtures.now
import io.uggs.orchestrator.domain.Fixtures.room
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

/**
 * Carried from 0.x MobileOverviewTest where the rule survives (agent rows without `presence` now name one:
 * 1.0 lists only live agents), plus the 1.0 inbox rules.
 */
class InboxBuilderTest {
    private fun inbox(vararg agents: String, rooms: List<String> = emptyList(), live: Boolean = false, build: InboxInput.() -> InboxInput = { this }) =
        buildInbox(InboxInput(agents = agents.map(::agent), rooms = rooms.map(::room), roomsAreLive = live, now = now).build())

    private fun ids(entries: List<InboxEntry>) = entries.map { it.key }
    private fun needIds(model: InboxModel) = model.needsYou.map { it.key }

    // ---- Carried (MobileOverviewTest) ----

    @Test fun accessWindowsFailClosedAtExpiryAndOnMalformedDeadlines() {
        val nowMs = Instant.parse("2026-10-12T10:00:00Z").toEpochMilli()
        val window = AccessWindow(hostId = 1, enabledUntil = "2026-10-12T10:00:01Z")
        val fleet = FleetWindow(open = true, enabledUntil = "2026-10-12T10:00:01Z")
        assertTrue(liveWindow(window, nowMs))
        assertTrue(liveFleetWindow(fleet, nowMs))
        assertFalse(liveWindow(window, nowMs + 1000))
        assertFalse(liveFleetWindow(fleet, nowMs + 1000))
        assertFalse(liveFleetWindow(null, nowMs))
        assertFalse(liveFleetWindow(fleet.copy(open = false), nowMs))
        assertTrue("older servers name it `until`", liveFleetWindow(FleetWindow(open = true, until = "2026-10-12T10:00:01Z"), nowMs))
        for (deadline in listOf("invalid", "", null)) {
            assertFalse(liveWindow(window.copy(enabledUntil = deadline), nowMs))
            assertFalse(liveFleetWindow(fleet.copy(enabledUntil = deadline), nowMs))
        }
    }

    @Test fun allShowsOnlyOnlineActiveAgentsAcrossEnginesWithoutRequiringAnOpenRelay() {
        for (engine in listOf("codex", "claude", "grok", "kimi")) {
            for (presence in listOf("listening", "working", "idle", "offline", "ended", "unknown", "")) {
                val row = """{"id":"a","engine":"$engine","presence":"$presence","relay_ready":false,"status":"active"}"""
                val listed = presence in listOf("listening", "working", "idle")
                assertEquals("$engine/$presence", listed, isListed(agent(row)))
                assertEquals("$engine/$presence", if (listed) 1 else 0, inbox(row).agents.size)
            }
        }
        assertFalse(isListed(agent("""{"id":"a","presence":"listening","read_only":true}""")))
        for (status in listOf("closed", "failed", "unknown")) {
            assertFalse(isListed(agent("""{"id":"a","presence":"working","daemon_session":true,"remote_status":"$status"}""")))
        }
        assertTrue(isListed(agent("""{"id":"a","presence":"working","daemon_session":true,"remote_status":"queued","relay_ready":false}""")))
        assertTrue("rows without an id are skipped", inbox("""{"presence":"listening"}""").isEmpty)
    }

    @Test fun reachabilityFollowsPresenceChangesNotHistoricalStatus() {
        for (state in listOf("listening", "working", "idle", "offline", "ended", "listening")) {
            val chat = agent("""{"id":"chat","presence":"$state","relay_ready":${state == "listening"},"status":"active"}""")
            assertEquals(state, state == "listening", isReachable(chat))
        }
    }

    @Test fun retainedDaemonHistoryRemainsReadableWithoutAllowingSends() {
        for (status in listOf("queued", "running", "stopping", "idle", "waiting", "closed", "failed", "unknown")) {
            val row = agent("""{"id":"$status","daemon_session":true,"remote_status":"$status","relay_ready":false}""")
            assertFalse(status, isReachable(row))
            assertEquals(status, Sendability.No, sendability(row))
            assertFalse(status, isListed(row))
        }
    }

    @Test fun launchNamesIdentifyChatsWithAndWithoutTaskTitles() {
        fun title(json: String) = agentTitle(agent(json))
        fun named(text: String, lead: String?) = AgentTitle.Named(text, lead)
        assertEquals(named("Claudia · Release review", "Claudia"), title("""{"id":"11111111-aaaa","launch_name":"Claudia","session_name":"Release review","task_title":"Release review"}"""))
        assertEquals(named("Claudia · Release review", "Claudia"), title("""{"id":"11111111-aaaa","launch_name":"Claudia","session_name":"(Claudia) Release review","task_title":"Release review"}"""))
        assertEquals(named("Claudia · Release review", "Claudia"), title("""{"id":"11111111-aaaa","launch_name":"Claudia","session_name":"(Claudia) Release review","task_title":null}"""))
        assertEquals(named("Claudia · Release review", "Claudia"), title("""{"id":"11111111-aaaa","launch_name":"Claudia","task_title":"Claudia · Release review"}"""))
        assertEquals(named("Claudia", null), title("""{"id":"11111111-aaaa","launch_name":"Claudia","session_name":null,"task_title":null}"""))
        assertEquals(named("Claudia", null), title("""{"id":"11111111-aaaa","launch_name":"Claudia","session_name":"(Claudia)","task_title":null}"""))
        assertEquals(named("Bärbel · Schema prepared", "Bärbel"), title("""{"id":"11111111-aaaa","launch_name":" Bärbel ","task_title":" Schema\nprepared "}"""))
        assertEquals(AgentTitle.Session("11111111"), title("""{"id":"11111111-aaaa","launch_name":null,"task_title":" Schema\nprepared "}"""))
        assertEquals(AgentTitle.Session("11111111"), title("""{"id":"11111111-aaaa","launch_name":" ","task_title":"x"}"""))
        // A fleet session name without a launch name: the bracketed prefix is read as the name.
        assertEquals(named("Paula · Checks passed", "Paula"), title("""{"session_name":"(Paula) Checks passed"}"""))
        assertEquals(named("Paula", null), title("""{"session_name":"(Paula)"}"""))
        // Brackets that are not a leading name stay as written.
        assertEquals(named("Fix (urgent) bug", null), title("""{"session_name":"Fix (urgent) bug"}"""))
    }

    @Test fun serverWrittenTitlesReadAsNameAndTask() {
        assertEquals("Tanja · Database migration", readableAgentTitle("(Tanja) Database migration"))
        assertEquals("Tanja", readableAgentTitle(" (Tanja) "))
        assertEquals("Release crew", readableAgentTitle("Release crew"))
        assertEquals(null, readableAgentTitle("  "))
    }

    @Test fun namesDistinguishSessionsInTheSameProjectAndUnnamedSessionsHaveAnIdentity() {
        fun title(json: String) = agentTitle(agent(json))
        assertEquals(AgentTitle.Named("Release review"), title("""{"id":"11111111-aaaa","session_name":" Release\nreview ","cwd":"/work/shared","host":"lab.example"}"""))
        assertEquals(AgentTitle.Named("Database migration"), title("""{"id":"22222222-bbbb","session_name":"Database migration","cwd":"/work/shared","host":"lab.example"}"""))
        assertEquals(AgentTitle.Session("11111111"), title("""{"id":"11111111-aaaa","session_name":null}"""))
        assertEquals(AgentTitle.Session("33333333"), title("""{"id":"11111111-aaaa","upstream_session_id":"33333333-cccc"}"""))
        assertEquals(AgentTitle.Session("11111111"), title("""{"id":"11111111-aaaa","upstream_session_id":null}"""))
        assertEquals(AgentTitle.Unnamed, title("""{"id":null}"""))
        assertEquals(AgentTitle.Unnamed, title("""{}"""))
        assertEquals("lab.example", agentHost(agent("""{"host":" ","fqdn":"lab.example"}""")))
        assertEquals("lab", hostShortName("lab.example"))
        assertNull(hostShortName(" "))
    }

    @Test fun shortSummariesKeepUnicodeAndNeverUseTheWholeAnswer() {
        assertEquals("DNS fixed. Restart needed.", compactSummary(" DNS fixed.\nRestart needed. "))
        assertEquals("😀".repeat(159) + "…", compactSummary("😀".repeat(161)))
        assertEquals("😀".repeat(160), compactSummary("😀".repeat(160)))
        assertNull(compactSummary("  "))
        assertNull(compactSummary(null))
        assertEquals("a".repeat(199) + "…", compactSummary("a".repeat(201), 200))
    }

    @Test fun requiresRealReceiverReadinessRatherThanActiveStatus() {
        val model = inbox(
            """{"id":"ready","relay_ready":true,"presence":"listening"}""",
            """{"id":"working","relay_ready":true,"presence":"working"}""",
            """{"id":"idle","relay_ready":false,"status":"active","presence":"idle"}""",
            """{"id":"offline","relay_ready":true,"presence":"offline"}""",
            """{"id":"ended","relay_ready":true,"presence":"ended"}""",
            """{"id":"readonly","relay_ready":true,"presence":"listening","read_only":true}""",
            """{"id":"missing","status":"active"}""",
        )
        val states = model.agents.associate { it.agent.id to it.state }
        assertEquals(mapOf("working" to AgentState.Working, "ready" to AgentState.Ready, "idle" to AgentState.Busy), states)
    }

    @Test fun questionsAndAttentionNeedTheOperatorBeforeRoutineConversations() {
        val model = inbox(
            """{"id":"ready","relay_ready":true,"presence":"listening"}""",
            """{"id":"attention","relay_ready":true,"presence":"listening","attention":{"summary":"Check build","since":"${at(now - 1000)}"}}""",
            """{"id":"question","relay_ready":true,"presence":"listening","pending_prompt":{"id":"p","question":"Deploy?","created_at":"${at(now - 5000)}"}}""",
            """{"id":"stale-question","relay_ready":false,"pending_prompt":{"question":"Old?"}}""",
        )
        assertEquals(listOf("agent:question", "agent:attention"), needIds(model))
        assertEquals(listOf(NeedsYouKind.Question, NeedsYouKind.Attention), model.needsYou.map { it.kind })
        assertEquals(listOf("agent:attention", "agent:question", "agent:ready"), ids(model.agents))
    }

    @Test fun chatsFallIntoOneSectionEachAndAnAgentThatNeedsYouIsListedOnlyUnderNeedsYou() {
        val model = inbox(
            """{"id":"work","presence":"working","presence_source":"connection","relay_ready":true,"liveness":"live","activity":{"state":"working","expires_at":null}}""",
            """{"id":"ready","relay_ready":true,"presence":"listening"}""",
            """{"id":"busy","relay_ready":false,"presence":"listening"}""",
            """{"id":"sleepy","daemon_session":true,"remote_status":"waiting","presence":"listening","relay_ready":true,"liveness":"sleeping"}""",
            """{"id":"question","relay_ready":true,"presence":"listening","pending_prompt":{"id":"p","question":"Deploy?","created_at":"${at(now - 5000)}"}}""",
        )
        val sections = model.sections.mapValues { (_, rows) -> rows.map { it.key }.toSet() }
        assertEquals(mapOf(ChatSection.Working to setOf("agent:work"), ChatSection.Ready to setOf("agent:ready", "agent:busy", "agent:sleepy")), sections)
        assertEquals(listOf("agent:question"), needIds(model))
        assertEquals("a sleeping agent is Ready, as in the console: nothing is Recent", listOf(ChatSection.Working, ChatSection.Ready), sections.keys.toList())
        assertEquals(5, model.agents.size)
    }

    @Test fun rejectsExpiredOrMalformedApprovalsEvenBeforeTheNextPoll() {
        val nowMs = Instant.parse("2026-10-04T16:00:00Z").toEpochMilli()
        assertTrue(liveApproval(approval("""{"id":1,"live":true,"expires_at":"2026-10-04T16:00:01Z"}"""), nowMs))
        for (row in listOf("""{"id":2,"live":true,"expires_at":"2026-10-04T16:00:00Z"}""", """{"id":3,"live":false,"expires_at":"2026-10-04T16:00:01Z"}""",
            """{"id":4,"live":true,"expires_at":"broken"}""", """{"id":5,"live":true}""")) assertFalse(row, liveApproval(approval(row), nowMs))
        val model = buildInbox(InboxInput(approvals = listOf(
            approval("""{"id":1,"live":true,"expires_at":"2026-10-04T16:00:01Z","requested_at":"2026-10-04T15:59:00Z"}"""),
            approval("""{"id":2,"live":true,"expires_at":"2026-10-04T16:00:00Z"}"""),
        ), now = nowMs))
        assertEquals(listOf("approval:1"), needIds(model))
        assertEquals(Instant.parse("2026-10-04T15:59:00Z").toEpochMilli(), model.needsYou.single().since)
    }

    // ---- 1.0 inbox rules ----

    @Test fun questionWithAnswerModeAppearsInNeedsYou() {
        // 0.x `needsReply` skipped prompts carrying `answer_mode`: the question vanished from the inbox.
        for (mode in listOf("choice", "text", "both")) {
            val model = inbox("""{"id":"q","presence":"listening","relay_ready":true,
                "pending_prompt":{"id":"p1","question":"Ship it?","answer_mode":"$mode","version":3,
                "choices":[{"label":"Yes","value":"yes"},{"label":"No","value":"no"}],"created_at":"${at(now - 60_000)}"}}""")
            val item = model.needsYou.single() as NeedsYouItem.Agent
            assertEquals(mode, NeedsYouKind.Question, item.kind)
            assertEquals("Ship it?", item.needs.summary)
            assertEquals("p1", item.needs.promptId)
            assertEquals(3, item.needs.promptVersion)
            assertEquals(now - 60_000, item.since)
            assertEquals(mode, if (mode == "text") emptyList() else listOf(InlineChoice("Yes", "yes"), InlineChoice("No", "no")), item.choices)
            assertEquals(item, model.agents.single().need)
        }
    }

    @Test fun serverNeedsOperatorIsPreferredAndInlineChoicesAreLimitedToThree() {
        val s5 = inbox("""{"id":"a","presence":"listening","relay_ready":true,
            "needs_operator":{"kind":"question","since":"${at(now)}","summary":"Pick one","prompt_id":"p","answer_mode":"choice","choices":["A","B","C","D"]},
            "notices":[{"severity":"blocker","summary":"ignored: the server already decided"}]}""").needsYou.single() as NeedsYouItem.Agent
        assertEquals(NeedsKind.Question, s5.needs.kind)
        assertEquals("Pick one", s5.needs.summary)
        assertTrue("four choices open the chat instead", s5.choices.isEmpty())
        val three = inbox("""{"id":"a","presence":"listening","relay_ready":true,"needs_operator":{"kind":"question","choices":["A","B","C"]}}""").needsYou.single() as NeedsYouItem.Agent
        assertEquals(listOf("A", "B", "C"), three.choices.map { it.value })
        val options = inbox("""{"id":"a","presence":"listening","relay_ready":true,"pending_prompt":{"id":"p","options":["Go","Stop"]}}""").needsYou.single() as NeedsYouItem.Agent
        assertEquals(listOf(InlineChoice("Go", "Go"), InlineChoice("Stop", "Stop")), options.choices)
        // A future kind code falls back to the client derivation.
        val future = inbox("""{"id":"a","presence":"listening","needs_operator":{"kind":"vote"},"notices":[{"severity":"blocker","summary":"Disk full"}]}""")
        assertEquals(NeedsYouKind.Blocker, future.needsYou.single().kind)
    }

    /** Operator decision D-13: only a question the operator can answer now is in Needs you; the others wait under Ready. */
    @Test fun onlyAnswerableQuestionsNeedYou() {
        val q = { mode: String -> """"needs_operator":{"kind":"question","since":"${at(now)}","answer_mode":"$mode","choices":["Yes","No"]}""" }
        val holds = """"receiver":{"failure":null,"sources":[{"source":"portal"}]}"""
        val model = inbox(
            """{"id":"ready","liveness":"live","presence":"listening","relay_ready":true,${q("both")}}""",
            """{"id":"busy-buttons","liveness":"live","presence":"working","relay_ready":false,$holds,${q("buttons")}}""",
            """{"id":"busy-text","liveness":"live","presence":"working","relay_ready":false,$holds,${q("both")}}""",
            """{"id":"paused","liveness":"live","presence":"listening","relay_ready":false,${q("text")}}""",
            """{"id":"paused-blocker","liveness":"live","presence":"listening","relay_ready":false,"needs_operator":{"kind":"blocker","since":"${at(now)}","severity":"blocker"}}""",
        )
        assertEquals(setOf("agent:ready", "agent:busy-text", "agent:paused-blocker"), needIds(model).toSet())
        val quiet = model.sections.values.flatten().map { it.key }.toSet()
        assertEquals(setOf("agent:busy-buttons", "agent:paused"), quiet)
    }

    @Test fun aReadImportantNoticeDoesNotKeepALiveAgentInNeedsYouAfterRefresh() {
        val model = inbox("""{"id":"a","presence":"listening","read_cursor":17,"reply_cursor":17,
            "unread_reply_count":0,"needs_operator":null,"notices":[{"id":"n","severity":"important","summary":"FYI"}],
            "attention":{"id":"n","severity":"important","summary":"FYI"}}""")
        assertEquals(emptyList<String>(), needIds(model))
        assertEquals(listOf("agent:a"), ids(model.agents))
    }

    @Test fun explicitClearIsAuthoritativeAndLegacyImportantNoticesCannotPinAChat() {
        for (fields in listOf(
            """"needs_operator":null,"attention":{"summary":"Old request"}""",
            """"needs_operator":{"kind":"notice","severity":"important"},"attention":{"severity":"important","summary":"FYI"}""",
            """"notices":[{"severity":"important","summary":"FYI"}]""",
        )) assertTrue(inbox("""{"id":"a","presence":"listening",$fields}""").needsYou.isEmpty())
        val next = inbox("""{"id":"a","presence":"listening","needs_operator":{"kind":"blocker","summary":"New problem"}}""")
        assertEquals("New problem", next.agents.single().need?.needs?.summary)
    }

    @Test fun newestDirectMessageWinsAcrossStatesIncludingAnUnconfirmedSend() {
        val model = inbox(
            """{"id":"a","presence":"working","preview":{"summary":"older","created_at":"${at(now - 9_000)}"},"last_event_at":"${at(now)}"}""",
            """{"id":"b","presence":"listening","last_operator_message":{"created_at":"${at(now - 1_000)}"}}""",
            """{"id":"c","presence":"idle"}""",
        ) { copy(sentAt = mapOf("c" to now)) }
        assertEquals(listOf("agent:c", "agent:b", "agent:a"), ids(model.agents))
    }

    @Test fun noticesRankBlockingSeveritiesAboveOthers() {
        val model = inbox(
            """{"id":"n","presence":"listening","notices":[{"severity":"important","summary":"Low"},{"severity":"critical","summary":"Disk full"}]}""",
            """{"id":"i","presence":"listening","notices":[{"severity":"important","summary":"Heads up"},{"severity":"trivial","summary":"x"}]}""",
            """{"id":"x","presence":"listening","notices":[{"severity":"trivial","summary":"not a notice"}]}""",
            """{"id":"att","presence":"listening","attention":{"severity":"blocker","summary":"Stuck"}}""",
        )
        val byId = model.needsYou.filterIsInstance<NeedsYouItem.Agent>().associate { it.agent.id to it }
        assertEquals(NeedsYouKind.Blocker, byId.getValue("n").kind)
        assertEquals("Disk full", byId.getValue("n").needs.summary)
        assertFalse("informational notices stay in the chat", "i" in byId)
        assertEquals(NeedsYouKind.Blocker, byId.getValue("att").kind)
        assertFalse("an unknown severity is no notice", "x" in byId)
        assertEquals(setOf("agent:x", "agent:att", "agent:n", "agent:i"), ids(model.agents).toSet())
    }

    @Test fun offlineAgentsAreHiddenEvenWithAnOpenQuestion() {
        val model = inbox(
            """{"id":"off","presence":"offline","pending_prompt":{"id":"p","question":"Still there?"}}""",
            """{"id":"gone","presence":"listening","liveness":"offline","notices":[{"severity":"blocker","summary":"Stuck"}]}""",
            """{"id":"ended","presence":"ended","attention":{"summary":"Done"}}""",
        )
        assertTrue(model.isEmpty)
    }

    @Test fun sleepingDaemonSessionStaysListed() {
        val model = inbox(
            """{"id":"sleepy","daemon_session":true,"remote_status":"idle","presence":"listening","relay_ready":true,"liveness":"ended","ended_at":"${at(now - 3_600_000)}"}""",
            """{"id":"sv3","daemon_session":true,"remote_status":"waiting","presence":"listening","relay_ready":true,"liveness":"sleeping"}""",
        )
        assertEquals(setOf("agent:sleepy", "agent:sv3"), ids(model.agents).toSet())
        assertTrue(model.agents.all { it.state == AgentState.Sleeping })
    }

    @Test fun liveAgentShowsWorkingWithConnectionPresence() {
        val model = inbox("""{"id":"w","presence":"working","presence_source":"connection","relay_ready":false,"liveness":"live",
            "activity":{"state":"working","expires_at":null},"receiver":{"failure":null,"heartbeat_at":"${at(now - 600_000)}"}}""")
        assertEquals(listOf("agent:w"), ids(model.agents))
        assertEquals(AgentState.Working, model.agents.single().state)
    }

    @Test fun roomWithoutOnlineMemberIsHidden() {
        // Fallback for servers without `rooms_live_protocol`: the client applies the `view=live` predicate.
        val operator = """{"id":"op","engine":"server","reachable":true}"""
        val model = inbox(rooms = listOf(
            """{"id":"live","status":"open","members":[$operator,{"id":"m1","engine":"claude","reachable":true},{"id":"m2","engine":"codex","reachable":false}]}""",
            """{"id":"only-operator","status":"open","members":[$operator,{"id":"m1","engine":"claude","reachable":false}]}""",
            """{"id":"adjourned","status":"adjourned","members":[{"id":"m1","engine":"claude","reachable":true}]}""",
            """{"id":"past-deadline","status":"open","deadline_at":"${at(now - 1)}","members":[{"id":"m1","engine":"claude","reachable":true}]}""",
            """{"id":"adjourning","status":"adjourning","deadline_at":"${at(now + 60_000)}","members":[{"id":"m1","engine":"grok","reachable":true}]}""",
            """{"id":"no-status","members":[{"id":"m1","engine":"kimi","reachable":true}]}""",
            """{"status":"open","members":[{"id":"m1","engine":"kimi","reachable":true}]}""",
        ))
        assertEquals(setOf("room:live", "room:adjourning", "room:no-status"), ids(model.rooms).toSet())
        val live = model.rooms.single { it.room.id == "live" }
        assertEquals("the operator never counts", 1, live.online)
        assertEquals(2, live.members)
    }

    @Test fun liveRoomViewIsTrustedAndActivityUpdatesItsRow() {
        val model = inbox(rooms = listOf(
            """{"id":"busy","status":"closed","online_count":2,"member_count":3,"working_count":1}""",
            """{"id":"quiet","online_count":1,"member_count":1,"working_count":0,"unread":4}""",
            """{"id":"emptied","online_count":0,"member_count":2}""",
            """{"id":"framed","online_count":1,"working_count":0}""",
        ), live = true) { copy(roomActivity = mapOf("framed" to 2, "busy" to 0), unreadRooms = mapOf("quiet" to 1)) }
        assertEquals(setOf("room:busy", "room:quiet", "room:framed"), ids(model.rooms).toSet())
        assertEquals("a live room_activity frame wins over the snapshot", 2, model.rooms.single { it.room.id == "framed" }.working)
        val busy = model.rooms.single { it.room.id == "busy" }
        assertEquals(2, busy.online); assertEquals(3, busy.members); assertEquals(0, busy.working)
        assertEquals(1, model.rooms.single { it.room.id == "quiet" }.unread)
    }

    @Test fun openItemsOrderByKindThenAgeAndChatsByNewestActivity() {
        val model = buildInbox(InboxInput(
            agents = listOf(
                agent("""{"id":"q-new","presence":"listening","relay_ready":true,"pending_prompt":{"id":"p1","created_at":"${at(now - 1_000)}"}}"""),
                agent("""{"id":"q-old","presence":"listening","relay_ready":true,"pending_prompt":{"id":"p2","created_at":"${at(now - 9_000)}"}}"""),
                agent("""{"id":"blocked","presence":"listening","notices":[{"severity":"blocker","since":"${at(now)}"}]}"""),
                agent("""{"id":"att","presence":"listening","attention":{"summary":"look"}}"""),
                agent("""{"id":"old","presence":"listening","relay_ready":true,"last_event_at":"${at(now - 50_000)}"}"""),
                agent("""{"id":"new","presence":"listening","relay_ready":true,"last_event_at":"${at(now - 10_000)}"}"""),
                agent("""{"id":"unread","presence":"listening","relay_ready":true,"last_event_at":"${at(now - 90_000)}"}"""),
            ),
            approvals = listOf(approval("""{"id":7,"live":true,"expires_at":"${at(now + 60_000)}"}""")),
            failedSends = listOf(FailedSendInfo("s1", "old", "agent_offline", now - 100)),
            unknownStarts = listOf(PendingStartInfo("c1", 3, "lab", "claude", now - 200)),
            signIns = listOf(AccountAttention("claude", 9, "alpha")),
            unreadAgents = mapOf("unread" to 2),
            now = now,
        ))
        assertEquals(listOf("approval:7", "agent:blocked", "agent:q-old", "agent:q-new", "send:s1", "start:c1", "account:claude:9", "agent:att"), needIds(model))
        assertEquals(listOf("agent:blocked", "agent:q-new", "agent:q-old", "agent:new", "agent:old", "agent:unread", "agent:att"), ids(model.agents))
        assertEquals(2, model.agents.single { it.agent.id == "unread" }.unread)
        assertEquals(8, model.needsYouCount)
    }
}

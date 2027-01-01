package io.uggs.orchestrator.feature.inbox

import io.uggs.orchestrator.core.model.AgentsSnapshot
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.model.Room
import io.uggs.orchestrator.core.model.RoomView
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.data.LoadStatus
import io.uggs.orchestrator.data.Resource
import io.uggs.orchestrator.data.rooms.RoomDirectory
import io.uggs.orchestrator.domain.Fixtures.agent
import io.uggs.orchestrator.domain.Fixtures.at
import io.uggs.orchestrator.domain.Fixtures.now
import io.uggs.orchestrator.domain.NeedsYouItem
import androidx.compose.runtime.saveable.SaverScope
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** What stands in the Agents list and in which order, and what a search or a filter leaves of it. */
class InboxListTest {
    private val me = AppJson.decodeFromString(Me.serializer(), """{"companion_api":2,"capabilities":["agent_portal.read","agent_portal.manage","agent_portal.reveal_transcript"]}""")
    private fun live(id: String, engine: String, host: String, more: String) = agent(
        """{"id":"$id","launch_name":"$id","engine":"$engine","fqdn":"$host","presence":"listening","presence_source":"connection","liveness":"live","relay_ready":true,$more}""")
    private val works = live("Wanda", "codex", "build01.example.org", """"activity":{"state":"working","started_at":"${at(now - 60_000)}","expires_at":"${at(now + 60_000)}"}""")
    private val ready = live("Carolina", "claude", "web01.example.org", """"activity":{"state":"idle"}""")
    private val asks = live("Dora", "claude", "db01.example.org", """"pending_prompt":{"id":"p","question":"Switch the shop over?","answer_mode":"single","choices":[{"label":"Yes","value":"yes"}]}""")
    private val gone = agent("""{"id":"Tanja","launch_name":"Tanja","engine":"grok","fqdn":"db02.example.org","presence":"offline","liveness":"offline"}""")

    private fun state(vararg agents: io.uggs.orchestrator.core.model.AgentSession, error: AppError? = null) = buildInboxUi(
        InboxSources(me = me, agents = Resource(AgentsSnapshot(agents.toList()), now, if (error == null) LoadStatus.Idle else LoadStatus.Failed(error)), now = now),
    )
    private val all = state(works, ready, asks, gone)
    private fun keys(state: InboxUiState, filter: ListFilter = ListFilter(), searchable: Boolean = false) = listItems(state, filter, searchable).map { it.key }

    @Test fun whoNeedsYouComesFirstThenWorkingReadyAndTheFoldedRest() {
        assertEquals(
            listOf("section:NeedsYou", "agent:Dora", "section:Working", "agent:Wanda", "section:Ready", "agent:Carolina", "section:Recent"), keys(all),
        )
        // Recent says how many only once it is open, or while a filter could make the page look empty.
        assertEquals(ListItem.Header(ListSection.Recent, null, open = false), listItems(all, ListFilter()).last())
        assertEquals(ListItem.Header(ListSection.Recent, 1, open = false), listItems(all, ListFilter(engine = "grok")).last())
        assertEquals(listOf("section:Recent", "agent:Tanja"), keys(all, ListFilter(recentOpen = true)).takeLast(2))
    }

    @Test fun aSearchLooksEverywhereAlsoInRecent() {
        assertEquals(listOf("hidden-needs", "section:Recent", "agent:Tanja"), keys(all, ListFilter("tanja")))
        assertTrue("a search has Recent open: there is nothing to fold", ListItem.Header(ListSection.Recent, 1, open = null) in listItems(all, ListFilter("tanja")))
        assertEquals("a host is found by its name", listOf("hidden-needs", "section:Ready", "agent:Carolina"), keys(all, ListFilter("WEB01")).take(3))
        assertEquals("the question itself is searched", listOf("section:NeedsYou", "agent:Dora"), keys(all, ListFilter("shop over")).take(2))
    }

    @Test fun messagesAreOfferedFromTwoLettersAndOnlyWhereTheyCanBeSearched() {
        assertFalse("search-messages" in keys(all, ListFilter("d"), searchable = true))
        assertEquals("search-messages", keys(all, ListFilter("db"), searchable = true).first())
        assertEquals("sent without the spaces around it", ListItem.SearchMessages("db"), listItems(all, ListFilter("  db "), searchable = true).first())
        assertFalse("search-messages" in keys(all, ListFilter("db"), searchable = false))
    }

    @Test fun aBusyAgentGetsNoButtons() {
        val item = all.model.needsYou.filterIsInstance<NeedsYouItem.Agent>().single()
        assertEquals(1, askOf(item, canAnswer = true).choices.size.coerceAtMost(1))
        val busy = askOf(item.copy(agent = item.agent.copy(relayReady = false)), canAnswer = true)
        assertTrue("the server would refuse the answer", busy.choices.isEmpty())
        assertEquals("Switch the shop over?", busy.text)
    }

    @Test fun aFilterNeverHidesAQuestionSilently() {
        val codex = keys(all, ListFilter(engine = "codex"))
        assertEquals(listOf("hidden-needs", "section:Working", "agent:Wanda"), codex.take(3))
        assertEquals(ListItem.HiddenNeeds(1), listItems(all, ListFilter(engine = "codex")).first())
        assertTrue("agents alone hide nobody", keys(all, ListFilter(kind = ChatKind.Agents)).none { it == "hidden-needs" })
    }

    @Test fun anEmptyListSaysWhyItIsEmpty() {
        assertEquals(listOf("no-agent", "section:Recent"), keys(state(gone)))
        assertEquals("no agent matches is not no agent at all", listOf("no-match"), keys(state(ready), ListFilter("nobody")))
        val unread = buildInboxUi(InboxSources(me = me, agents = Resource(null, null, LoadStatus.Failed(AppError.Offline)), now = now))
        assertEquals("a list that was never read says nothing about who is there", listOf("error:Agents", "section:Recent"), keys(unread))
        val failed = keys(state(ready, error = AppError.Offline))
        assertEquals("what was read before stays below the problem", listOf("error:Agents", "section:Ready", "agent:Carolina"), failed.take(3))
    }

    @Test fun thePageBeginsWithAgentsAlone() {
        val crew = AppJson.decodeFromString(Room.serializer(), """{"id":"crew","kind":"group","title":"Release crew","status":"open","members":[{"id":"m","name":"Carolina","engine":"claude","reachable":true}]}""")
        fun with(who: Me) = buildInboxUi(InboxSources(me = who, agents = Resource(AgentsSnapshot(listOf(ready)), now, LoadStatus.Idle), rooms = Resource(RoomDirectory(RoomView.Live, listOf(crew)), now, LoadStatus.Idle), now = now))
        val both = with(me.copy(capabilities = me.capabilities + "agent_messaging.read"))
        assertFalse("room:crew" in keys(both))
        assertTrue("agent:Carolina" in keys(both))
        assertFalse("the default narrows nothing", ListFilter().narrowed)
        assertTrue("room:crew" in keys(both, ListFilter(kind = ChatKind.All)))
        assertTrue("a search finds a room by its name", "room:crew" in keys(both, ListFilter("release")))
        assertTrue("who may not see agents gets the rooms", "room:crew" in keys(with(me.copy(capabilities = listOf("agent_messaging.read")))))
    }

    @Test fun theFilterCountsItsOwnGroupsOnly() {
        assertEquals(0, ListFilter("dora").chosen); assertTrue(ListFilter("dora").narrowed)
        assertEquals(2, ListFilter(kind = ChatKind.Rooms, engine = "claude").chosen)
        assertEquals(listOf("codex", "claude", "grok"), listEngines(all))
    }

    @Test fun theFilterIsKeptOverATurnedWindow() {
        for (filter in listOf(ListFilter(" db ", ChatKind.Rooms, "claude", recentOpen = true), ListFilter())) {
            assertEquals(filter, ListFilterSaver.restore(with(ListFilterSaver) { SaverScope { true }.save(filter) }!!))
        }
        assertEquals("a word of another version narrows nothing", ListFilter("db"), ListFilterSaver.restore(listOf("db", "Threads", "", "false")))
    }
}

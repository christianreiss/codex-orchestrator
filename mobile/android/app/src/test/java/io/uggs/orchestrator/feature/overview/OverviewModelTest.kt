package io.uggs.orchestrator.feature.overview

import io.uggs.orchestrator.core.model.AccountsSnapshot
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Host
import io.uggs.orchestrator.core.model.HostDaemon
import io.uggs.orchestrator.core.model.HostStatusCode
import io.uggs.orchestrator.core.model.HostsSnapshot
import io.uggs.orchestrator.domain.AccountAttention
import io.uggs.orchestrator.domain.Fixtures.agent
import io.uggs.orchestrator.domain.Fixtures.approval
import io.uggs.orchestrator.domain.Fixtures.at
import io.uggs.orchestrator.domain.Fixtures.now
import io.uggs.orchestrator.domain.InboxEntry
import io.uggs.orchestrator.domain.InboxInput
import io.uggs.orchestrator.domain.NeedsYouItem
import io.uggs.orchestrator.domain.buildInbox
import io.uggs.orchestrator.feature.quotas.engineUsage
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The figures and the sentence of Overview, by the rules of the console's Overview. */
class OverviewModelTest {
    private fun live(id: String, activity: String, more: String = "") = agent(
        """{"id":"$id","engine":"claude","presence":"listening","presence_source":"connection","liveness":"live","relay_ready":true,"activity":$activity${if (more.isEmpty()) "" else ",$more"}}""",
    )
    private fun working(id: String, minutes: Long) = live(id, """{"state":"working","started_at":"${at(now - minutes * 60_000)}","expires_at":"${at(now + 60_000)}"}""")
    private val ready = live("ready", """{"state":"idle"}""")
    private val asking = live("ask", """{"state":"idle"}""", """"pending_prompt":{"id":"p","question":"Go?","answer_mode":"single","choices":[{"label":"Yes","value":"yes"}]}""")
    private val asleep = agent("""{"id":"asleep","engine":"claude","presence":"offline","liveness":"wakeable"}""")
    private fun rows(vararg agents: io.uggs.orchestrator.core.model.AgentSession): List<InboxEntry.AgentRow> = buildInbox(InboxInput(agents = agents.toList(), now = now)).agents

    @Test fun hostsAreCountedAsTheHostsPageCountsThem() {
        val hosts = listOf(
            Host(id = 1, fqdn = "a.example.org", status = HostStatusCode.Ready, engines = listOf("claude"), daemon = HostDaemon(startable = true)),
            Host(id = 2, fqdn = "b.example.org", status = HostStatusCode.Offline, engines = listOf("claude"), lastSeenAt = at(now - 3_600_000)),
            Host(id = 3, fqdn = "c.example.org", status = HostStatusCode.Offline),
        )
        assertEquals("never installed is not offline", HostCounts(total = 3, online = 1, offline = 1, notInstalled = 1), hostCounts(HostsSnapshot(hosts)))
    }

    @Test fun anAgentThatWaitsForYouIsCountedOnceAndASleepingOneNotAtAll() {
        val counts = agentCounts(rows(working("w1", 5), working("w2", 1), ready, asking, asleep))
        assertEquals(AgentCounts(live = 4, working = 2, waiting = 1, ready = 1), counts)
        assertEquals(counts.live, counts.working + counts.waiting + counts.ready)
    }

    @Test fun whoWorksLongestStandsFirstAndWhoAsksIsNotAmongThem() {
        assertEquals(listOf("w1", "w2"), workingNow(rows(working("w2", 1), ready, asking, working("w1", 5))).map { it.agent.id })
    }

    @Test fun anAccountThatNeedsASignInIsNotUsableHere() {
        fun account(id: Int, login: String, usable: Boolean = true) = """{"id":$id,"name":"a$id","usable":$usable,"login":{"code":"$login"}}"""
        val snapshot = AppJson.decodeFromString(AccountsSnapshot.serializer(), """{"engines":[
            {"engine":"claude","accounts":[${account(1, "ok")},${account(2, "rejected")}]},{"engine":"codex","accounts":[${account(3, "ok", usable = false)}]}]}""")
        assertEquals(AccountCounts(total = 3, usable = 1), accountCounts(snapshot))
    }

    @Test fun anEngineIsCountedOnceEvenWhenItRunsHotAndNeedsASignIn() {
        fun hot(engine: String) = engineUsage(AppJson.decodeFromString(AccountsSnapshot.serializer(), """{"engines":[{"engine":"$engine","pool":{"code":"ok"},
            "pace":{"verdict":"too_hot"},"accounts":[{"id":1,"name":"a","usable":true,"login":{"code":"ok"},"windows":[{"slot":"long","kind":"weekly","used_percent":80,"resets_at":"${at(now + 86_400_000)}"}]}]}]}""").engines.single(), now)
        val engines = listOf(hot("claude"), hot("codex"))
        assertEquals(listOf("claude", "codex"), hotEngines(engines, emptyList()))
        assertEquals(listOf("codex"), hotEngines(engines, listOf(NeedsYouItem.SignIn(AccountAttention("claude", 1, "a")))))
    }

    @Test fun theSentenceCountsWhatWaitsAndIsCalmOnlyWithNothing() {
        val request = NeedsYouItem.Approval(approval("""{"id":4,"live":true}"""))
        val signIn = NeedsYouItem.SignIn(AccountAttention("claude", 1, "a"))
        assertEquals(OverviewLead.Calm, overviewLead(emptyList(), 0, checking = false))
        assertEquals("nothing is said before the first read", OverviewLead.Checking, overviewLead(emptyList(), 0, checking = true))
        assertEquals(OverviewLead.Waiting(2, failed = false), overviewLead(listOf(request), 1, checking = true))
        assertEquals("a sign-in is a failure", OverviewLead.Waiting(2, failed = true), overviewLead(listOf(request, signIn), 0, checking = false))
        assertTrue(isFailure(signIn)); assertFalse(isFailure(request))
    }
}

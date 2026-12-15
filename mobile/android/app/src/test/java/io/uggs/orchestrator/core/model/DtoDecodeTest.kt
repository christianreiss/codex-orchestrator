package io.uggs.orchestrator.core.model

import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.getOrThrow
import io.uggs.orchestrator.domain.Liveness
import io.uggs.orchestrator.domain.liveness
import io.uggs.orchestrator.support.MockApi
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.DeserializationStrategy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The S2–S9 shapes decode through the real envelope (`{status, data}`), unknown fields are ignored,
 * unknown codes become `Unknown`, and absent fields fall back to "not supported".
 */
class DtoDecodeTest {
    private val api = MockApi()
    @After fun close() = api.close()

    private fun fixture(name: String) = javaClass.getResource("/fixtures/api/$name")!!.readText()
    private fun <T> decode(route: String, file: String, strategy: DeserializationStrategy<T>): T = runBlocking {
        api.on(route, 200, fixture(file))
        val path = route.substringAfter(' ')
        when (route.substringBefore(' ')) {
            "GET" -> api.client().get(path, strategy)
            else -> api.client().postRaw(path, "{}", strategy, null)
        }.getOrThrow()
    }

    @Test fun meCarriesEveryProtocolFlag() {
        val me = decode("GET /me", "me.json", Me.serializer())
        assertTrue(me.supported)
        assertEquals("e491de3be", me.serverVersion)
        assertEquals(0, me.roomsLiveProtocol)
        assertEquals(1, me.resolvedPushProtocol)
        assertTrue(me.canAll(Capability.PORTAL_READ, Capability.MESSAGING_CONTENT))
    }

    @Test fun theDictationAddressIsOptionalAndOnlyTheServerNamesIt() {
        assertNull(decode("GET /me", "me.json", Me.serializer()).dictationUrl)
        assertEquals("https://voice.example.org", AppJson.decodeFromString(Me.serializer(), """{"dictation_url":"https://voice.example.org"}""").dictationUrl)
    }

    @Test fun anOldMeWithoutEnvelopeOrFlagsMeansNotSupported() {
        val me = decode("GET /me", "me-0.10.json", Me.serializer())
        assertFalse(me.supported)
        assertNull(me.accountsProtocol)
        assertNull(me.hostsFleetProtocol)
        assertEquals(0, me.searchProtocol)
        assertFalse(me.notifications)
    }

    @Test fun theOwnedAgentSnapshotDecodesWithS5AndS6Fields() {
        val snapshot = decode("POST /agents", "agents-owned.json", AgentsSnapshot.serializer())
        assertEquals(4, snapshot.agents.size)
        assertEquals(mapOf("7b0f6c1e-0000-4000-8000-000000000001" to 12L), snapshot.processedReadCursors)
        val claudia = snapshot.agents[0]
        assertEquals(LivenessCode.Live, claudia.liveness)
        assertEquals(NeedsKind.Question, claudia.needsOperator!!.kind)
        assertEquals("both", claudia.needsOperator!!.answerMode)
        assertEquals(listOf("Yes", "No"), claudia.needsOperator!!.choices)
        assertEquals(DeliveryState.Working, claudia.lastOperatorMessage!!.delivery!!.state)
        assertEquals(12, claudia.lastOperatorMessage!!.delivery!!.maxAttempts)
        assertEquals("yes", claudia.pendingPrompt!!.choices.first().value)
        assertEquals(Liveness.Live, liveness(claudia))
    }

    @Test fun daemonSessionsCarrySleepingAndPlanMode() {
        val daemon = decode("POST /agents", "agents-owned.json", AgentsSnapshot.serializer()).agents[1]
        assertTrue(daemon.daemonSession)
        assertEquals(LivenessCode.Sleeping, daemon.liveness)
        assertEquals("plan", daemon.permissionMode)
        assertEquals(Liveness.Sleeping, liveness(daemon))
        assertNull(daemon.needsOperator)
    }

    @Test fun unknownCodesBecomeUnknownInsteadOfFailingTheList() {
        val odd = decode("POST /agents", "agents-owned.json", AgentsSnapshot.serializer()).agents[2]
        assertEquals(Presence.Unknown, odd.presence)
        assertEquals(LivenessCode.Unknown, odd.liveness)
        assertEquals(NeedsKind.Unknown, odd.needsOperator!!.kind)
        assertEquals(DeliveryState.Unknown, odd.lastOperatorMessage!!.delivery!!.state)
    }

    @Test fun theLegacyReceiverShapeStillDecodes() {
        val legacy = decode("POST /agents", "agents-owned.json", AgentsSnapshot.serializer()).agents[3]
        assertEquals("receiver", legacy.presenceSource)
        assertEquals("2026-11-29T09:59:50.000Z", legacy.receiver!!.heartbeatAt)
        assertNull(legacy.liveness)
    }

    @Test fun eventsPagesCarryTopLevelDeliveries() {
        val page = decode("GET /agents/s1/events?tail=1", "events-page.json", EventsPage.serializer())
        assertEquals(42L, page.nextCursor)
        assertEquals(DeliveryState.Delivered, page.events.first().delivery!!.state)
        assertEquals("c-5", page.events.first().clientMessageId)
        assertEquals(listOf(DeliveryState.Replied, DeliveryState.Failed), page.deliveries!!.map { it.delivery!!.state })
        assertEquals("attempts_exhausted", page.deliveries!![1].delivery!!.reason)
    }

    @Test fun accountsDecodeCodesAndNullReadings() {
        val accounts = decode("GET /accounts", "accounts.json", AccountsSnapshot.serializer())
        val claude = accounts.engines.single()
        assertEquals(PoolCode.LoginsAttention, claude.pool!!.code)
        assertEquals(PaceVerdict.TooHot, claude.pace!!.verdict)
        assertEquals("Run about 1 fewer agent.", claude.pace!!.action)
        val alpha = claude.accounts[0]
        assertEquals(LoginCode.Rejected, alpha.login!!.code)
        assertTrue(alpha.login!!.signIn)
        assertNull(alpha.windows[0].usedPercent)
        assertEquals(48.0, alpha.windows[1].readingAge!!.value, 0.0)
        assertEquals(LoginCode.Unknown, claude.accounts[1].login!!.code)
        assertEquals("build-02", claude.scopes.single().hostShortName)
    }

    @Test fun anOlderServersAccountsDecodeWithoutTheActionFields() {
        val alpha = decode("GET /accounts", "accounts.json", AccountsSnapshot.serializer()).engines.single().accounts[0]
        assertNull(alpha.drain)
        assertNull(alpha.drainMaxPercent)
        assertNull(alpha.drainOverdriveMaxPercent)
        assertEquals(50, alpha.drainMinPercent)
        assertEquals(0, alpha.reserveConfiguredPercent)
        assertFalse(alpha.reserveSuspended)
        assertEquals(0, decode("GET /me", "me.json", Me.serializer()).accountActionsProtocol)
    }

    @Test fun accountActionFieldsDecode() {
        val accounts = decode("GET /accounts", "accounts-actions.json", AccountsSnapshot.serializer()).engines.single().accounts
        val draining = accounts[0]
        assertEquals(80, draining.drain!!.targetPercent)
        assertTrue(draining.drain!!.overdrive)
        assertEquals("waiting", draining.drain!!.phase)
        assertEquals(90, draining.drainMaxPercent)
        assertEquals(100, draining.drainOverdriveMaxPercent)
        assertEquals(60, draining.drainMinPercent)
        assertEquals(12, draining.reserveConfiguredPercent)
        assertTrue(draining.reserveSuspended)
        assertEquals("paused", accounts[1].state)
        assertNull(accounts[1].drain)
        assertNull(accounts[1].drainMaxPercent)
    }

    @Test fun hostsDecodeBothShapes() {
        val fleet = decode("GET /hosts?view=fleet", "hosts-fleet.json", HostsSnapshot.serializer())
        assertTrue(fleet.fleetWindow!!.open)
        assertEquals("2026-11-29T11:00:00.000Z", fleet.fleetWindow!!.deadline)
        assertEquals(HostStatusCode.Ready, fleet.hosts[0].status)
        assertEquals(1, fleet.hosts[0].pendingRequests)
        assertTrue(fleet.hosts[0].access!!.fleet)
        assertNull(fleet.hosts[1].daemon)
        assertNull(fleet.hosts[1].pendingRequests)
        val default = decode("GET /hosts", "hosts-default.json", HostsSnapshot.serializer())
        val card = default.hosts.single()
        assertEquals(3L, card.hostId)
        assertEquals(0, card.freeSlots)
        assertEquals(listOf("default", "plan"), card.permissionModes["claude"])
        assertNull(card.status)
    }

    @Test fun aNonObjectDataFallsBackToTheRoot() = runBlocking {
        api.on("GET /approvals", 200, """{"status":"ok","data":[1,2],"requests":[{"id":5,"live":true}]}""")
        val result = api.client().get("/approvals", ApprovalsSnapshot.serializer())
        assertEquals(5L, (result as ApiResult.Ok).value.requests.single().id)
    }
}
